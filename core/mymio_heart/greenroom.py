"""Private OBS rehearsals owned by the desktop Mymio session."""
from __future__ import annotations

import asyncio
import math
import os
import time
from dataclasses import dataclass, field
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from .launchpad_network import desktop
from .obs import OBSRequestRejected
from .observability import observe
from .stream_intelligence import Strict
from .studio_obs import local_path, validate_obs_media


router = APIRouter(prefix='/api/greenroom', tags=['Greenroom'])
CONNECT = 'Connect OBS in Streamer → Connections, then return to Greenroom.'
RECORDING = 'OBS is already recording. Stop that recording in OBS before starting a rehearsal.'
BROADCASTING = 'OBS is broadcasting. End the stream before starting a private rehearsal.'
UNKNOWN_OUTPUT = 'OBS could not confirm that it is offline and idle. Check the output controls in OBS.'
STOP_RECOVERY = 'Check OBS. If the rehearsal is still recording, stop it there. Its original stays in the OBS recording folder.'
RECORD_FOLDER = 'Choose an existing recording folder on this computer in OBS → Settings → Output.'
LOCAL_ONLY = 'Open Greenroom in Mymio on this computer.'
STOPPED = 'OBS_WEBSOCKET_OUTPUT_STOPPED'
ACTIVE_STREAM_STATES = {'OBS_WEBSOCKET_OUTPUT_STARTING', 'OBS_WEBSOCKET_OUTPUT_STARTED',
                        'OBS_WEBSOCKET_OUTPUT_RECONNECTING', 'OBS_WEBSOCKET_OUTPUT_RECONNECTED'}
MAX_AUDIO_INPUTS = 32


class StartRehearsal(Strict):
    duration_seconds: Literal[10, 30, 60] = 30


@dataclass
class Rehearsal:
    id: str
    socket: object
    directory: str
    duration_seconds: int
    deadline: float
    status: str = 'recording'
    message: str = 'Recording the OBS program scene.'
    interruption: str | None = None
    final_path: str | None = None
    split_path: str | None = None
    stop_reply_path: str | None = None
    ending: bool = False
    paused: bool = False
    finish: asyncio.Event = field(default_factory=asyncio.Event)
    started: asyncio.Event = field(default_factory=asyncio.Event)
    ended: asyncio.Event = field(default_factory=asyncio.Event)
    events_before_ack: list = field(default_factory=list)
    media: object | None = None
    audio_routing: dict | None = None

    def public(self):
        return {'id': self.id, 'status': self.status, 'duration_seconds': self.duration_seconds,
                'remaining_seconds': max(0, math.ceil(self.deadline - time.monotonic())) if self.status == 'recording' else 0,
                'message': self.message, 'audio_routing':self.audio_routing,
                **(self.media.public() if self.media is not None else {})}


def _boolean(value):
    return value if type(value) is bool else None


def _number(value, places=0):
    if type(value) not in (int, float) or not math.isfinite(value):
        return None
    return round(value, places)


def _file(value):
    return value if isinstance(value, str) and 0 < len(value) <= 32767 else None


def _check(identifier, label, state, detail):
    return {'id': identifier, 'label': label, 'state': state, 'detail': detail}


def _configured_number(value, upper):
    if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 2:
        parsed = int(value)
        if 1 <= parsed <= upper:
            return parsed
    return None


class Greenroom:
    def __init__(self, state):
        self.state = state
        self.obs = state.obs
        self.obs.greenroom = self
        self.rehearsal: Rehearsal | None = None
        self.starting: Rehearsal | None = None
        self.tasks: set[asyncio.Task] = set()
        self.closing = False
        self.streaming_socket = None

    def _spawn(self, coroutine):
        task = asyncio.create_task(coroutine)
        self.tasks.add(task)

        def finished(finished_task):
            self.tasks.discard(finished_task)
            if not finished_task.cancelled():
                finished_task.exception()

        task.add_done_callback(finished)
        return task

    def _connected_socket(self):
        if self.obs.status != 'connected' or self.obs.socket is None:
            raise HTTPException(409, CONNECT)
        return self.obs._connected_socket()

    async def _read(self, socket, kind, data=None):
        try:
            return await self.obs._request(socket, kind, data or {}, 'OBS could not complete this check.')
        except HTTPException:
            return {}

    async def _outputs(self, socket):
        return await asyncio.gather(self._read(socket, 'GetStreamStatus'), self._read(socket, 'GetRecordStatus'))

    @staticmethod
    def _broadcasting(stream):
        if stream.get('outputReconnecting') is True:
            return True
        return _boolean(stream.get('outputActive'))

    def _snapshot(self, stream=None, record=None):
        connected = self.obs.status == 'connected' and self.obs.socket is not None
        broadcasting = self._broadcasting(stream or {}) if connected else None
        recording = _boolean((record or {}).get('outputActive')) if connected else None
        message = 'OBS is ready for a private rehearsal.'
        if not connected:
            message = CONNECT
        elif broadcasting:
            message = BROADCASTING
        elif broadcasting is None or recording is None:
            message = UNKNOWN_OUTPUT
        elif recording:
            run = self.rehearsal
            message = run.message if run is not None and run.status in {'recording', 'finalizing'} else RECORDING
        return {'connected': connected, 'message': message, 'broadcasting': broadcasting, 'recording': recording,
                'scene': self.obs.scene if connected else None,
                'rehearsal': self.rehearsal.public() if self.rehearsal is not None else None}

    async def status(self):
        try:
            socket = self._connected_socket()
        except HTTPException:
            return self._snapshot()
        stream, record = await self._outputs(socket)
        return self._snapshot(stream, record) if socket is self.obs.socket else self._snapshot()

    async def _assert_idle(self, socket):
        stream, record = await self._outputs(socket)
        broadcasting = self._broadcasting(stream)
        recording = _boolean(record.get('outputActive'))
        if broadcasting is True or self.streaming_socket is socket:
            raise HTTPException(409, BROADCASTING)
        if recording is True:
            raise HTTPException(409, RECORDING)
        if broadcasting is None or recording is None or socket is not self.obs.socket:
            raise HTTPException(409, UNKNOWN_OUTPUT)

    async def start(self, duration):
        return await asyncio.shield(self._spawn(self._start(duration)))

    async def _start(self, duration):
        async with self.obs.record_start_lock:
            if self.closing:
                raise HTTPException(503, 'Mymio is closing. Reopen it to start a rehearsal.')
            if self.rehearsal is not None and self.rehearsal.status in {'recording', 'finalizing'}:
                raise HTTPException(409, 'A rehearsal is already in progress. Finish it before starting another.')
            socket = self._connected_socket()
            await self._assert_idle(socket)
            reply = await self.obs._request(socket, 'GetRecordDirectory', {}, RECORD_FOLDER)
            try:
                directory = await asyncio.to_thread(local_path, reply.get('recordDirectory'), RECORD_FOLDER)
                if not directory.is_dir():
                    raise HTTPException(409, RECORD_FOLDER)
            except OSError:
                raise HTTPException(409, RECORD_FOLDER) from None
            routing = await self._audio_outputs(socket) if duration == 10 else None
            await self._assert_idle(socket)
            if self.closing:
                raise HTTPException(503, 'Mymio is closing. Reopen it to start a rehearsal.')
            run = Rehearsal(uuid4().hex, socket, str(directory), duration, time.monotonic() + duration, audio_routing=routing)
            self.starting = run
            try:
                await self.obs._request(socket, 'StartRecord', {},
                                        'OBS could not start the rehearsal. Check recording settings and available storage.')
            except OBSRequestRejected:
                self._release_start_events(run)
                raise
            except HTTPException as error:
                self._release_start_events(run)
                raise HTTPException(error.status_code, 'OBS did not confirm the rehearsal start. ' + STOP_RECOVERY) from None
            finally:
                self.starting = None
            run.events_before_ack.clear()
            self.rehearsal = run
            self._spawn(self._complete(run))
            if self.closing:
                run.finish.set()
            observe(self.state.store, category='stream', event='greenroom_recording_started', message='Private OBS rehearsal started.',
                    details={'duration_seconds': duration})
            return self._snapshot({'outputActive': bool(run.interruption)}, {'outputActive': not run.ended.is_set()})

    def _release_start_events(self, run):
        # A different controller may have won the race to StartRecord. Its normal
        # OBS events must still reach Studio after OBS explicitly rejects our start.
        studio = self.obs.studio_recordings
        if studio is not None:
            for event, data in run.events_before_ack:
                studio.observe_event(run.socket, event, data)

    async def stop(self, identifier):
        run = self.rehearsal
        if run is None or run.id != identifier:
            raise HTTPException(404, 'This rehearsal is no longer open in Greenroom.')
        if run.status == 'recording':
            run.finish.set()
            run.status, run.message = 'finalizing', 'Waiting for OBS to finish saving the recording.'
        return await self.status()

    def _interrupt(self, run, message):
        if run.status == 'recording' and run.interruption is None:
            run.interruption = message
            run.finish.set()

    def connection_changed(self):
        if self.obs.status != 'connected':
            self.streaming_socket = None
        for run in (self.starting, self.rehearsal):
            if run is not None and not run.ended.is_set():
                self._interrupt(run, 'The OBS connection changed during rehearsal. ' + STOP_RECOVERY)

    def observe_event(self, socket, event, data):
        """Return whether a recording event belongs to Greenroom instead of Studio."""
        run = self.starting or self.rehearsal
        phase = data.get('outputState')
        if event == 'StreamStateChanged':
            if data.get('outputActive') is True or phase in ACTIVE_STREAM_STATES:
                self.streaming_socket = socket
                if run is not None and run.socket is socket:
                    self._interrupt(run, 'OBS started streaming during the rehearsal. Greenroom ended its local capture.')
            elif phase == STOPPED and socket is self.streaming_socket:
                self.streaming_socket = None
            return False
        if run is None or run.socket is not socket or event not in {'RecordStateChanged', 'RecordFileChanged'}:
            return False
        if run.status not in {'recording', 'finalizing'} or run.ended.is_set():
            path = _file(data.get('outputPath'))
            return bool(phase == STOPPED and path and run.stop_reply_path
                        and os.path.normcase(path) == os.path.normcase(run.stop_reply_path))
        if self.starting is run and len(run.events_before_ack) < 32:
            run.events_before_ack.append((event, dict(data)))
        if event == 'RecordFileChanged':
            run.split_path = _file(data.get('newOutputPath')) or run.split_path
        elif phase == 'OBS_WEBSOCKET_OUTPUT_STARTED':
            run.started.set()
        elif phase == 'OBS_WEBSOCKET_OUTPUT_PAUSED':
            run.paused = True
        elif phase == 'OBS_WEBSOCKET_OUTPUT_RESUMED':
            run.paused = False
        elif phase == 'OBS_WEBSOCKET_OUTPUT_STOPPING':
            run.ending = True
            run.finish.set()
        elif phase == STOPPED and data.get('outputActive') is False:
            run.final_path = run.split_path or _file(data.get('outputPath'))
            run.ended.set()
            run.finish.set()
        return True

    def owned_rehearsal_id(self):
        run = self.rehearsal
        if (run is not None and run.status == 'recording' and not run.finish.is_set() and not run.paused
                and self.obs.status == 'connected' and self.obs.socket is run.socket and self.streaming_socket is not run.socket
                and time.monotonic() < run.deadline):
            return run.id
        return None

    async def active_rehearsal_id(self):
        identifier = self.owned_rehearsal_id()
        if identifier is None:
            return None
        socket = self.obs.socket
        stream, record = await self._outputs(socket)
        if (self.owned_rehearsal_id() == identifier and self._broadcasting(stream) is False
                and record.get('outputActive') is True and record.get('outputPaused') is False):
            return identifier
        return None

    async def _saved_file(self, run):
        if not run.ended.is_set() and not run.ending:
            record = await self._read(run.socket, 'GetRecordStatus')
            if record.get('outputActive') is False and not run.started.is_set() and self.obs.socket is run.socket:
                try:
                    await asyncio.wait_for(run.started.wait(), timeout=1)
                except TimeoutError:
                    pass
                if run.started.is_set() and not run.ended.is_set() and not run.ending:
                    record = await self._read(run.socket, 'GetRecordStatus')
            if not run.ended.is_set() and not run.ending and record.get('outputActive') is True:
                try:
                    result = await self.obs._request(run.socket, 'StopRecord', {}, STOP_RECOVERY)
                except HTTPException:
                    # An end button in OBS may have raced the Greenroom timer. The
                    # authenticated stop event can still provide this run's file.
                    pass
                else:
                    run.stop_reply_path = _file(result.get('outputPath'))
                    if run.stop_reply_path:
                        return run.final_path or run.split_path or run.stop_reply_path
        if not run.ended.is_set():
            try:
                await asyncio.wait_for(run.ended.wait(), timeout=2)
            except TimeoutError:
                pass
        if not run.final_path:
            raise HTTPException(409, 'Greenroom could not confirm where OBS saved the rehearsal. ' + STOP_RECOVERY)
        return run.final_path

    async def _complete(self, run):
        try:
            try:
                await asyncio.wait_for(run.finish.wait(), max(0, run.deadline - time.monotonic()))
            except TimeoutError:
                pass
            run.status, run.message = 'finalizing', 'Waiting for OBS to finish saving the recording.'
            path = await self._saved_file(run)
            run.message = 'Preparing playback and checking the recorded audio tracks.'
            from .greenroom_media import prepare_media

            canonical = await asyncio.to_thread(validate_obs_media, run.directory, path,
                                                 'The original may still be in the OBS recording folder.')
            run.media = await prepare_media(self.state.store.root, run.id, str(canonical))
            note = (' OBS split this capture. This review shows its last file.' if run.split_path else '')
            run.status = 'ready'
            run.message = (run.interruption or 'Rehearsal ready. Watch and listen before going live.') + note
        except HTTPException as error:
            run.status, run.message = 'failed', str(error.detail)
        except Exception:
            run.status, run.message = 'failed', 'Greenroom could not prepare playback. ' + STOP_RECOVERY
        observe(self.state.store, category='stream', level='info' if run.status == 'ready' else 'warning',
                event=f'greenroom_recording_{run.status}',
                message='Private OBS rehearsal is ready.' if run.status == 'ready' else 'Private OBS rehearsal could not finish.')

    def rehearsal_media(self, rehearsal_id):
        run = self.rehearsal
        return run.media if run is not None and run.status == 'ready' and run.id == rehearsal_id else None

    async def close(self):
        self.closing = True
        if self.rehearsal is not None:
            self.rehearsal.finish.set()
        while self.tasks:
            await asyncio.gather(*list(self.tasks), return_exceptions=True)

    async def _input_routing(self, socket, scene):
        scene_inputs, special, all_inputs = await asyncio.gather(
            self._read(socket, 'GetSceneItemList', {'sceneName': scene}) if scene else asyncio.sleep(0, result={}),
            self._read(socket, 'GetSpecialInputs'), self._read(socket, 'GetInputList'))
        scene_items = scene_inputs.get('sceneItems')
        input_items = all_inputs.get('inputs')
        names = dict.fromkeys(name for name in special.values() if isinstance(name, str) and name)
        for rows, key in ((scene_items, 'sourceName'), (input_items, 'inputName')):
            if isinstance(rows, list):
                names.update(dict.fromkeys(row[key] for row in rows if isinstance(row, dict)
                                           and isinstance(row.get(key), str) and row[key]))
        semaphore = asyncio.Semaphore(6)

        async def read(name):
            async with semaphore:
                return await self._audio_input(socket, name)

        rows = await asyncio.gather(*(read(name) for name in list(names)[:MAX_AUDIO_INPUTS]))
        return [row for row in rows if row is not None], len(names) > MAX_AUDIO_INPUTS

    async def _audio_input(self, socket, name):
        data = {'inputName': name}
        mute = await self._read(socket, 'GetInputMute', data)
        if 'inputMuted' not in mute:
            return None
        routing, monitoring, state, volume = await asyncio.gather(
            self._read(socket, 'GetInputAudioTracks', data), self._read(socket, 'GetInputAudioMonitorType', data),
            self._read(socket, 'GetSourceActive', {'sourceName': name}), self._read(socket, 'GetInputVolume', data))
        tracks = routing.get('inputAudioTracks')
        monitors = {'OBS_MONITORING_TYPE_NONE': 'off', 'OBS_MONITORING_TYPE_MONITOR_ONLY': 'monitor_only',
                    'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT': 'monitor_and_output'}
        return {'name': name, 'muted': _boolean(mute.get('inputMuted')),
                'tracks': [i for i in range(1, 7) if tracks.get(str(i)) is True] if isinstance(tracks, dict) else None,
                'monitor': monitors.get(monitoring.get('monitorType')) if isinstance(monitoring.get('monitorType'), str) else None,
                'active': _boolean(state.get('videoActive')), 'gain_db': _number(volume.get('inputVolumeDb'), 1)}

    async def _audio_outputs(self, socket):
        async def parameter(section, name):
            result = await self._read(socket, 'GetProfileParameter', {'parameterCategory': section, 'parameterName': name})
            return result.get('parameterValue') or result.get('defaultParameterValue')

        mode = await parameter('Output', 'Mode')
        configured = {'recording_tracks': None, 'stream_track': None}
        if mode == 'Simple':
            quality, mask, container = await asyncio.gather(parameter('SimpleOutput', 'RecQuality'),
                parameter('SimpleOutput', 'RecTracks'), parameter('SimpleOutput', 'RecFormat2'))
            configured['stream_track'] = 1
            if quality == 'Stream':
                configured['recording_tracks'] = [1]
                return configured
            if not quality or container == 'flv':
                return configured
        elif mode == 'Advanced':
            track, recording_type, container, mask = await asyncio.gather(parameter('AdvOut', 'TrackIndex'),
                parameter('AdvOut', 'RecType'), parameter('AdvOut', 'RecFormat2'), parameter('AdvOut', 'RecTracks'))
            configured['stream_track'] = _configured_number(track, 6)
            if recording_type != 'Standard':
                return configured
            if container == 'flv':
                mask = await parameter('AdvOut', 'FLVTrack')
        else:
            return configured
        mask = _configured_number(mask, 63)
        if mask is not None:
            configured['recording_tracks'] = [i for i in range(1, 7) if mask & (1 << (i - 1))]
        return configured

    async def checks(self):
        try:
            socket = self._connected_socket()
        except HTTPException:
            return {**self._snapshot(), 'checks': [_check('connection', 'Local OBS connection', 'warning', CONNECT)],
                    'inputs': [], 'stats': {}}

        stream, record = await self._outputs(socket)
        result = self._snapshot(stream, record)
        stats, audio, routing = {}, [], {}
        limited = False
        try:
            async with asyncio.timeout(7):
                stats, (audio, limited), routing = await asyncio.gather(
                    self._stats(socket), self._input_routing(socket, result['scene']), self._audio_outputs(socket))
        except TimeoutError:
            pass
        if socket is not self.obs.socket:
            return {**self._snapshot(), 'checks': [_check('connection', 'Local OBS connection', 'unknown', UNKNOWN_OUTPUT)],
                    'inputs': [], 'stats': {}}
        broadcasting = result['broadcasting']
        connection_ok = broadcasting is not None and result['recording'] is not None
        tests = [_check('connection', 'Local OBS connection', 'pass' if connection_ok else 'warning',
                        'OBS answered the local WebSocket checks.' if connection_ok else UNKNOWN_OUTPUT)]
        scene = result['scene']
        tests.append(_check('scene', 'Program scene', 'pass' if scene else 'unknown',
                            f'OBS is showing “{scene}”. Confirm its picture in the rehearsal recording.' if scene
                            else 'Select the scene you plan to stream in OBS.'))
        warnings = sum(row['muted'] is True or row['tracks'] == [] or row['monitor'] == 'monitor_only' for row in audio)
        audio_detail = (f'{len(audio)} audio inputs checked. Verify you can hear each intended input in the recording.'
                        if audio else 'OBS did not report audio inputs. Check the OBS Audio Mixer.')
        if warnings:
            audio_detail = f'{warnings} of {len(audio)} reported inputs are muted, monitoring-only, or have no assigned tracks.'
        if limited:
            audio_detail += f' Showing the first {MAX_AUDIO_INPUTS} OBS sources.'
        tests.append(_check('audio', 'Audio routing', 'warning' if warnings else 'pass' if audio else 'unknown', audio_detail))
        recording_tracks = routing.get('recording_tracks')
        if recording_tracks:
            excluded = sum(row['active'] is True and row['muted'] is False and row['monitor'] != 'monitor_only'
                           and row['tracks'] and not set(recording_tracks).intersection(row['tracks'])
                           for row in audio if row['tracks'])
            detail = 'OBS records tracks ' + ', '.join(str(track) for track in recording_tracks) + '.'
            if routing['stream_track'] is not None:
                detail += f' This profile uses track {routing["stream_track"]} as its main stream mix.'
            if excluded:
                detail += f' {excluded} active audio inputs are assigned only to other tracks.'
            tests.append(_check('output_audio', 'Recording and stream tracks', 'warning' if excluded else 'pass', detail))
        stream_skipped = _number(stream.get('outputSkippedFrames')) if broadcasting else None
        congestion = _number(stream.get('outputCongestion'), 3) if broadcasting else None
        reconnecting = _boolean(stream.get('outputReconnecting')) if broadcasting else None
        stats.update(stream_skipped_frames=stream_skipped, stream_congestion=congestion, stream_reconnecting=reconnecting,
                     stream_total_frames=_number(stream.get('outputTotalFrames')) if broadcasting else None)
        if broadcasting:
            warning = reconnecting is True or (stream_skipped or 0) > 0 or (congestion or 0) >= .75
            detail = 'OBS reports reconnecting, dropped frames, or congestion. Check the OBS Stats window.' if warning else (
                'OBS reports an active stream. These delivery figures cover its current session.' if stream_skipped is not None else
                'OBS reports an active stream but has no delivery figures yet.')
            tests.append(_check('stream_connection', 'Stream delivery', 'warning' if warning else
                                'pass' if stream_skipped is not None else 'unknown', detail))
        else:
            tests.append(_check('stream_connection', 'Stream delivery', 'unknown',
                                'A local check cannot measure delivery to the streaming service while OBS is offline.'))
        return {**result, 'checks': tests, 'inputs': audio, 'stats': stats, 'routing': routing}

    async def _stats(self, socket):
        started = time.monotonic()
        stats = await self._read(socket, 'GetStats')
        return {'local_latency_ms': round((time.monotonic() - started) * 1000, 1) if stats else None,
                'fps': _number(stats.get('activeFps'), 1), 'render_skipped_frames': _number(stats.get('renderSkippedFrames')),
                'encoding_skipped_frames': _number(stats.get('outputSkippedFrames'))}


def greenroom_request(request: Request, *, changing=False):
    if not desktop(request) or (changing and request.headers.get('x-mymio-greenroom') != '1'):
        raise HTTPException(403, LOCAL_ONLY)
    return request.app.state.greenroom


def _private(data, status=200):
    return JSONResponse(data, status_code=status, headers={'Cache-Control': 'no-store'})


@router.get('/status')
async def status(request: Request):
    return _private(await greenroom_request(request).status())


@router.get('/checks')
async def checks(request: Request):
    return _private(await greenroom_request(request).checks())


@router.post('/rehearsals', status_code=201)
async def start_rehearsal(payload: StartRehearsal, request: Request):
    return _private(await greenroom_request(request, changing=True).start(payload.duration_seconds), status=201)


@router.post('/rehearsals/{identifier}/stop')
async def stop_rehearsal(identifier: str, request: Request):
    return _private(await greenroom_request(request, changing=True).stop(identifier))
