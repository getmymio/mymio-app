import json
import os
from pathlib import Path
import subprocess
import threading
from types import SimpleNamespace
import wave

import pytest
import numpy as np

from mymio_heart import revoice_lipsync as sync
from mymio_heart import revoice_face_worker as faces


def test_mask_must_be_in_frame_and_bounded():
    mask = {'x': .1, 'y': .1, 'width': .6, 'height': .8, 'start': .4, 'end': .84}
    assert sync._window(mask, 320, 240, 1.2) == (32, 24, 192, 192, 10, 21)
    for invalid in ({'x': .5}, {'start': True}, {'end': float('nan')}, {'end': 2}, {'end': .7}):
        with pytest.raises(ValueError):
            sync._window({**mask, **invalid}, 320, 240, 1.2)


def test_face_proposal_checks_local_worker_and_only_returns_dub_windows(tmp_path, monkeypatch):
    video = tmp_path / 'picture.mp4'
    audio = tmp_path / 'dialogue.wav'
    monkeypatch.setattr(sync, 'proposal_available', lambda _: True)
    monkeypatch.setattr(sync, 'ffmpeg_tool', lambda _: 'ffmpeg')
    monkeypatch.setattr(sync, 'runtime_python', lambda _: 'voice-import-python')
    monkeypatch.setattr(sync, '_video_info', lambda *args: (640, 480, 8))

    def worker(command, **kwargs):
        assert command[0] == 'voice-import-python'
        probe = json.loads(command[-1].read_text(encoding='utf-8'))
        assert probe['audio'] == str(audio)
        assert all(1 <= cue['start'] < cue['end'] <= 5 for cue in probe['windows'])
        return json.dumps({'reviewed_windows': 1, 'masks': [
            {'x': .1, 'y': .1, 'width': .6, 'height': .8, **probe['windows'][0]},
        ]})

    monkeypatch.setattr(sync, 'run_process', worker)
    cues = [{'start': 1, 'end': 5}, {'start': 6, 'end': 8, 'keep_original': True}]
    result = sync.propose_masks(SimpleNamespace(root=tmp_path), video, cues, threading.Event(), source_audio=audio)
    assert result['status'] == 'ready'
    assert result['reviewed_windows'] == 1
    assert result['masks'][0]['start'] == pytest.approx(1.12)
    assert result['masks'][0]['end'] == pytest.approx(2.32)


def test_face_proposal_does_not_spend_its_scan_budget_on_duplicate_windows():
    repeated = [{'start': 1., 'end': 2.2, 'confidence': .95}] * 8
    further = {'start': 3., 'end': 4., 'confidence': .8}
    assert sync._candidate_windows([*repeated, further], 5.) == [
        {'start': 1., 'end': 2.2}, {'start': 3., 'end': 4.},
    ]


def test_face_evidence_rejects_multiple_faces_and_splits_cuts():
    box = np.array([60., 40., 85., 110.])
    points = np.array([(81., 75.), (118., 75.), (100., 86.), (90., 105.), (115., 105.)])
    frame = np.zeros((180, 240, 3), dtype=np.uint8)
    detector = SimpleNamespace(faces=lambda _: [(box, points, .9)])
    assert [len(boxes) for _, boxes in faces._stable_runs([frame, frame], detector)] == [2]
    assert [start for start, _ in faces._stable_runs([frame, np.full_like(frame, 160)], detector)] == [0, 1]
    detector.faces = lambda _: [(box, points, .9), (box + 50., points + 50., .8)]
    assert list(faces._stable_runs([frame], detector)) == []


def test_active_speaker_requires_clear_temporal_evidence():
    assert not faces.confidently_speaking(np.ones(11))
    assert not faces.confidently_speaking(np.full(15, .044))
    assert not faces.confidently_speaking(np.r_[np.ones(12), np.zeros(5)])
    assert faces.confidently_speaking(np.linspace(.79, .91, 12))
    assert faces.mfcc(np.zeros(16000), 100).shape == (100, 13)


def test_masked_patch_keeps_the_original_frames_outside_its_window(tmp_path, monkeypatch):
    ffmpeg = sync.ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg is required for the local mask composition check.')
    video, audio, output = [tmp_path / name for name in ('source.mp4', 'dub.wav', 'edited.mp4')]

    def ff(*args):
        return subprocess.check_output([ffmpeg, '-v', 'error', '-y', *map(str, args)], timeout=20)

    ff('-f', 'lavfi', '-i', 'color=blue:s=320x240:r=50:d=2.8',
       '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2.8', '-c:v', 'libx264', '-c:a', 'aac', video)
    ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.08', audio)
    monkeypatch.setattr(sync, '_assets', lambda _store: (Path('test-cli'), Path('test-model'), Path(ffmpeg), 'cpu'))
    monkeypatch.setattr(sync, 'threads_for', lambda store, default: 3)
    real = sync.run_process

    def fake_runner(command, **kwargs):
        if '--family' not in command:
            return real(command, **kwargs)
        work = kwargs['cwd']
        assert command[command.index('--threads') + 1] == '3'
        with wave.open(str(command[command.index('--audio') + 1]), 'rb') as guide:
            assert (guide.getframerate(), guide.getnchannels(), guide.getnframes()) == (16000, 1, 11 * 640)
            assert guide.readframes(11 * 640)[-320:] == bytes(320)
        frames, width, height = 11, 192, 192
        (work/'latentsync_video_rgb24.rgb').write_bytes(bytes((240, 0, 0)) * (frames*width*height))
        (work/'latentsync_video.json').write_text(json.dumps({
            'frames': frames, 'width': width, 'height': height, 'fps': 25, 'format': 'rgb24',
        }), encoding='utf-8')
        return ''

    monkeypatch.setattr(sync, 'run_process', fake_runner)
    mask = {'x': .1, 'y': .1, 'width': .6, 'height': .8, 'start': 2., 'end': 2.44}
    result = sync.render(SimpleNamespace(root=tmp_path), video, audio, output, mask, threading.Event(), output_audio=video)
    assert result['frames'] == 11

    def frame(seconds):
        return ff('-ss', seconds, '-i', output, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1')

    first, fade_in, edited, last = [frame(time) for time in (1.8, 2., 2.2, 2.6)]
    center = (120*320+124)*3
    assert first[center+2] > 200 and fade_in[center+2] > 200 and last[center+2] > 200
    assert edited[center] > 200 and edited[2] > 200
    assert ff('-i', output, '-map', '0:a:0', '-c:a', 'copy', '-f', 'adts', 'pipe:1') == ff(
        '-i', video, '-map', '0:a:0', '-c:a', 'copy', '-f', 'adts', 'pipe:1')
    def video_timestamps(path):
        packets = ff('-i', path, '-map', '0:v:0', '-c:v', 'copy', '-f', 'framecrc', 'pipe:1')
        return sorted(int(row.split(b',')[2]) for row in packets.splitlines() if not row.startswith(b'#'))

    assert video_timestamps(output) == video_timestamps(video)


def test_face_probe_rejects_silence_before_decoding_picture(monkeypatch):
    calls = []

    def silent_audio(command, *args):
        calls.append(args)
        return bytes(16000)

    monkeypatch.setattr(faces, '_ffmpeg', silent_audio)
    request = {'ffmpeg': 'ffmpeg', 'width': 320, 'height': 240, 'video': 'picture.mp4', 'audio': 'dialogue.wav'}
    assert faces._window(request, None, {'start': .4, 'end': 1.2}) is None
    assert len(calls) == 1 and 'dialogue.wav' in calls[0]


def test_lip_sync_reuses_bundled_ffmpeg_and_recovers_from_missing_vulkan_device(tmp_path, monkeypatch):
    from mymio_heart import vulkan_backend

    ffmpeg = tmp_path / 'ffmpeg-bundled'
    ffmpeg.write_bytes(b'ffmpeg fixture')
    calls, updates = [], []
    monkeypatch.setattr(vulkan_backend, 'available_host_bytes', lambda: 8 * 1024**3)
    ticks = iter((0, 10, 10, 21))
    monkeypatch.setattr(sync, 'monotonic', lambda: next(ticks))

    def runner(command, **options):
        calls.append(command[command.index('--backend') + 1])
        executable = 'ffmpeg.exe' if os.name == 'nt' else 'ffmpeg'
        directory = Path(options['env']['PATH'].split(os.pathsep)[0])
        assert (directory / executable).read_bytes() == b'ffmpeg fixture'
        assert options['cwd'].name == calls[-1]
        options['check_running']()
        if calls[-1] == 'vulkan':
            raise sync.MediaToolError('media_tool_failed', 'GPU stopped', 'No Vulkan device available')

    monkeypatch.setattr(sync, 'run_process', runner)
    destination, backend = sync._mouth_motion('runner', 'weights', ffmpeg, 'vulkan', tmp_path, 'face', 'guide',
                                              threading.Event(), lambda *args: updates.append(args))
    assert calls == ['vulkan', 'cpu']
    assert (destination, backend) == (tmp_path / 'cpu', 'cpu')
    assert any('Retrying' in update[-1] for update in updates)
    assert updates[0][1:] == (30, 'Generating mouth motion on the GPU. 10 seconds elapsed.')
    assert updates[-1][1:] == (32, 'Generating mouth motion on the CPU. 11 seconds elapsed.')
