"""Private playback of the recording finished by an owned Greenroom session."""
from dataclasses import dataclass, field
from pathlib import Path
import re
import stat
from tempfile import TemporaryDirectory

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse

from .launchpad_network import desktop
from .request_receipts import owned_thread
from .studio_obs import local_path, media_identity
from .studio_video_media import CONTAINERS, LOCAL_INPUT, inspect_source
from .voice_import_source import ffmpeg_tool, run_process


router = APIRouter(prefix='/api/greenroom/rehearsals', tags=['Private Greenroom media'])
REHEARSAL_ID = re.compile(r'[a-f0-9]{32}')
MAX_PREVIEW_SECONDS = 75
MAX_TRACKS = 6  # OBS can record up to six tracks.
SAVE_RECOVERY = 'The finished recording is still in your OBS recording folder.'
MISSING_MEDIA = 'This rehearsal file is no longer available. Check your OBS recording folder.'
PRIVATE_HEADERS = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
                   'Cross-Origin-Resource-Policy': 'same-origin'}


@dataclass(frozen=True)
class MediaFile:
    path: Path
    identity: tuple

    @classmethod
    def from_path(cls, path):
        info = path.stat()
        if not stat.S_ISREG(info.st_mode) or not info.st_size:
            raise ValueError('The finished file is empty or unreadable.')
        return cls(path, media_identity(path, info))

    def response(self, *, download=False):
        try:
            path = self.path.resolve(strict=True)
            info = path.stat()
            if not stat.S_ISREG(info.st_mode) or media_identity(path, info) != self.identity:
                raise HTTPException(404, MISSING_MEDIA)
        except (OSError, RuntimeError):
            raise HTTPException(404, MISSING_MEDIA) from None
        return FileResponse(path, stat_result=info, headers=PRIVATE_HEADERS,
                            media_type=CONTAINERS[path.suffix.lower()], filename=path.name if download else None)


@dataclass
class PreparedMedia:
    rehearsal_id: str
    source: MediaFile
    workspace: TemporaryDirectory | None = None
    previews: dict[str, MediaFile] = field(default_factory=dict)
    tracks: list[dict] = field(default_factory=list)
    notice: str | None = None

    def url(self, name):
        return f'/api/greenroom/rehearsals/{self.rehearsal_id}/media/{name}'

    def public(self):
        primary = next(iter(self.previews), None)
        return {'filename': self.source.path.name, 'playback_url': self.url(primary) if primary else None,
                'download_url': self.url('recording'), 'tracks': self.tracks, 'media_note': self.notice}

    def file(self, name):
        if name == 'recording':
            return self.source.response(download=True)
        if name not in self.previews:
            raise HTTPException(404, MISSING_MEDIA)
        return self.previews[name].response()


def _preview(source, folder, tracks):
    ffmpeg = ffmpeg_tool('ffmpeg')
    base = [ffmpeg, '-hide_banner', '-nostdin', '-y', '-filter_threads', '2', '-filter_complex_threads', '2']
    source_input = [*LOCAL_INPUT, '-i', source]
    # Cap the review's CPU and disk even if OBS took longer than expected to stop.
    # Leave the untouched original in OBS's recording folder.
    video_options = ['-vf', "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,"
                     'blackdetect=d=0.3:pix_th=0.08:pic_th=0.98',
                     '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p',
                     '-maxrate', '1800k', '-bufsize', '3600k', '-threads:v', '2']
    output_options = ['-t', str(MAX_PREVIEW_SECONDS), '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart']
    video_source, audio_input = source_input, 0
    picture_report = None
    if len(tracks) > 1:
        # Encode the picture once. Each playable rendition swaps only its audio track.
        picture = folder / 'picture.mp4'
        picture_report = run_process([*base, '-v', 'info', *source_input, '-map', '0:V:0', '-an',
                                     *video_options, *output_options, picture], timeout=90, capture_stderr=True)
        video_source, audio_input = [*LOCAL_INPUT, '-i', picture, *source_input], 1
        video_options = ['-c:v', 'copy']
    command = [*base, '-v', 'info', *video_source]
    if tracks:
        filters = ';'.join(f'[{audio_input}:a:{i}]volumedetect[level{i}]' for i in range(len(tracks)))
        command += ['-filter_complex', filters]
    previews = {}
    for index in range(max(1, len(tracks))):
        name = f'track-{index}' if tracks else 'preview'
        output = folder / f'{name}.mp4'
        audio = ['-map', f'[level{index}]', '-c:a', 'aac', '-ac', '2', '-b:a', '128k'] if tracks else ['-an']
        command += ['-map', '0:V:0', *audio, *video_options, *output_options, output]
        previews[name] = output
    report = run_process(command, timeout=90, capture_stderr=True, max_output=128_000)
    if len(tracks) > 1:
        picture.unlink()
    peaks = {int(index): float(level) for index, level in re.findall(
        r'\[Parsed_volumedetect_(\d+) @ [^\]]+\] max_volume: (-?\d+(?:\.\d+)?) dB', report)}
    darkness = sum(map(float, re.findall(r'\bblack_duration:(\d+(?:\.\d+)?)\b', picture_report or report)))
    return previews, peaks, darkness


def _prepare(data_dir, rehearsal_id, recording_path):
    if not REHEARSAL_ID.fullmatch(rehearsal_id):
        raise ValueError('The rehearsal ID is invalid.')
    try:
        path = local_path(recording_path, SAVE_RECOVERY)
        if path.suffix.lower() not in CONTAINERS:
            raise HTTPException(409, SAVE_RECOVERY)
        media = PreparedMedia(rehearsal_id, MediaFile.from_path(path))
    except (OSError, ValueError):
        raise HTTPException(409, 'Mymio could not read the recording OBS saved. ' + SAVE_RECOVERY) from None

    try:
        metadata = inspect_source(path)
        audio_tracks = metadata['audio_tracks'][:MAX_TRACKS]
        media.tracks = [{'index': index, 'label': track['title'] or f'Recorded track {index + 1}',
                         'playback_url': None, 'peak_dbfs': None} for index, track in enumerate(audio_tracks)]
        parent = (Path(data_dir) / 'greenroom-preview').resolve()
        if parent.parent != Path(data_dir).resolve():
            raise ValueError('The preview folder is outside Mymio data.')
        parent.mkdir(exist_ok=True)
        media.workspace = TemporaryDirectory(prefix='review-', dir=parent, ignore_cleanup_errors=True)
        previews, peaks, darkness = _preview(path, Path(media.workspace.name), audio_tracks)
        if MediaFile.from_path(path).identity != media.source.identity:
            raise ValueError('The source changed while the preview was preparing.')
        media.previews = {name: MediaFile.from_path(output) for name, output in previews.items()}
        for index, track in enumerate(media.tracks):
            track.update(playback_url=media.url(f'track-{index}'), peak_dbfs=peaks.get(index))
        notices = []
        if not media.tracks:
            notices.append('OBS saved a picture without any audio tracks. Check the recording audio tracks in OBS Settings → Output.')
        if darkness >= .8 * min(MAX_PREVIEW_SECONDS, metadata['duration']):
            notices.append('Most of the preview is almost black. If this was unexpected, check the visible sources in your OBS scene.')
        if metadata['duration'] > MAX_PREVIEW_SECONDS:
            notices.append('The browser preview shows the first 75 seconds. Download the original for the full recording.')
        media.notice = ' '.join(notices) or None
    except (OSError, ValueError, RuntimeError, TimeoutError):
        if media.workspace is not None:
            media.workspace.cleanup()
            media.workspace = None
        media.notice = 'Mymio could not prepare a browser preview. Download the original to watch it in a media player.'
    return media


async def prepare_media(data_dir, rehearsal_id, recording_path):
    """Run bounded processing off the application loop, keeping the original read-only."""
    return await owned_thread(_prepare, data_dir, rehearsal_id, recording_path)


@router.get('/{rehearsal_id}/media/{name}')
@router.head('/{rehearsal_id}/media/{name}', include_in_schema=False)
def rehearsal_file(request: Request, rehearsal_id: str, name: str):
    if not desktop(request) or request.headers.get('sec-fetch-site') == 'cross-site':
        raise HTTPException(403, 'Watch Greenroom recordings in Mymio on this computer.')
    if not REHEARSAL_ID.fullmatch(rehearsal_id):
        raise HTTPException(404, MISSING_MEDIA)
    media = request.app.state.greenroom.rehearsal_media(rehearsal_id)
    if media is None:
        raise HTTPException(404, MISSING_MEDIA)
    return media.file(name)
