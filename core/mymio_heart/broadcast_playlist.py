"""Play a managed playlist in OBS while leaving output controls with the operator."""

from __future__ import annotations

import asyncio
import ipaddress
from time import monotonic

from fastapi import HTTPException

from .studio_video import directory, get_source


def local_obs(obs):
    host = str(obs.host).strip('[]').casefold()
    if host == 'localhost':
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def managed_video(store, clip):
    identifier, kind = clip['id'], clip['kind']
    if kind == 'recording':
        folder, meta = get_source(store, identifier)
        path = folder / 'source.media'
        if not meta.get('width') or not meta.get('height') or meta.get('origin') == 'episode_track':
            raise HTTPException(422, 'Choose a complete video recording from Studio.')
        duration, title = meta.get('duration'), meta.get('name')
        group = 'sources'
    else:
        job = store.find('jobs', identifier)
        result = (job or {}).get('result') or {}
        if (not job or job.get('kind') != 'studio_video_export' or job.get('status') != 'complete' or
                (kind == 'vertical' and not result.get('vertical_url'))):
            raise HTTPException(404, 'This Studio export is unavailable. Choose a finished video.')
        name = 'vertical.mp4' if kind == 'vertical' else 'edit.mp4'
        path = directory(store, 'exports', identifier) / name
        duration, title = result.get('duration'), result.get('source_name')
        if kind == 'vertical':
            title = (title or 'Studio edit') + ' · Vertical'
        group = 'exports'
    root = store.root / 'studio-video' / group
    if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
        raise HTTPException(404, 'One of the video files was moved or deleted. Update the playlist first.')
    if type(duration) not in (int, float) or not .1 <= duration <= 14400:
        raise HTTPException(422, 'This recording has no usable playback duration.')
    return {'path': path.resolve(), 'duration': duration, 'title': title or 'Studio recording'}


def available_videos(store):
    clips = []
    for info in (store.root / 'studio-video' / 'sources').glob('*/source.json'):
        try:
            modified = info.stat().st_mtime
        except OSError:
            continue
        clips.append((modified, {'id': info.parent.name, 'kind': 'recording'}))
    for job in list(store.data.get('jobs', [])):
        if job.get('kind') == 'studio_video_export' and job.get('status') == 'complete':
            try:
                modified = directory(store, 'exports', job['id']).stat().st_mtime
            except (OSError, HTTPException):
                continue
            clips.append((modified, {'id': job['id'], 'kind': 'export'}))
            if (job.get('result') or {}).get('vertical_url'):
                clips.append((modified, {'id': job['id'], 'kind': 'vertical'}))
    rows = []
    for _, clip in sorted(clips, key=lambda row: row[0], reverse=True)[:160]:
        try:
            video = managed_video(store, clip)
        except (OSError, HTTPException, ValueError):
            continue
        rows.append({**clip, 'title': video['title'], 'duration': video['duration']})
    return rows


async def request(obs, socket, command, payload=None):
    return await obs._request(socket, command, payload or {}, 'Check the OBS connection and selected playlist scene.')


async def program(obs, socket):
    return (await request(obs, socket, 'GetCurrentProgramScene')).get('currentProgramSceneName')


async def output_active(obs, socket):
    output = await request(obs, socket, 'GetStreamStatus')
    return output.get('outputActive') is True and not output.get('outputReconnecting')


async def preflight(obs, settings):
    if not local_obs(obs):
        raise HTTPException(409, 'Playlist files are on this computer. Connect to OBS on this computer.')
    socket = obs._connected_socket()
    scenes = await request(obs, socket, 'GetSceneList')
    available = {row.get('sceneName') for row in scenes.get('scenes', [])}
    if not {settings['scene'], settings['expected_program']} <= available:
        raise HTTPException(409, 'Select two available OBS scenes before arming playback.')
    collection = await request(obs, socket, 'GetSceneCollectionList')
    name = collection.get('currentSceneCollectionName')
    if not name:
        raise HTTPException(409, 'OBS could not confirm its current scene collection.')
    return socket, name


class PlaylistStopped(Exception):
    pass


class OBSPlaylist:
    def __init__(self, state, row, report):
        self.state = state
        self.row = row
        self.report = report
        self.obs = state.obs
        self.config = row['armed']
        self.play_scene = self.config['scene']
        self.return_scene = self.config['expected_program']
        self.socket = None
        self.collection = None
        self.on_program = False
        self.input = None
        self.stop = asyncio.Event()

    async def check_program(self, expected):
        if self.stop.is_set():
            raise PlaylistStopped()
        if self.socket is not self.obs._connected_socket() or await program(self.obs, self.socket) != expected:
            raise HTTPException(409, 'The OBS program changed. The playlist stopped and left your new scene on screen.')
        if not await output_active(self.obs, self.socket):
            raise HTTPException(409, 'Start the stream in OBS before the scheduled time. Playback only runs on an active output.')

    async def remove_source(self):
        if self.input is not None:
            await request(self.obs, self.socket, 'RemoveInput', {'inputName': self.input})
            self.input = None

    async def add_source(self, video, index):
        self.input = f"Mymio Playlist {self.row['id'][:12]} {index+1}"
        try:
            created = await request(self.obs, self.socket, 'CreateInput', {
                'sceneName': self.play_scene, 'inputName': self.input, 'inputKind': 'ffmpeg_source',
                'sceneItemEnabled': False, 'inputSettings': {'is_local_file': True,
                    'local_file': str(video['path']), 'looping': False, 'restart_on_activate': False,
                    'close_when_inactive': True, 'clear_on_media_end': True},
            })
        except HTTPException:
            self.input = None  # Never delete an OBS input that may already have this name.
            raise
        item = created.get('sceneItemId')
        frame = await request(self.obs, self.socket, 'GetVideoSettings')
        width, height = frame.get('baseWidth'), frame.get('baseHeight')
        if any(type(value) is not int or value <= 0 for value in (width, height)) or type(item) is not int:
            raise HTTPException(502, 'OBS did not confirm the playlist layer or canvas size.')
        await request(self.obs, self.socket, 'SetSceneItemTransform', {'sceneName': self.play_scene,
            'sceneItemId': item, 'sceneItemTransform': {'boundsType': 'OBS_BOUNDS_SCALE_INNER',
                'boundsWidth': width, 'boundsHeight': height}})
        await self.check_program(self.play_scene if self.on_program else self.return_scene)
        if not self.on_program:
            self.on_program = True
            await request(self.obs, self.socket, 'SetCurrentProgramScene', {'sceneName': self.play_scene})
        await request(self.obs, self.socket, 'SetSceneItemEnabled', {'sceneName': self.play_scene,
            'sceneItemId': item, 'sceneItemEnabled': True})
        await request(self.obs, self.socket, 'TriggerMediaInputAction', {'inputName': self.input,
            'mediaAction': 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'})

    async def play(self):
        videos = await asyncio.to_thread(lambda: [managed_video(self.state.store, clip) for clip in self.row['clips']])
        try:
            async with self.obs.commands:
                self.socket, self.collection = await preflight(self.obs, self.config)
                if self.collection != self.config['collection']:
                    raise HTTPException(409, 'The OBS scene collection changed. Review and arm this show again.')
                await self.check_program(self.return_scene)
            for index, video in enumerate(videos):
                async with self.obs.commands:
                    await self.remove_source()
                    await self.add_source(video, index)
                await self.report(index + 1, len(videos))
                await self.wait_clip(video['duration'])
        finally:
            if self.socket is not None:
                await self.cleanup()

    async def wait_clip(self, duration):
        start = monotonic()
        saw_video = False
        while True:
            async with self.obs.commands:
                await self.check_program(self.play_scene)
                status = await request(self.obs, self.socket, 'GetMediaInputStatus', {'inputName': self.input})
            state = status.get('mediaState')
            elapsed = monotonic() - start
            cursor = status.get('mediaCursor')
            saw_video = saw_video or state in {'OBS_MEDIA_STATE_PLAYING','OBS_MEDIA_STATE_PAUSED'} or type(cursor) is int and cursor > 0
            if state == 'OBS_MEDIA_STATE_ENDED' and (saw_video or elapsed >= min(1, duration)):
                return
            if state == 'OBS_MEDIA_STATE_ERROR' or (not saw_video and elapsed > 12) or elapsed > duration + 25:
                raise HTTPException(409, 'OBS could not play a playlist item. Check the recording and OBS media layer.')
            try:
                await asyncio.wait_for(self.stop.wait(), .35)
            except TimeoutError:
                continue
            raise PlaylistStopped()

    async def cleanup(self):
        async with self.obs.commands:
            if self.socket is not self.obs._connected_socket():
                raise HTTPException(409, 'OBS disconnected. Check the temporary playlist scene before using it again.')
            if not self.on_program and self.input is None:
                return
            current = await request(self.obs, self.socket, 'GetSceneCollectionList')
            if current.get('currentSceneCollectionName') != self.collection:
                raise HTTPException(409, 'The OBS scene collection changed. Check the previous collection for a playlist layer.')
            try:
                if self.on_program and await program(self.obs, self.socket) == self.play_scene:
                    await request(self.obs, self.socket, 'SetCurrentProgramScene', {'sceneName': self.return_scene})
            finally:
                await self.remove_source()
