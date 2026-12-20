"""Configure the actual OBS audio mix, with scoped temporary privacy and gain changes."""
from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from math import isclose, isfinite, log10
from time import monotonic
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field, StringConstraints, model_validator

from .launchpad_network import desktop
from .obs import OBSRequestRejected
from .obs_production import _prevent_caching
from .playback_receipts import source_config
from .stream_intelligence import Strict, commit


router = APIRouter(prefix='/api/obs-audio-mixer', tags=['OBS audio mixer'], dependencies=[Depends(_prevent_caching)])
Name = Annotated[str, StringConstraints(min_length=1, max_length=256)]
Gain = Annotated[float, Field(ge=-100, le=26, allow_inf_nan=False)]
Track = Annotated[int, Field(ge=1, le=6)]
Monitor = Literal['off', 'headphones', 'both']
MONITOR = {'off':'OBS_MONITORING_TYPE_NONE', 'headphones':'OBS_MONITORING_TYPE_MONITOR_ONLY',
           'both':'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT'}
KEY = 'obs_audio_mixer_profiles'
SHIELD_KEY = 'obs_audio_privacy_pending'
METER_EVENT = 1 << 16
MAX_INPUTS = 48
MAX_PRESET_INPUTS = 16


class InputMix(Strict):
    name: Name
    gain_db: Gain | None = None
    muted: bool | None = None
    monitor: Monitor | None = None
    tracks: list[Track] | None = Field(default=None, max_length=6)

    @model_validator(mode='after')
    def distinct_tracks(self):
        if self.tracks is not None and len(set(self.tracks)) != len(self.tracks):
            raise ValueError('Select each audio track only once.')
        return self


class MixChange(Strict):
    collection: Name
    desired: InputMix
    expected: InputMix

    @model_validator(mode='after')
    def matching(self):
        changed = settings(self.desired)
        if not changed or self.desired.name != self.expected.name or not changed.keys() <= settings(self.expected).keys():
            raise ValueError('Refresh this input before changing its settings.')
        return self


class Preset(Strict):
    collection: Name
    scene: Name
    sources: list[Name] = Field(max_length=MAX_PRESET_INPUTS)
    automatic: bool = False
    fade_ms: int = Field(default=0, ge=0, le=2000)


class PresetUse(Strict):
    collection: Name
    scene: Name


class Duck(Strict):
    collection: Name
    source: Name | None = None
    db: float = Field(default=9, ge=1, le=24, allow_inf_nan=False)


class Privacy(Strict):
    collection: Name
    scene: Name
    sources: list[Name] = Field(max_length=12)
    visuals: list[Annotated[int, Field(ge=0)]] = Field(default_factory=list, max_length=12)

    @model_validator(mode='after')
    def selected(self):
        if not self.sources and not self.visuals:
            raise ValueError('Select audio or video sources to shield.')
        if len(self.sources) != len(set(self.sources)) or len(self.visuals) != len(set(self.visuals)):
            raise ValueError('Choose each source once.')
        return self


@dataclass
class ShieldEntry:
    name: str
    previous: bool
    identifier: int | None = None
    uuid: str | None = None
    changed: bool = False
    confirmed: bool = False
    superseded: bool = False


@dataclass
class Shield:
    socket: object | None
    collection: str
    scene: str
    audio: dict[str, ShieldEntry] = field(default_factory=dict)
    visuals: dict[int, ShieldEntry] = field(default_factory=dict)
    issues: list[str] = field(default_factory=list)
    interrupted: bool = False


@dataclass
class ReducedGain:
    socket: object
    collection: str
    name: str
    before: float
    applied: float
    superseded: bool = False


def settings(row: InputMix):
    return row.model_dump(exclude={'name'}, exclude_none=True)


def same(key, first, second):
    if key == 'gain_db' and first is not None and second is not None:
        return isclose(first, second, abs_tol=.15)
    return first == second if key != 'tracks' else first is not None and second is not None and set(first) == set(second)


def pending_privacy(store):
    saved = store.data.get(SHIELD_KEY)
    if not isinstance(saved, dict) or not all(isinstance(saved.get(key), str) for key in ('collection','scene')):
        return None
    audio = {name:ShieldEntry(name, True) for name in saved.get('sources', []) if isinstance(name, str)}
    visuals = {row['id']:ShieldEntry(row['name'], False, row['id']) for row in saved.get('visuals', [])
               if isinstance(row, dict) and type(row.get('id')) is int and isinstance(row.get('name'), str)}
    return Shield(None, saved['collection'], saved['scene'], audio, visuals, interrupted=True)


class OBSAudioMixer:
    def __init__(self, state):
        self.state = state
        self.shield = pending_privacy(state.store)
        self.notice = ''
        self.duck: ReducedGain | None = None
        self.duck_receipt: tuple[str, str] | None = None
        self.duck_timeout: asyncio.TimerHandle | None = None
        self.meter_expiry: asyncio.TimerHandle | None = None
        self.meter_socket = None
        self.meter_deadline = 0.0
        self.meters = {}
        self.meter_at = 0.0
        self.input_revision = 0
        self.jobs = set()
        self.closing = False

    @property
    def obs(self):
        return self.state.obs

    @property
    def privacy_active(self):
        return self.shield is not None

    def blocks_unmute(self, name):
        return self.shield is not None and name in self.shield.audio

    def blocks_reveal(self, scene, identifier):
        return self.shield is not None and self.shield.scene == scene and identifier in self.shield.visuals

    def _remember_privacy(self, record):
        store = self.state.store
        with store.lock:
            try:
                commit(store, **{SHIELD_KEY:record})
            except OSError:
                raise HTTPException(503, 'Mymio could not save the privacy change. Check workspace storage.') from None

    def _privacy_signal(self):
        service = getattr(self.state, 'live_captions', None)
        if callable(callback := getattr(service, 'privacy_changed', None)):
            callback()

    def _settings(self, collection):
        return self.state.store.data.get(KEY, {}).get(collection, {})

    def _save(self, collection, **fields):
        store = self.state.store
        with store.lock:
            catalog = dict(store.data.get(KEY, {}))
            if len(catalog) >= 32 and collection not in catalog:
                raise HTTPException(409, 'There is no space to save another OBS scene collection.')
            catalog[collection] = {**catalog.get(collection, {}), **fields}
            commit(store, **{KEY:catalog})

    async def _rpc(self, socket, method, data=None, fail=None):
        return await self.obs._request(socket, method, data or {}, fail or 'OBS could not read this audio control. Refresh the mixer.')

    async def _optional(self, socket, method, data):
        try:
            return await self._rpc(socket, method, data)
        except OBSRequestRejected:
            return {}

    async def _collection(self, socket):
        response = await self._rpc(socket, 'GetSceneCollectionList')
        collection = response.get('currentSceneCollectionName')
        if not isinstance(collection, str) or not collection:
            raise HTTPException(502, 'OBS did not confirm the scene collection.')
        return collection

    async def _scope(self, socket, collection, scene=None):
        if await self._collection(socket) != collection:
            raise HTTPException(409, 'The OBS scene collection changed. Refresh the mixer.')
        if scene is not None and await self.obs._program_scene(socket) != scene:
            raise HTTPException(409, 'The on-air scene changed. Refresh the mixer before applying changes.')

    async def _input(self, socket, name, *, uuid=None):
        addr = {'inputUuid':uuid} if uuid else {'inputName':name}
        mute = await self._optional(socket, 'GetInputMute', addr)
        if not isinstance(mute.get('inputMuted'), bool):
            return None
        volume, monitoring, routing = await asyncio.gather(
            self._optional(socket, 'GetInputVolume', addr), self._optional(socket, 'GetInputAudioMonitorType', addr),
            self._optional(socket, 'GetInputAudioTracks', addr))
        tracks = routing.get('inputAudioTracks')
        gain = volume.get('inputVolumeDb')
        # A zero fader may be transported as null rather than minus infinity.
        if gain is None and volume.get('inputVolumeMul') == 0:
            gain = -100.0
        result = {'name':name, 'muted':mute['inputMuted'],
                  'gain_db':max(-100.0, float(gain)) if isinstance(gain, (int, float)) and isfinite(gain) else None,
                  'monitor':next((key for key, value in MONITOR.items() if value == monitoring.get('monitorType')), None),
                  'tracks':[i for i in range(1, 7) if tracks.get(str(i)) is True] if isinstance(tracks, dict) else None}
        return result

    async def _input_map(self, socket, scene):
        special, all_inputs, scene_items = await asyncio.gather(
            self._rpc(socket, 'GetSpecialInputs'), self._rpc(socket, 'GetInputList'),
            self._optional(socket, 'GetSceneItemList', {'sceneName':scene}) if scene else asyncio.sleep(0, result={}))
        names = {name:None for name in special.values() if isinstance(name, str) and name}
        items = scene_items.get('sceneItems', [])
        for row in items:
            if isinstance(row, dict) and row.get('inputKind') and isinstance(name := row.get('sourceName'), str):
                names[name] = row.get('sourceUuid')
        for row in all_inputs.get('inputs', []):
            if isinstance(row, dict) and isinstance(name := row.get('inputName'), str):
                names[name] = row.get('inputUuid')
        supported_visuals = [dict(id=row['sceneItemId'], name=row['sourceName'], uuid=row['sourceUuid'],
                                  enabled=row['sceneItemEnabled']) for row in items
                             if isinstance(row, dict) and type(row.get('sceneItemId')) is int
                             and isinstance(row.get('sourceUuid'), str) and row['sourceUuid']
                             and isinstance(row.get('sourceName'), str) and type(row.get('sceneItemEnabled')) is bool]
        return names, supported_visuals

    async def output_routing(self, socket):
        greenroom = getattr(self.state, 'greenroom', None)
        if greenroom is None:
            return None

        async def value(section, parameter):
            result = await self._optional(socket, 'GetProfileParameter', {'parameterCategory':section, 'parameterName':parameter})
            return result.get('parameterValue') or result.get('defaultParameterValue')

        routing, mode = await asyncio.gather(greenroom._audio_outputs(socket), value('Output', 'Mode'))
        if mode == 'Advanced':
            enabled, track = await asyncio.gather(value('AdvOut', 'VodTrackEnabled'), value('AdvOut', 'VodTrackIndex'))
            if str(enabled).lower() in ('true', '1') and str(track) in {'1', '2', '3', '4', '5', '6'}:
                routing['vod_track'] = int(track)
        elif mode == 'Simple':
            advanced, enabled = await asyncio.gather(value('SimpleOutput', 'UseAdvanced'), value('SimpleOutput', 'VodTrackEnabled'))
            if all(str(option).lower() in ('true', '1') for option in (advanced, enabled)):
                routing['vod_track'] = 2
        return routing

    def _shield_state(self):
        hold = self.shield
        if not hold:
            return None
        outputs = [*hold.audio.values(), *hold.visuals.values()]
        return {'collection':hold.collection, 'scene':hold.scene, 'sources':list(hold.audio),
                'visuals':[row.name for row in hold.visuals.values()], 'interrupted':hold.interrupted,
                'verified':not hold.interrupted and not hold.issues and all(row.confirmed and not row.superseded for row in outputs),
                'issues':hold.issues, 'changed_in_obs':[row.name for row in outputs if row.superseded]}

    async def snapshot(self):
        result = {'connected':False, 'collection':None, 'scene':None, 'scenes':[], 'inputs':[], 'visuals':[],
                  'presets':{}, 'duck':{}, 'duck_active':self.duck is not None, 'privacy':self._shield_state(),
                  'message':self.notice, 'routing':None, 'receipts_paired':bool(source_config(self.state.store)), 'limited':False,
                  'revision':self.input_revision}
        if self.obs.status != 'connected':
            return result
        socket = self.obs._connected_socket()
        collection, scene = await asyncio.gather(self._collection(socket), self.obs._program_scene(socket))
        config = self._settings(collection)
        names, visuals = await self._input_map(socket, scene)
        semaphore = asyncio.Semaphore(6)

        async def read(name, uuid):
            async with semaphore:
                return await self._input(socket, name, uuid=uuid)

        rows = await asyncio.gather(*(read(name, uuid) for name, uuid in list(names.items())[:MAX_INPUTS]))
        inputs = [row for row in rows if row is not None]
        routing = await self.output_routing(socket)
        return {**result, 'connected':True, 'collection':collection, 'scene':scene, 'scenes':list(self.obs.scenes),
                'inputs':inputs, 'visuals':visuals[:64], 'presets':config.get('presets', {}), 'duck':config.get('duck', {}),
                'routing':routing, 'limited':len(names)>MAX_INPUTS}

    async def _write_field(self, socket, name, key, value, *, uuid=None):
        data = {'inputUuid':uuid} if uuid else {'inputName':name}
        if key == 'gain_db':
            kind, prop = 'SetInputVolume', 'inputVolumeDb'
        elif key == 'monitor':
            kind, prop, value = 'SetInputAudioMonitorType', 'monitorType', MONITOR[value]
        elif key == 'tracks':
            kind, prop, value = 'SetInputAudioTracks', 'inputAudioTracks', {str(i):i in value for i in range(1, 7)}
        else:
            kind, prop = 'SetInputMute', 'inputMuted'
        await self._rpc(socket, kind, {**data, prop:value}, f'OBS could not update {name}. Check the input in OBS.')

    async def _change_row(self, socket, row, values, *, also_scene=None):
        changed = {key:value for key, value in values.items() if not same(key, row.get(key), value)}
        if changed.get('muted') is True:
            await self._write_field(socket, row['name'], 'muted', changed.pop('muted'))
        for key in ('gain_db', 'monitor', 'tracks'):
            if key in changed:
                await self._write_field(socket, row['name'], key, changed[key])
        if changed.get('muted') is False:
            if also_scene is not None and await self.obs._program_scene(socket) != also_scene:
                raise HTTPException(409, 'OBS changed scenes while applying the mix. Review it before unmuting inputs.')
            await self._write_field(socket, row['name'], 'muted', False)
        result = await self._input(socket, row['name'])
        if result is None or any(not same(key, result.get(key), value) for key, value in values.items()):
            raise HTTPException(409, 'OBS did not confirm all audio changes. Refresh the mixer to review their current state.')
        return result

    async def change_input(self, change):
        async with self.obs.commands:
            socket = self.obs._connected_socket()
            await self._scope(socket, change.collection)
            if self.shield and change.desired.name in self.shield.audio:
                raise HTTPException(409, 'End Privacy Shield before changing a shielded input in Mymio.')
            actual = await self._input(socket, change.desired.name)
            if actual is None or any(not same(key, actual.get(key), value) for key, value in settings(change.expected).items()):
                raise HTTPException(409, 'OBS changed this input since the refresh. Refresh the mixer and try again.')
            if self.duck and self.duck.name == change.desired.name and change.desired.gain_db is not None:
                self.duck.superseded = True
            return await self._change_row(socket, actual, settings(change.desired))

    async def save_preset(self, preset):
        async with self.obs.commands:
            socket = self.obs._connected_socket()
            await self._scope(socket, preset.collection, preset.scene)
            if self.shield or self.duck:
                raise HTTPException(409, 'Wait until Privacy Shield and speech ducking are off before saving this mix.')
            presets = dict(self._settings(preset.collection).get('presets', {}))
            if preset.sources:
                rows = await asyncio.gather(*(self._input(socket, name) for name in dict.fromkeys(preset.sources)))
                if any(row is None for row in rows):
                    raise HTTPException(409, 'An OBS input changed. Refresh the mixer and select its inputs again.')
                if len(presets) >= 30 and preset.scene not in presets:
                    raise HTTPException(409, 'Remove a saved scene mix before creating another.')
                presets[preset.scene] = {'automatic':preset.automatic, 'inputs':rows, 'fade_ms':preset.fade_ms}
            else:
                presets.pop(preset.scene, None)
            self._save(preset.collection, presets=presets)
            return presets

    async def _fade_gains(self, socket, collection, scene, selected):
        duration = selected.get('fade_ms', 0)
        if type(duration) is not int or not 0 < duration <= 2000:
            return {}, set()
        rows = await asyncio.gather(*(self._input(socket, row['name']) for row in selected['inputs']))
        moves = {target['name']:(current['gain_db'], target['gain_db'])
                 for target, current in zip(selected['inputs'], rows)
                 if current is not None and not current['muted'] and not target['muted']
                 and current['gain_db'] is not None and target['gain_db'] is not None
                 and not same('gain_db', current['gain_db'], target['gain_db'])}
        if not moves:
            return {}, set()
        last = {name:before for name, (before, _) in moves.items()}
        interrupted = set()
        names, _ = await self._input_map(socket, scene)
        steps = min(24, max(2, (duration + 49) // 50))
        started = monotonic()

        async def advance(name, progress):
            uuid = names.get(name)
            addr = {'inputUuid':uuid} if uuid else {'inputName':name}
            try:
                observed, mute = await asyncio.gather(self._optional(socket, 'GetInputVolume', addr),
                                                       self._optional(socket, 'GetInputMute', addr))
                gain = observed.get('inputVolumeDb')
                if gain is None and observed.get('inputVolumeMul') == 0:
                    gain = -100.0
                if mute.get('inputMuted') is not False or not isinstance(gain, (int, float)) or not same('gain_db', gain, last[name]):
                    interrupted.add(name)
                    return
                before, target = moves[name]
                value = round(before + (target - before) * progress, 2)
                await self._write_field(socket, name, 'gain_db', value, uuid=uuid)
                last[name] = value
            except HTTPException:
                interrupted.add(name)

        for step in range(1, steps + 1):
            pending = moves.keys() - interrupted
            if not pending:
                break
            await asyncio.sleep(max(0, started + duration * step / steps / 1000 - monotonic()))
            await self._scope(socket, collection, scene)
            await asyncio.gather(*(advance(name, step / steps) for name in pending))
        return last, interrupted

    async def apply_preset(self, collection, scene, *, automatic=False):
        async with self.obs.commands:
            socket = self.obs._connected_socket()
            if self.shield or self.duck:
                if not automatic:
                    raise HTTPException(409, 'Wait until Privacy Shield and speech ducking are off before applying a mix.')
                return []
            await self._scope(socket, collection, scene)
            selected = self._settings(collection).get('presets', {}).get(scene)
            if not selected or automatic and not selected.get('automatic'):
                return []
            updates = []
            failures = []
            faded, interrupted = await self._fade_gains(socket, collection, scene, selected)
            for row in selected['inputs']:
                if row['name'] in interrupted:
                    failures.append(row['name'])
                    continue
                try:
                    await self._scope(socket, collection, scene)
                    actual = await self._input(socket, row['name'])
                    if actual is None:
                        raise HTTPException(409, 'The input is unavailable.')
                    if row['name'] in faded and (actual['muted'] or not same('gain_db', actual['gain_db'], faded[row['name']])):
                        raise HTTPException(409, 'The input was changed in OBS during the scene fade.')
                    # Automatic scene changes affect the faders and mute state, not track wiring.
                    keys = ('muted', 'gain_db') if automatic else ('muted', 'gain_db', 'monitor', 'tracks')
                    updates.append(await self._change_row(socket, actual, {k:row[k] for k in keys if row[k] is not None},
                                                          also_scene=scene))
                except HTTPException:
                    failures.append(row['name'])
            self.notice = ('Check these inputs in OBS: '+', '.join(failures)) if failures else f'Applied the mix for {scene}.'
            return updates

    def _task(self, worker):
        if self.closing:
            return

        async def run():
            try:
                await worker()
            except (HTTPException, OSError, RuntimeError):
                self.notice = 'OBS changed or did not confirm a mixer action. Refresh the mixer and check OBS.'

        job = asyncio.create_task(run(), name='mymio-obs-audio-mixer')
        self.jobs.add(job)
        job.add_done_callback(self.jobs.discard)

    def observe_event(self, socket, event, data):
        if event == 'InputVolumeMeters' and socket is self.meter_socket:
            if monotonic() - self.meter_at >= .18:
                self.meter_at = monotonic()
                self.meters = self._levels(data.get('inputs'))
            return
        if event in ('InputCreated','InputRemoved','InputNameChanged','InputVolumeChanged','InputMuteStateChanged',
                     'InputAudioTracksChanged','InputAudioMonitorTypeChanged','SceneItemCreated','SceneItemRemoved','SceneItemEnableStateChanged'):
            self.input_revision += 1
        if event == 'CurrentProgramSceneChanged':
            scene = data.get('sceneName')
            if isinstance(scene, str) and any(cfg.get('presets', {}).get(scene, {}).get('automatic')
                                              for cfg in self.state.store.data.get(KEY, {}).values()):
                async def update():
                    if self.obs._connected_socket() is socket:
                        await self.apply_preset(await self._collection(socket), scene, automatic=True)
                self._task(update)
        source = data.get('inputName') if isinstance(data.get('inputName'), str) else None
        old_name = data.get('oldInputName') if isinstance(data.get('oldInputName'), str) else None
        removed = event in ('InputRemoved', 'InputNameChanged', 'InputCreated')
        if self.duck and socket is self.duck.socket and self.duck.name in (source, old_name):
            gain = data.get('inputVolumeDb')
            if removed or event == 'InputVolumeChanged' and (not isinstance(gain, (int, float)) or not same('gain_db', gain, self.duck.applied)):
                self.duck.superseded = True
        hold = self.shield
        if not hold or socket is not hold.socket:
            return
        target = hold.audio.get(source) or hold.audio.get(old_name)
        if target and (removed or event == 'InputMuteStateChanged' and data.get('inputMuted') is not True):
            target.superseded = True
        identifier = data.get('sceneItemId')
        if type(identifier) is int and data.get('sceneName') == hold.scene and (target := hold.visuals.get(identifier)):
            if event in ('SceneItemRemoved', 'SceneItemCreated') or event == 'SceneItemEnableStateChanged' and data.get('sceneItemEnabled') is not False:
                target.superseded = True

    def connection_lost(self):
        self.meters = {}
        self.input_revision += 1
        if self.shield:
            self.shield.interrupted = True
        if self.duck:
            self.duck = None
            self.notice = 'OBS disconnected during audio ducking. Check the source volume after reconnecting.'

    @staticmethod
    def _levels(rows):
        result = {}
        for row in rows[:MAX_INPUTS] if isinstance(rows, list) else []:
            if not isinstance(row, dict) or not isinstance(name := row.get('inputName'), str):
                continue
            channels = row.get('inputLevelsMul')
            peak = max((channel[1] for channel in channels[:8] if isinstance(channel, list) and len(channel)>1
                        and isinstance(channel[1], (int, float)) and isfinite(channel[1])), default=0) if isinstance(channels, list) else 0
            result[name] = round(max(-65, min(6, 20*log10(peak))), 1) if peak>0 else -65
        return result

    async def _meter_subscription(self, socket, active):
        bits = self.obs.event_subscriptions | METER_EVENT if active else self.obs.event_subscriptions
        await socket.send(json.dumps({'op':3, 'd':{'eventSubscriptions':bits}}))

    async def meters_snapshot(self):
        current = {'scene':self.obs.scene, 'privacy':self._shield_state(), 'message':self.notice,
                   'duck_active':self.duck is not None, 'connected':self.obs.status == 'connected',
                   'revision':self.input_revision}
        if self.obs.status != 'connected':
            return {**current, 'levels':{}}
        socket = self.obs._connected_socket()
        if self.meter_socket is not socket:
            try:
                await self._meter_subscription(socket, True)
            except (OSError, RuntimeError):
                return {**current, 'levels':{}}
            self.meter_socket = socket
        if self.meter_expiry:
            self.meter_expiry.cancel()
        self.meter_deadline = monotonic()+2
        self.meter_expiry = asyncio.get_running_loop().call_later(2, self._task, lambda:self._expire_meters(socket))
        return {**current, 'levels':self.meters if monotonic()-self.meter_at < .7 else {}}

    async def _expire_meters(self, socket):
        if monotonic() >= self.meter_deadline:
            await self._stop_meters(socket)

    async def _stop_meters(self, socket):
        if self.meter_socket is socket:
            self.meter_socket = None
            self.meters = {}
            if self.obs.socket is socket:
                await self._meter_subscription(socket, False)

    async def _visible(self, socket, scene, entry, enabled):
        await self._rpc(socket, 'SetSceneItemEnabled', {'sceneName':scene, 'sceneItemId':entry.identifier,
                                                       'sceneItemEnabled':enabled},
                        f'OBS could not change the privacy visibility for {entry.name}.')

    def _visual_rows(self, response):
        return {item['sceneItemId']:item for item in response.get('sceneItems', [])
                if isinstance(item, dict) and type(item.get('sceneItemId')) is int}

    async def activate(self, payload):
        async with self.obs.commands:
            if self.shield:
                raise HTTPException(409, 'Privacy Shield is already active.')
            socket = self.obs._connected_socket()
            await self._scope(socket, payload.collection, payload.scene)
            names, visuals = await self._input_map(socket, payload.scene)
            if any(name not in names for name in payload.sources):
                raise HTTPException(409, 'A selected input no longer exists. Check the choices before starting Privacy Shield.')
            current = {row['id']:row for row in visuals}
            if any(identifier not in current for identifier in payload.visuals):
                raise HTTPException(409, 'A selected scene item changed. Refresh this scene before using Privacy Shield.')
            original = await asyncio.gather(*(self._input(socket, name, uuid=names[name]) for name in payload.sources))
            if any(row is None for row in original):
                raise HTTPException(409, 'An OBS input could not be verified. Select it again in the mixer.')
            hold = Shield(socket, payload.collection, payload.scene,
                          {row['name']:ShieldEntry(row['name'], row['muted'], uuid=names[row['name']]) for row in original},
                          {identifier:ShieldEntry(current[identifier]['name'], current[identifier]['enabled'],
                                                  identifier, current[identifier]['uuid']) for identifier in payload.visuals})
            # Persist only that an explicit operator decision is pending. Never
            # restore an earlier machine session's mute/visibility settings.
            self._remember_privacy({'collection':hold.collection, 'scene':hold.scene, 'sources':list(hold.audio),
                                    'visuals':[{'id':entry.identifier,'name':entry.name} for entry in hold.visuals.values()]})
            self.shield = hold
            self._privacy_signal()
            self.notice = ''
            for entry in hold.audio.values():
                try:
                    await self._scope(socket, hold.collection)
                    observed = await self._input(socket, entry.name, uuid=entry.uuid)
                    # Maintain a user change made while the initial snapshot was being collected.
                    if observed is None or entry.superseded:
                        raise HTTPException(409, 'Audio selection changed.')
                    entry.previous = observed['muted']
                    if not entry.previous:
                        await self._write_field(socket, entry.name, 'muted', True, uuid=entry.uuid)
                        entry.changed = True
                    confirmed = await self._input(socket, entry.name, uuid=entry.uuid)
                    entry.confirmed = confirmed is not None and confirmed['muted']
                    if not entry.confirmed:
                        raise HTTPException(409, 'Mute not confirmed.')
                except HTTPException:
                    hold.issues.append('Confirm that '+entry.name+' is muted in OBS.')
            for entry in hold.visuals.values():
                try:
                    await self._scope(socket, hold.collection, hold.scene)
                    items = self._visual_rows(await self._rpc(socket, 'GetSceneItemList', {'sceneName':hold.scene}))
                    observed = items.get(entry.identifier, {})
                    if observed.get('sourceUuid') != entry.uuid or entry.superseded:
                        raise HTTPException(409, 'Scene item changed.')
                    entry.previous = observed.get('sceneItemEnabled') is True
                    if entry.previous:
                        await self._visible(socket, hold.scene, entry, False)
                        entry.changed = True
                    items = self._visual_rows(await self._rpc(socket, 'GetSceneItemList', {'sceneName':hold.scene}))
                    confirmed = items.get(entry.identifier, {})
                    entry.confirmed = confirmed.get('sourceUuid') == entry.uuid and confirmed.get('sceneItemEnabled') is False
                    if not entry.confirmed:
                        raise HTTPException(409, 'Visibility not confirmed.')
                except HTTPException:
                    hold.issues.append('Confirm that '+entry.name+' is hidden in OBS.')
            self.notice = 'Check the listed sources in OBS.' if hold.issues else 'OBS confirmed the selected privacy changes.'
            return self._shield_state()

    async def finish_privacy(self, *, restore):
        async with self.obs.commands:
            hold = self.shield
            if not hold:
                raise HTTPException(409, 'Privacy Shield is no longer active.')
            if not restore:
                self._remember_privacy(None)
                self.notice = 'Privacy Shield ended. The current OBS mute and visibility settings were kept.'
                self.shield = None
                self._privacy_signal()
                return
            if hold.interrupted or hold.socket is not self.obs._connected_socket():
                raise HTTPException(409, 'OBS disconnected. Check its sources and use Keep current settings to end the shield.')
            await self._scope(hold.socket, hold.collection)
            kept = []
            for entry in hold.audio.values():
                if not entry.changed or not entry.confirmed or entry.superseded:
                    if entry.changed or not entry.confirmed:
                        kept.append(entry.name)
                    continue
                try:
                    actual = await self._input(hold.socket, entry.name, uuid=entry.uuid)
                    if actual is None or not actual['muted'] or entry.superseded:
                        kept.append(entry.name)
                        continue
                    await self._write_field(hold.socket, entry.name, 'muted', entry.previous, uuid=entry.uuid)
                    after = await self._input(hold.socket, entry.name, uuid=entry.uuid)
                    if after is None or after['muted'] != entry.previous:
                        kept.append(entry.name)
                except HTTPException:
                    kept.append(entry.name)
            for entry in hold.visuals.values():
                if not entry.changed or not entry.confirmed or entry.superseded:
                    if entry.changed or not entry.confirmed:
                        kept.append(entry.name)
                    continue
                try:
                    items = self._visual_rows(await self._rpc(hold.socket, 'GetSceneItemList', {'sceneName':hold.scene}))
                    observed = items.get(entry.identifier, {})
                    if observed.get('sourceUuid') != entry.uuid or observed.get('sceneItemEnabled') is not False or entry.superseded:
                        kept.append(entry.name)
                        continue
                    await self._visible(hold.socket, hold.scene, entry, entry.previous)
                    items = self._visual_rows(await self._rpc(hold.socket, 'GetSceneItemList', {'sceneName':hold.scene}))
                    if items.get(entry.identifier, {}).get('sceneItemEnabled') != entry.previous:
                        kept.append(entry.name)
                except HTTPException:
                    kept.append(entry.name)
            self.notice = ('Check these sources in OBS: '+', '.join(dict.fromkeys(kept))) if kept else 'Restored the confirmed OBS privacy changes.'
            self._remember_privacy(None)
            self.shield = None
            self._privacy_signal()

    async def save_duck(self, payload):
        async with self.obs.commands:
            socket = self.obs._connected_socket()
            await self._scope(socket, payload.collection)
            if self.duck:
                raise HTTPException(409, 'Wait until current voice playback ends before editing ducking.')
            if payload.source and await self._input(socket, payload.source) is None:
                raise HTTPException(409, 'Select an OBS input with audio to lower during alerts.')
            self._save(payload.collection, duck={'source':payload.source, 'db':payload.db})

    def observe_playback(self, receipt, item):
        key = (receipt.alert_id, receipt.delivery)
        if receipt.state == 'playing' and not receipt.muted:
            duration = item.get('audio_seconds') or item.get('display_seconds') or 30
            self._task(lambda:self._begin_duck(key, max(5, min(300, duration+4))))
        elif receipt.state in ('ended', 'failed') or receipt.muted:
            self._task(lambda:self._end_duck(key))

    async def _begin_duck(self, key, duration):
        if self.shield or self.obs.status != 'connected':
            return
        async with self.obs.commands:
            if self.shield:
                return
            self.duck_receipt = key
            if self.duck_timeout:
                self.duck_timeout.cancel()
                self.duck_timeout = None
            if not self.duck:
                socket = self.obs._connected_socket()
                collection = await self._collection(socket)
                config = self._settings(collection).get('duck', {})
                if not config.get('source'):
                    return
                row = await self._input(socket, config['source'])
                if not row or row['muted'] or row['gain_db'] is None or row['gain_db'] <= -99.9:
                    return
                gain = max(-100, row['gain_db']-config['db'])
                self.duck = ReducedGain(socket, collection, row['name'], row['gain_db'], gain)
                try:
                    await self._write_field(socket, row['name'], 'gain_db', gain)
                finally:
                    # A lost acknowledgement may still have changed the fader.
                    self.duck_timeout = asyncio.get_running_loop().call_later(duration, self._task, lambda:self._end_duck(key))
            else:
                self.duck_timeout = asyncio.get_running_loop().call_later(duration, self._task, lambda:self._end_duck(key))

    async def _end_duck(self, key):
        async with self.obs.commands:
            if key != self.duck_receipt:
                return
            if self.duck_timeout:
                self.duck_timeout.cancel()
                self.duck_timeout = None
            reduced, self.duck = self.duck, None
            self.duck_receipt = None
            if reduced and not reduced.superseded and reduced.socket is self.obs._connected_socket():
                await self._scope(reduced.socket, reduced.collection)
                actual = await self._input(reduced.socket, reduced.name)
                if actual and same('gain_db', actual['gain_db'], reduced.applied) and not reduced.superseded:
                    await self._write_field(reduced.socket, reduced.name, 'gain_db', reduced.before)

    async def close(self):
        self.closing = True
        for timer in (self.meter_expiry, self.duck_timeout):
            if timer:
                timer.cancel()
        for job in tuple(self.jobs):
            job.cancel()
        await asyncio.gather(*tuple(self.jobs), return_exceptions=True)
        if self.meter_socket is not None:
            try:
                await self._stop_meters(self.meter_socket)
            except (OSError, RuntimeError):
                pass
        if self.duck_receipt is not None:
            try:
                await self._end_duck(self.duck_receipt)
            except HTTPException:
                pass
        # Never restore muted or hidden sources during app shutdown.


def service(request, write=False):
    if not desktop(request) or write and request.headers.get('x-mymio-audio-mixer') != '1':
        raise HTTPException(403, 'Use Audio Mixer on the Mymio computer.')
    return request.app.state.obs_audio_mixer


@router.get('')
async def audio_mixer_snapshot(request: Request):
    return await service(request).snapshot()


@router.get('/meters')
async def audio_meters(request: Request):
    return await service(request).meters_snapshot()


@router.patch('/input')
async def audio_input(payload: MixChange, request: Request):
    return await service(request, True).change_input(payload)


@router.put('/preset')
async def capture_mix(payload: Preset, request: Request):
    return await service(request, True).save_preset(payload)


@router.post('/preset/apply')
async def apply_mix(payload: PresetUse, request: Request):
    mixer = service(request, True)
    inputs = await mixer.apply_preset(payload.collection, payload.scene)
    return {'inputs':inputs, 'message':mixer.notice}


@router.put('/duck')
async def save_ducking(payload: Duck, request: Request):
    await service(request, True).save_duck(payload)
    return {'source':payload.source, 'db':payload.db}


@router.post('/privacy')
async def protect_sources(payload: Privacy, request: Request):
    mixer = service(request, True)
    return {'privacy':await mixer.activate(payload), 'message':mixer.notice}


@router.post('/privacy/{action}')
async def end_privacy(action: Literal['restore', 'keep'], request: Request):
    mixer = service(request, True)
    await mixer.finish_privacy(restore=action=='restore')
    return {'privacy':None, 'message':mixer.notice}
