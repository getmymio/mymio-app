"""Download and verify a long Revoice source once for local excerpt cutting."""
import hashlib
import json
from pathlib import Path
import re
import shutil

from .revoice_media import MAX_UPLOAD, _source_track, inspect_upload
from .voice_import_files import atomic_json
from .voice_import_runtime import downloader_python
from .voice_import_source import ImportCancelled, _ytdlp, _youtube_track, inspect_youtube, run_process


DISK_RESERVE = 128 * 1024 ** 2
FORMAT_FIELDS = 'format_id,language,language_preference,format_note,audio_track_id,audio_track'


def _verified_format(stamps, selected):
    for line in stamps.splitlines():
        prefix, _, value = line.partition(':')
        if prefix not in ('revoice-format', 'revoice-formats'):
            continue
        try:
            value = json.loads(value)
        except ValueError:
            continue
        formats = value if isinstance(value, list) else [value]
        if any(isinstance(item, dict) and item.get('format_id') == selected['format_id']
               and _youtube_track(item)[-1] == selected['identity'] for item in formats):
            return True
    return False


def download_batch_source(store, batch, destination, stop):
    """Write an upload receipt only after a bounded original-language download."""
    if stop.is_set():
        raise ImportCancelled()
    destination = Path(destination)
    if destination.resolve() != destination.parent.parent.resolve() / 'uploads' / batch['id']:
        raise ValueError('The source cache is outside the Revoice workspace.')
    destination.mkdir(parents=True, exist_ok=True)

    spec = batch['source']
    python = downloader_python(store)
    metadata = inspect_youtube(python, spec['youtube_url'], cancel=stop)
    if batch['end'] > metadata['duration'] + .1 or metadata['duration'] > 14400:
        raise ValueError('The complete video is outside the cached source limits.')
    selected = _source_track(metadata['audio_tracks'], spec['source_language'])
    if not selected:
        raise ValueError('This video no longer lists a usable original audio track.')
    key = hashlib.sha256(json.dumps([metadata['video_id'], selected['format_id'], selected['identity']]).encode()).hexdigest()[:16]
    scratch = destination / ('master-' + key)
    if scratch.resolve() != destination.resolve() / scratch.name:
        raise ValueError('The source work folder is outside its Revoice workspace.')
    scratch.mkdir(exist_ok=True)

    def working_bytes():
        used = 0
        for path in scratch.iterdir():
            try:
                used += path.stat().st_size
            except FileNotFoundError:
                continue  # The merger can remove its inputs between listing and stat.
        return used

    def check_running():
        if shutil.disk_usage(scratch).free < DISK_RESERVE or working_bytes() > 2 * MAX_UPLOAD:
            raise ValueError('The source download reached its working space limit.')

    try:
        if shutil.disk_usage(scratch).free + working_bytes() < 2 * MAX_UPLOAD + DISK_RESERVE:
            raise ValueError('There is not enough space to cache the full video.')
        audio = selected['format_id']
        stamped = run_process([*_ytdlp(python), '--continue', '--no-overwrites', '--no-simulate',
                               '-f', f'{audio}[height<=1080]/bv[height<=1080]+{audio}', '--merge-output-format', 'mkv',
                               '--max-filesize', str(MAX_UPLOAD), '--output', str(scratch / 'master.%(ext)s'),
                               '--print', 'before_dl:revoice-format:%(.{' + FORMAT_FIELDS + '})j',
                               '--print', 'before_dl:revoice-formats:%(requested_formats.:.{' + FORMAT_FIELDS + '})j',
                               metadata['url']], timeout=1800, cancel=stop, check_running=check_running)
        if not _verified_format(stamped, selected):
            raise ValueError('The cached source did not verify its original audio track.')
        matches = [path for path in scratch.iterdir() if path.is_file() and not path.is_symlink()
                   and re.fullmatch(r'master\.(?:mkv|mp4|webm)', path.name)]
        if len(matches) != 1 or not 0 < matches[0].stat().st_size <= MAX_UPLOAD:
            raise ValueError('The complete video did not fit the source cache limit.')
        media = inspect_upload(matches[0])
        if (not media['has_video'] or len(media['audio_tracks']) != 1 or
                abs(media['duration'] - metadata['duration']) > 1 or media['duration'] + .1 < batch['end']):
            raise ValueError('The cached video did not match the source duration or audio tracks.')
        receipt = {**media, 'id': batch['id'], 'name': batch['name'], 'youtube_video_id': metadata['video_id']}
        staged_receipt = scratch / 'upload.json'
        atomic_json(staged_receipt, receipt)
        if stop.is_set():
            raise ImportCancelled()
        # A receipt marks the matching media ready only after its file is in place.
        committed_receipt = destination / 'upload.json'
        committed_receipt.unlink(missing_ok=True)
        matches[0].replace(destination / 'source.media')
        staged_receipt.replace(committed_receipt)
    except ImportCancelled:
        # yt-dlp keeps its validated format-specific pieces for a resume.
        raise
    except Exception:
        shutil.rmtree(scratch, ignore_errors=True)
        raise
    else:
        shutil.rmtree(scratch, ignore_errors=True)
        return receipt
