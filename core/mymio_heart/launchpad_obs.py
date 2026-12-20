"""Explicit Launchpad actions over the same local OBS v5 connection used for scene rules."""
from __future__ import annotations

import asyncio
import base64
import binascii
import json
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException

from .obs import OBSConnection, OBSRequestRejected
from .obs_replay import OBSReplay


_LARYNX_FILTER_KIND = 'mymio_larynx_fx_filter'
_LARYNX_PRESET_NAMES = tuple(json.loads(Path(__file__).with_name('larynx_fx_presets.json').read_text(encoding='utf-8')))
_LARYNX_PRESETS = tuple(range(len(_LARYNX_PRESET_NAMES)))
_LARYNX_REFRESH_SECONDS = 4
_LARYNX_TARGET_LIMIT = 64
_LARYNX_REFRESH_BATCH = 4


@dataclass(frozen=True)
class _LarynxState:
    preset: int
    enabled: bool


@dataclass(frozen=True)
class LarynxFXHold:
    source: str
    filter_name: str
    socket: object
    previous: _LarynxState
    applied: _LarynxState
    connection_epoch: int


@dataclass
class OBSMuteHold:
    source: str
    socket: object
    applied: bool
    previous: bool | None = None
    superseded: bool = False


def _name(value: str | None, field: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 256:
        raise HTTPException(422, f'Choose an OBS {field} with a name of up to 256 characters.')
    return value


def _rows(response: dict, field: str) -> list[dict]:
    rows = response.get(field)
    if not isinstance(rows, list) or any(not isinstance(item, dict) for item in rows):
        raise HTTPException(502, 'OBS returned an incomplete source list. Refresh the list and try again.')
    return rows


def _is_preset(value: object) -> bool:
    return type(value) is int and value in _LARYNX_PRESETS


def _preset_from_filter(details: dict) -> int:
    settings = details.get('filterSettings')
    # OBS may omit values stored as plugin defaults. Larynx-FX defaults to Clean.
    preset = settings.get('effect', 0) if isinstance(settings, dict) else None
    if not _is_preset(preset):
        raise HTTPException(502, 'OBS did not report a valid Larynx-FX preset. Check the effect in OBS.')
    return preset


def _enabled_from_filter(details: dict) -> bool:
    enabled = details.get('filterEnabled')
    if not isinstance(enabled, bool):
        raise HTTPException(502, 'OBS did not report whether Larynx-FX is enabled.')
    return enabled


class LaunchpadOBSConnection(OBSConnection):
    timeout_seconds = 5
    # Inputs, Filters, Outputs, Scene Items and Media Inputs. No high-volume subscriptions.
    event_subscriptions = OBSConnection.event_subscriptions | (1 << 3) | (1 << 5) | (1 << 6) | (1 << 7) | (1 << 8)

    def __init__(self, store, events, wake):
        super().__init__(store, events, wake)
        self.replay = OBSReplay(self)
        self.studio_recordings = None
        self.greenroom = None
        self.production = None
        self.production_replay = None
        self.audio_mixer = None
        self.on_air_music = None
        self.record_start_lock = asyncio.Lock()
        self._action_replies: dict[str, asyncio.Future] = {}
        self._action_lock = asyncio.Lock()
        self._mute_holds: dict[str, OBSMuteHold] = {}
        self._larynx_holds: dict[tuple[str, str], LarynxFXHold] = {}
        self._larynx_watch: dict[str, set[str]] = {}
        self._larynx_states: dict[tuple[str, str], _LarynxState] = {}
        self._larynx_checked: dict[str, float] = {}
        self._larynx_readback: asyncio.Task | None = None
        self._larynx_revision = 0
        self._larynx_epoch = 0

    def _connected_socket(self):
        if self.refreshing_collection:
            raise HTTPException(409, 'OBS is switching scene collections. Wait for the controls to return, then try again.')
        if self.status != 'connected' or self.socket is None:
            raise HTTPException(409, 'Connect OBS in Streamer before using this Launchpad action.')
        return self.socket

    async def changed(self):
        if self.status != 'connected':
            self.replay.disconnected()
            if self.audio_mixer is not None:
                self.audio_mixer.connection_lost()
            if self.production is not None:
                self.production.connection_lost()
            if self.greenroom is not None:
                self.greenroom.connection_changed()
            self._mute_holds.clear()
            self._larynx_epoch += 1
            self._larynx_holds.clear()
            self._larynx_states.clear()
            self._larynx_checked.clear()
            if self._larynx_readback is not None:
                self._larynx_readback.cancel()
            for future in self._action_replies.values():
                if not future.done():
                    message = ('OBS switched scene collections during this action. Check its state before pressing the pad again.'
                               if self.refreshing_collection else 'The OBS connection closed. Check OBS before pressing the pad again.')
                    future.set_exception(HTTPException(503, message))
        await super().changed()

    async def close(self):
        await super().close()
        if self._larynx_readback is not None:
            await asyncio.gather(self._larynx_readback, return_exceptions=True)

    async def _frame(self, frame):
        data = frame.get('d') if isinstance(frame, dict) else None
        if isinstance(data, dict) and frame.get('op') == 7:
            future = self._action_replies.get(data.get('requestId'))
            if future is not None:
                if not future.done():
                    future.set_result(data)
                return
        if self.status == 'connected' and isinstance(data, dict) and frame.get('op') == 5:
            value = data.get('eventData')
            if isinstance(value, dict):
                event_type = data.get('eventType')
                private = self.greenroom is not None and self.greenroom.observe_event(self.socket, event_type, value)
                if event_type == 'ReplayBufferSaved':
                    self.replay.saved_event(value.get('savedReplayPath'))
                elif event_type in ('RecordStateChanged', 'RecordFileChanged') and self.studio_recordings is not None and not private:
                    self.studio_recordings.observe_event(self.socket, event_type, value)
                self._mute_event(event_type, value)
                self._larynx_event(event_type, value)
                if self.production is not None:
                    self.production.observe_event(self.socket, event_type, value)
                if self.production_replay is not None:
                    self.production_replay.observe_event(self.socket, event_type, value)
                if self.audio_mixer is not None:
                    self.audio_mixer.observe_event(self.socket, event_type, value)
                if self.on_air_music is not None:
                    self.on_air_music.observe(self.socket, event_type, value)
        await super()._frame(frame)

    def _larynx_event(self, event, data):
        if event in ('InputRemoved', 'InputNameChanged'):
            source = data.get('oldInputName' if event == 'InputNameChanged' else 'inputName')
            if isinstance(source, str):
                names = self._larynx_watch.get(source, set()) | {name for input_name, name in self._larynx_holds if input_name == source}
                for name in names:
                    self._larynx_forget((source, name))
            return
        if event not in ('SourceFilterNameChanged', 'SourceFilterRemoved', 'SourceFilterCreated',
                         'SourceFilterSettingsChanged', 'SourceFilterEnableStateChanged'):
            return
        source = data.get('sourceName')
        name = data.get('oldFilterName' if event == 'SourceFilterNameChanged' else 'filterName')
        if not isinstance(source, str) or not isinstance(name, str):
            return
        key = (source, name)
        if event in ('SourceFilterNameChanged', 'SourceFilterRemoved', 'SourceFilterCreated'):
            self._larynx_forget(key)
            return
        current = self._larynx_states.get(key)
        if current is not None:
            try:
                updated = (_LarynxState(_preset_from_filter(data), current.enabled)
                           if event == 'SourceFilterSettingsChanged'
                           else _LarynxState(current.preset, _enabled_from_filter(data)))
            except HTTPException:
                self._larynx_states.pop(key, None)
                self._larynx_checked.pop(source, None)
                self._larynx_revision += 1
            else:
                self._remember_larynx_state(key, updated)
        elif name in self._larynx_watch.get(source, ()):
            # An event can overtake the initial readback, when no complete
            # state exists yet. Let the next read collect both values.
            self._larynx_checked.pop(source, None)
            self._larynx_revision += 1

    def _larynx_forget(self, key):
        source, name = key
        if name in self._larynx_watch.get(source, ()) or key in self._larynx_holds:
            self._larynx_revision += 1
            self._larynx_checked.pop(source, None)
            self._larynx_states.pop(key, None)
            self._larynx_holds.pop(key, None)

    def _remember_larynx_state(self, key, state):
        source, name = key
        if name in self._larynx_watch.get(source, ()):
            self._larynx_revision += 1
            self._larynx_states[key] = state

    def larynx_snapshot(self, targets):
        """Show confirmed values and refresh configured inputs without blocking the board feed."""
        if self.status != 'connected' or self.socket is None:
            return []
        watch = {}
        for source, name in islice(targets, _LARYNX_TARGET_LIMIT):
            watch.setdefault(source, set()).add(name)
        if watch != self._larynx_watch:
            self._larynx_checked = {source: stamp for source, stamp in self._larynx_checked.items()
                                    if watch.get(source) == self._larynx_watch.get(source)}
            self._larynx_states = {key: state for key, state in self._larynx_states.items()
                                   if key[1] in watch.get(key[0], ())}
            self._larynx_watch = watch
        if self._larynx_readback is None or self._larynx_readback.done():
            now = asyncio.get_running_loop().time()
            due = sorted((source for source in watch if now - self._larynx_checked.get(source, -float('inf')) >= _LARYNX_REFRESH_SECONDS),
                         key=lambda source: self._larynx_checked.get(source, -float('inf')))
            if due:
                self._larynx_readback = asyncio.create_task(self._refresh_larynx(due[:_LARYNX_REFRESH_BATCH]))
        return [{'source': source, 'filter_name': name, 'preset': state.preset, 'enabled': state.enabled,
                 'held': (source, name) in self._larynx_holds and self._larynx_holds[source, name].applied == state}
                for (source, name), state in sorted(self._larynx_states.items())]

    async def _refresh_larynx(self, sources):
        socket = self.socket
        epoch = self._larynx_epoch

        async def refresh(source):
            now = asyncio.get_running_loop().time()
            revision = self._larynx_revision
            self._larynx_checked[source] = now
            try:
                rows = await self._source_filters(socket, source)
            except HTTPException:
                rows = []
            if epoch != self._larynx_epoch or revision != self._larynx_revision:
                return
            configured = self._larynx_watch.get(source, ())
            states = {}
            for row in rows:
                name = row.get('filterName')
                if isinstance(name, str) and name in configured and row.get('filterKind') == _LARYNX_FILTER_KIND:
                    try:
                        states[name] = _LarynxState(_preset_from_filter(row), _enabled_from_filter(row))
                    except HTTPException:
                        continue
            for name in configured:
                key = (source, name)
                if name in states:
                    self._larynx_states[key] = states[name]
                else:
                    self._larynx_states.pop(key, None)

        await asyncio.gather(*(refresh(source) for source in sources))

    async def _request(self, socket, kind: str, data: dict, failure: str) -> dict:
        if self._connected_socket() is not socket:
            raise HTTPException(409, 'OBS reconnected during this action. Check its state before trying again.')
        request_id = uuid4().hex
        future = asyncio.get_running_loop().create_future()
        self._action_replies[request_id] = future
        try:
            async with asyncio.timeout(self.timeout_seconds):
                await socket.send(json.dumps({'op': 6, 'd': {
                    'requestId': request_id, 'requestType': kind, 'requestData': data,
                }}))
                ack = await future
        except TimeoutError:
            raise HTTPException(504, 'OBS did not confirm the request in time. Check its state before trying again.') from None
        except (HTTPException, asyncio.CancelledError):
            raise
        except Exception:
            raise HTTPException(503, 'Could not reach OBS. Check the connection and the source before trying again.') from None
        finally:
            self._action_replies.pop(request_id, None)
            if not future.done():
                future.cancel()
            elif not future.cancelled():
                # A disconnect can complete this future while socket.send itself raises.
                future.exception()
        status = ack.get('requestStatus')
        if not isinstance(status, dict) or ack.get('requestType') != kind or not isinstance(status.get('result'), bool):
            raise HTTPException(502, 'OBS returned an incomplete confirmation. Check the source in OBS.')
        if not status['result']:
            raise OBSRequestRejected(409, failure, obs_code=status.get('code'))
        response = ack.get('responseData', {})
        if not isinstance(response, dict):
            raise HTTPException(502, 'OBS returned an unreadable response. Check the source in OBS.')
        return response

    async def _program_scene(self, socket) -> str:
        response = await self._request(socket, 'GetCurrentProgramScene', {}, 'Open a program scene in OBS and try again.')
        name = response.get('sceneName') or response.get('currentProgramSceneName')
        if not isinstance(name, str) or not name:
            raise HTTPException(502, 'OBS did not identify the current program scene. Choose a scene for this pad.')
        return name

    async def _scene_items(self, socket, scene: str) -> list[dict]:
        response = await self._request(socket, 'GetSceneItemList', {'sceneName': scene},
                                       f'OBS could not read scene “{scene}”. Refresh the scene list.')
        return _rows(response, 'sceneItems')

    async def targets(self, scene: str | None = None) -> dict:
        """Offer names for configuring a pad. This performs only reads, including on a live stream."""
        socket = self._connected_socket()
        target_scene = _name(scene, 'scene') if scene is not None else await self._program_scene(socket)
        response = await self._request(socket, 'GetInputList', {}, 'OBS could not list its inputs. Refresh the list.')
        inputs = _rows(response, 'inputs')
        scene_items = await self._scene_items(socket, target_scene)
        names = [row for row in inputs if isinstance(row.get('inputName'), str)]
        media = [row['inputName'] for row in names if (row.get('unversionedInputKind') or row.get('inputKind'))
                 in {'ffmpeg_source', 'vlc_source'}]
        return {
            'scene': target_scene, 'scenes': list(self.scenes),
            'inputs': [row['inputName'] for row in names], 'media': media,
            'items': list(dict.fromkeys(row['sourceName'] for row in scene_items if isinstance(row.get('sourceName'), str))),
        }

    async def larynx_filters(self, source: str) -> dict[str, list[str]]:
        source = _name(source, 'input')
        return {'filters': [row['filterName'] for row in await self._source_filters(self._connected_socket(), source)
                            if row.get('filterKind') == _LARYNX_FILTER_KIND and isinstance(row.get('filterName'), str)]}

    async def _source_filters(self, socket, source):
        response = await self._request(socket, 'GetSourceFilterList', {'sourceName': source},
                                       f'OBS could not list filters on “{source}”. Check the input name.')
        return _rows(response, 'filters')

    async def _larynx_details(self, socket, fields: dict) -> dict:
        source, filter_name = fields['sourceName'], fields['filterName']
        details = await self._request(socket, 'GetSourceFilter', fields,
                                      f'OBS could not find filter “{filter_name}” on “{source}”. Check its name in OBS.')
        if details.get('filterKind') != _LARYNX_FILTER_KIND:
            raise HTTPException(409, 'The selected filter is not Larynx-FX. Check its name in OBS.')
        return details

    async def _set_larynx_effect(self, socket, fields: dict, preset: int):
        await self._request(socket, 'SetSourceFilterSettings', {
            **fields, 'filterSettings': {'effect': preset}, 'overlay': True,
        }, 'OBS could not change the Larynx-FX preset.')

    async def _set_larynx_enabled(self, socket, fields: dict, enabled: bool):
        await self._request(socket, 'SetSourceFilterEnabled', {**fields, 'filterEnabled': enabled},
                            'OBS could not change the Larynx-FX bypass state.')

    def _check_larynx_context(self, socket, epoch):
        if epoch != self._larynx_epoch or self._connected_socket() is not socket:
            raise HTTPException(409, 'OBS changed connections or scene collections. Check Larynx-FX in OBS.')

    async def _switch_larynx_state(self, socket, epoch, fields: dict, current: _LarynxState, target: _LarynxState):
        self._check_larynx_context(socket, epoch)
        if current.enabled and not target.enabled:
            await self._set_larynx_enabled(socket, fields, False)
            self._check_larynx_context(socket, epoch)
        if current.preset != target.preset:
            await self._set_larynx_effect(socket, fields, target.preset)
            self._check_larynx_context(socket, epoch)
        if target.enabled and not current.enabled:
            await self._set_larynx_enabled(socket, fields, True)
            self._check_larynx_context(socket, epoch)

    async def _apply_larynx_state(self, socket, epoch, fields, key, current, target):
        try:
            await self._switch_larynx_state(socket, epoch, fields, current, target)
        except (HTTPException, asyncio.CancelledError) as error:
            # A mutation may have completed before losing its reply. Roll back
            # only values this transition could have applied, on the same collection.
            self._larynx_states.pop(key, None)
            self._larynx_checked.pop(key[0], None)
            self._larynx_revision += 1
            try:
                self._check_larynx_context(socket, epoch)
                observed = await self._read_larynx_state(socket, fields)
                intermediate = (_LarynxState(current.preset, False) if current.enabled and not target.enabled
                                else _LarynxState(target.preset, current.enabled))
                if observed in (target, intermediate):
                    await self._switch_larynx_state(socket, epoch, fields, observed, current)
                    observed = current
                self._remember_larynx_state(key, observed)
            except HTTPException:
                if isinstance(error, HTTPException):
                    raise HTTPException(error.status_code, 'OBS could not confirm or restore the Larynx-FX change. Check the filter in OBS.') from error
            raise
        self._remember_larynx_state(key, target)

    async def _read_larynx_state(self, socket, fields: dict) -> _LarynxState:
        details = await self._larynx_details(socket, fields)
        return _LarynxState(_preset_from_filter(details), _enabled_from_filter(details))

    async def begin_larynx_hold(self, *, source: str, filter_name: str, preset: int | None, bypass: bool) -> LarynxFXHold:
        source, filter_name = _name(source, 'input'), _name(filter_name, 'filter')
        if preset is not None and not _is_preset(preset):
            raise HTTPException(422, 'Choose a Larynx-FX preset.')
        if not isinstance(bypass, bool):
            raise HTTPException(422, 'Choose whether Larynx-FX is enabled while held.')
        socket = self._connected_socket()
        epoch = self._larynx_epoch
        fields = {'sourceName': source, 'filterName': filter_name}
        key = (source, filter_name)
        async with self._action_lock:
            if key in self._larynx_holds:
                raise HTTPException(409, 'This Larynx-FX filter is already held. Release the other button first.')
            previous = await self._read_larynx_state(socket, fields)
            target = _LarynxState(previous.preset if preset is None else preset, not bypass)
            await self._apply_larynx_state(socket, epoch, fields, key, previous, target)
            hold = LarynxFXHold(source, filter_name, socket, previous, target, epoch)
            self._larynx_holds[key] = hold
            return hold

    async def restore_larynx_hold(self, hold: LarynxFXHold) -> str:
        key = (hold.source, hold.filter_name)
        fields = {'sourceName': hold.source, 'filterName': hold.filter_name}
        async with self._action_lock:
            if hold.connection_epoch != self._larynx_epoch:
                raise HTTPException(409, 'OBS changed connections or scene collections during the hold. Check Larynx-FX in OBS.')
            if self._larynx_holds.get(key) is not hold:
                return 'Larynx-FX is already released.'
            try:
                current = await self._read_larynx_state(hold.socket, fields)
                if self._larynx_holds.get(key) is not hold or current != hold.applied:
                    self._remember_larynx_state(key, current)
                    return f'Kept the newer Larynx-FX settings on “{hold.source}”.'
                await self._apply_larynx_state(hold.socket, hold.connection_epoch, fields, key, current, hold.previous)
            except HTTPException as error:
                raise HTTPException(error.status_code, f'Could not restore Larynx-FX on “{hold.source}”. Check the effect and bypass state in OBS.') from error
            finally:
                self._larynx_holds.pop(key, None)
            return f'Restored Larynx-FX on “{hold.source}”.'

    async def _larynx_action(self, socket, action: str, source: str, filter_name: str, *,
                             preset: int | None, value: bool | None, presets: list[int] | tuple[int, ...] | None,
                             direction: str, epoch: int) -> str:
        key = (source, filter_name)
        fields = {'sourceName': source, 'filterName': filter_name}
        current = await self._read_larynx_state(socket, fields)
        if action == 'obs_larynx_bypass':
            wanted = not current.enabled if value is None else not value
            await self._apply_larynx_state(socket, epoch, fields, key, current, _LarynxState(current.preset, wanted))
            self._larynx_holds.pop(key, None)
            return f'Larynx-FX is {"enabled" if wanted else "bypassed"} on “{source}”.'
        if action == 'obs_larynx_cycle':
            if (direction not in ('next', 'previous') or presets is not None and
                (not isinstance(presets, (list, tuple)) or any(not _is_preset(item) for item in presets)
                 or len(set(presets)) != len(presets) or len(presets) == 1)):
                raise HTTPException(422, 'Choose a cycle direction and at least two different presets, or use the full list.')
            order = presets or _LARYNX_PRESETS
            step = 1 if direction == 'next' else -1
            index = (order.index(current.preset) + step) % len(order) if current.preset in order else (0 if step == 1 else -1)
            preset = order[index]
        if not _is_preset(preset):
            raise HTTPException(422, 'Choose a Larynx-FX preset.')
        await self._apply_larynx_state(socket, epoch, fields, key, current, _LarynxState(preset, True))
        self._larynx_holds.pop(key, None)
        return f'“{_LARYNX_PRESET_NAMES[preset]}” is active on “{source}”.'

    async def program_image(self) -> tuple[str, str]:
        socket = self._connected_socket()
        scene = self.scene or await self._program_scene(socket)
        return scene, await self.scene_image(socket, scene)

    async def scene_image(self, socket, scene: str) -> str:
        response = await self._request(socket, 'GetSourceScreenshot', {
            'sourceName': scene, 'imageFormat': 'jpg', 'imageWidth': 480, 'imageHeight': 270,
            'imageCompressionQuality': 55,
        }, 'OBS could not capture the current scene. Check that the scene is active.')
        image = response.get('imageData')
        if isinstance(image, str) and len(image) < 300_000:
            mime, _, data = image.partition(',')
            if mime in {'data:image/jpeg;base64', 'data:image/jpg;base64'}:
                try:
                    if base64.b64decode(data, validate=True).startswith(b'\xff\xd8\xff'):
                        return 'data:image/jpeg;base64,' + data
                except (ValueError, binascii.Error):
                    pass
        raise HTTPException(502, 'OBS did not return a valid preview image.')

    async def _scene_source(self, socket, scene: str, source: str) -> tuple[int, bool]:
        rows = [row for row in await self._scene_items(socket, scene) if row.get('sourceName') == source]
        if not rows:
            raise HTTPException(409, f'Add “{source}” directly to scene “{scene}” in OBS, or choose another source.')
        if len(rows) != 1:
            raise HTTPException(409, f'“{source}” appears more than once in “{scene}”. Choose a source with one placement.')
        item_id, enabled = rows[0].get('sceneItemId'), rows[0].get('sceneItemEnabled')
        if type(item_id) is not int or not isinstance(enabled, bool):
            raise HTTPException(502, 'OBS did not confirm the scene item or its visibility. Refresh the source list.')
        return item_id, enabled

    async def _set_visible(self, socket, scene: str, item_id: int, enabled: bool):
        if enabled and self.audio_mixer is not None and self.audio_mixer.blocks_reveal(scene, item_id):
            raise HTTPException(409, 'Restore this source through Privacy Shield before showing it from Launchpad.')
        await self._request(socket, 'SetSceneItemEnabled', {
            'sceneName': scene, 'sceneItemId': item_id, 'sceneItemEnabled': enabled,
        }, f'OBS could not change the source in “{scene}”. Refresh its scene items.')

    async def _media(self, socket, source: str, scene: str | None, show: bool) -> str:
        item_to_restore = None
        if show:
            scene = scene if scene is not None else await self._program_scene(socket)
            item_id, visible = await self._scene_source(socket, scene, source)
            if not visible:
                await self._request(socket, 'GetMediaInputStatus', {'inputName': source},
                                    f'“{source}” must be a playable media input in OBS.')
                await self._set_visible(socket, scene, item_id, True)
                item_to_restore = item_id
        try:
            await self._request(socket, 'TriggerMediaInputAction', {
                'inputName': source, 'mediaAction': 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART',
            }, f'OBS could not restart “{source}”. Check the Media Source and its file in OBS.')
        except OBSRequestRejected:
            if item_to_restore is not None:
                try:
                    await self._set_visible(socket, scene, item_to_restore, False)
                except HTTPException:
                    raise HTTPException(409, f'OBS rejected playback. Check the visibility of “{source}” in “{scene}”.') from None
            raise
        return f'OBS accepted a restart for “{source}”.' if not show else f'“{source}” is enabled in “{scene}”. OBS accepted the restart.'

    def _mute_event(self, kind, value):
        source = value.get('inputName')
        if not isinstance(source, str):
            return
        if kind in ('InputRemoved', 'InputCreated', 'InputNameChanged'):
            self._mute_holds.pop(source, None)
            if kind == 'InputNameChanged' and isinstance(old := value.get('oldInputName'), str):
                self._mute_holds.pop(old, None)
        elif kind == 'InputMuteStateChanged' and isinstance(muted := value.get('inputMuted'), bool):
            if (hold := self._mute_holds.get(source)) is not None and muted != hold.applied:
                hold.superseded = True

    async def _read_mute(self, socket, source):
        result = await self._request(socket, 'GetInputMute', {'inputName': source},
                                     f'OBS could not read the mute state for “{source}”. Choose an input with audio.')
        muted = result.get('inputMuted')
        if not isinstance(muted, bool):
            raise HTTPException(502, 'OBS did not report the current mute state. Check its audio mixer.')
        return muted

    async def _set_mute(self, socket, source, muted):
        if not muted and self.audio_mixer is not None and self.audio_mixer.blocks_unmute(source):
            raise HTTPException(409, 'Restore this input through Privacy Shield before unmuting it from Launchpad.')
        await self._request(socket, 'SetInputMute', {'inputName': source, 'inputMuted': muted},
                            f'OBS could not change the mute state for “{source}”. Choose an input with audio.')

    async def _restore_mute(self, hold):
        source = hold.source
        if self._mute_holds.get(source) is not hold:
            return f'OBS changed “{source}” or reconnected. Check its mute state in OBS.'
        if hold.superseded:
            return f'Kept the latest mute setting for “{source}”.'
        if hold.previous == hold.applied:
            return f'“{source}” is {"muted" if hold.applied else "unmuted"}.'
        muted = await self._read_mute(hold.socket, source)
        if self._mute_holds.get(source) is not hold or hold.superseded or muted != hold.applied:
            return f'Kept the latest mute setting for “{source}”.'
        await self._set_mute(hold.socket, source, hold.previous)
        return f'Restored “{source}” to {"muted" if hold.previous else "unmuted"}.'

    async def begin_mute_hold(self, *, source: str, value: bool) -> OBSMuteHold:
        source = _name(source, 'input')
        socket = self._connected_socket()
        async with self._action_lock:
            if source in self._mute_holds:
                raise HTTPException(409, 'Release the other momentary button for this microphone first.')
            hold = OBSMuteHold(source, socket, value)
            self._mute_holds[source] = hold
            try:
                hold.previous = await self._read_mute(socket, source)
                if self._mute_holds.get(source) is not hold or hold.superseded:
                    raise HTTPException(409, f'OBS changed “{source}” while the button was starting. Try again.')
                if hold.previous != value:
                    try:
                        await self._set_mute(socket, source, value)
                    except (HTTPException, asyncio.CancelledError) as error:
                        # If the acknowledgement was lost, try to undo only our own change.
                        try:
                            await self._restore_mute(hold)
                        except HTTPException:
                            if isinstance(error, HTTPException):
                                raise HTTPException(error.status_code, f'Check the mute state for “{source}” in OBS.') from error
                        raise
            except BaseException:
                self._mute_holds.pop(source, None)
                raise
            return hold

    async def restore_mute_hold(self, hold: OBSMuteHold) -> str:
        async with self._action_lock:
            try:
                return await self._restore_mute(hold)
            finally:
                if self._mute_holds.get(hold.source) is hold:
                    self._mute_holds.pop(hold.source)

    async def perform(self, action: str, *, scene: str | None = None, source: str | None = None,
                      value: bool | None = None, show: bool = False, filter_name: str | None = None,
                      preset: int | None = None, presets: list[int] | tuple[int, ...] | None = None,
                      direction: str = 'next') -> str:
        larynx_actions = {'obs_larynx_preset', 'obs_larynx_bypass', 'obs_larynx_cycle'}
        if action not in {'obs_scene', 'obs_mute', 'obs_visibility', 'obs_media'} | larynx_actions:
            raise HTTPException(422, 'Choose a supported OBS Launchpad action.')
        if scene is not None:
            scene = _name(scene, 'scene')
        if action == 'obs_scene':
            scene = _name(scene, 'scene')
        else:
            source = _name(source, 'source')
        if (value is not None and not isinstance(value, bool)) or not isinstance(show, bool):
            raise HTTPException(422, 'Choose an on or off state or use the toggle option.')
        # Bind each press to the connection it arrived on, even while another toggle is finishing.
        socket = self._connected_socket()
        larynx_epoch = self._larynx_epoch
        async with self._action_lock:
            if action == 'obs_scene':
                await self._request(socket, 'SetCurrentProgramScene', {'sceneName': scene},
                                    f'OBS could not switch to “{scene}”. Check that the scene still exists.')
                return f'OBS selected “{scene}” as the program scene.'
            if action in larynx_actions:
                return await self._larynx_action(socket, action, source, _name(filter_name, 'filter'),
                                                 preset=preset, value=value, presets=presets, direction=direction,
                                                 epoch=larynx_epoch)
            if action == 'obs_mute':
                if value is None:
                    result = await self._request(socket, 'ToggleInputMute', {'inputName': source},
                                                 f'OBS could not change the mute state for “{source}”. Choose an input with audio.')
                    muted = result.get('inputMuted')
                else:
                    await self._set_mute(socket, source, value)
                    muted = value
                if (hold := self._mute_holds.get(source)) is not None:
                    hold.superseded = True
                if not isinstance(muted, bool):
                    raise HTTPException(502, 'OBS did not report the resulting mute state. Check its audio mixer.')
                return f'“{source}” is muted.' if muted else f'“{source}” is unmuted.'
            if action == 'obs_visibility':
                scene = scene if scene is not None else await self._program_scene(socket)
                item_id, enabled = await self._scene_source(socket, scene, source)
                wanted = not enabled if value is None else value
                if enabled != wanted:
                    await self._set_visible(socket, scene, item_id, wanted)
                return f'“{source}” is {"enabled" if wanted else "hidden"} in “{scene}”.'
            return await self._media(socket, source, scene, show)
