"""Moving inset cameras and manual patch tracking, including local decoder checks."""
from pathlib import Path
import subprocess
import sys
from threading import Event
from types import SimpleNamespace

import numpy as np
from PIL import Image
import pytest

from mymio_heart import studio_clip_eyes as eyes, studio_clip_eyes_worker as worker


def automatic(centers, *, length=24, cut=None):
    # Detector observations are supplied in source pixels. The worker still
    # computes inset geometry, identity, cuts, motion and all output keyframes.
    class Detector:
        def faces(self, frame):
            return [((x-12, y-12, 24, 24), None, .95) for x, y in centers(int(frame[0, 0, 0]))]

    def frames():
        for i in range(length):
            frame = np.full((160, 320, 3), 225 if cut and i >= cut else 15, dtype=np.uint8)
            frame[0, 0, 0] = i
            yield frame

    return worker._analyze(dict(start=10.5, end=10.5+length/4, target=None, fps=4),
                           frames(), Detector(), lambda _: None)['scenes']


def test_two_cameras_follow_independent_paths_across_brief_occlusion_and_a_crossing():
    def centers(i):
        left = [(68+i*7, 48)] if i != 8 else []
        return [*left, (252-i*7, 112)]

    scene, = automatic(centers)
    assert set(scene['regions']) == {'camera', 'camera2'}
    tracks = scene.get('camera_tracks', {})
    assert set(tracks) == {'camera', 'camera2'}
    for channel, initial, dx, expected_y in [('camera', 68, 7, 48), ('camera2', 252, -7, 112)]:
        keys = tracks[channel]
        assert keys[0]['time'] == 10.5 and keys[-1]['time'] >= 16
        assert len(keys) > 6
        assert all(a['time'] < b['time'] for a, b in zip(keys, keys[1:]))
        for key in keys:
            cx, cy = worker._center(key)
            assert cx*320 == pytest.approx(initial+dx*4*(key['time']-10.5), abs=6)
            assert cy*160 == pytest.approx(expected_y, abs=5)


def test_single_bad_detection_and_pixel_jitter_cannot_start_a_pan():
    scene, = automatic(lambda i: [(235 if i == 8 else 75+i%3, 75)])
    assert scene['regions']['camera']['x'] < .2
    assert not scene.get('camera_tracks')


@pytest.mark.parametrize('missing', [{8, 10}, {22}])
def test_partial_face_dropout_does_not_create_an_extra_camera_cut(missing):
    scene, = automatic(lambda i: [(228, 80)] if i in missing else [(72, 80), (228, 80)])
    assert scene['regions']['camera']['x'] < .2
    assert scene['regions']['camera2']['x'] > .6


def test_persistent_loss_does_not_turn_camera_two_into_camera_one():
    both, guest = automatic(lambda i: [(228, 80)] if i >= 8 else [(72, 80), (228, 80)])
    assert both['regions']['camera']['x'] < .2
    assert guest['regions'] == {'camera2': both['regions']['camera2']}


def test_relocated_single_inset_stays_in_the_same_camera_slot():
    left, right = automatic(lambda i: [(228, 80)] if i >= 8 else [(72, 80)])
    assert left['regions']['camera']['x'] < .2
    assert right['regions']['camera']['x'] > .6
    assert not left.get('camera_tracks') and not right.get('camera_tracks')


def test_camera_never_interpolates_through_a_cut():
    left, right = automatic(lambda i: [(45+3*i, 68)] if i < 12 else [(275-3*(i-12), 72)], cut=12)
    assert left['end'] == right['start'] == 13.5
    for scene, near_left in [(left, True), (right, False)]:
        keys = scene.get('camera_tracks', {}).get('camera', [])
        assert len(keys) >= 2
        assert all(scene['start'] <= k['time'] < scene['end'] and (k['x'] < .5) == near_left for k in keys)


def manual(missing):
    patch = np.random.default_rng(13).integers(10, 220, size=(32, 48, 3), dtype=np.uint8)
    frames = []
    for i in range(16):
        frame = np.zeros((160, 320, 3), dtype=np.uint8)
        if i not in missing:
            x = 60 + 8*i
            frame[48:80, x:x+48] = patch
        frames.append(frame)
    target = dict(x=60/320, y=48/160, w=48/320, h=32/160)
    return worker._analyze(dict(start=0, end=4, target=target, fps=4), frames, None, lambda _: None)


def test_manually_selected_camera_can_disappear_for_half_a_second_then_recover():
    result = manual({6, 7})
    assert not result['warnings']
    scene, = result['scenes']
    assert scene['track'][0]['x'] == pytest.approx(60/320)
    assert scene['track'][-1]['x'] == pytest.approx(180/320, abs=.005)


def test_lost_manual_camera_still_warns_at_first_missing_frame():
    result = manual(set(range(6, 16)))
    assert '1.50' in result['warnings'][0]
    before, after = result['scenes']
    assert before['end'] == after['start'] == 1.5
    assert 'object' not in after['regions']


def test_tracking_a_specified_patch_needs_no_automatic_face_detector(tmp_path, monkeypatch):
    ffmpeg = eyes.ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('Needs local FFmpeg')
    subprocess.run([ffmpeg, '-v', 'error', '-f', 'lavfi', '-i',
                    'color=c=black:d=2:r=8:s=640x360,drawbox=x=60:y=50:w=80:h=100:c=red:t=fill',
                    '-vcodec', 'libx264', '-threads', '1', '-f', 'mp4', tmp_path/'source.media'],
                   check=True, timeout=20)
    monkeypatch.setattr(eyes, 'proposal_available', lambda _: False)
    result = eyes.detect(None, tmp_path, dict(width=640, height=360, duration=2), 0, 2, Event(),
                         lambda *_: None, target=dict(x=.075, y=.1, w=.18, h=.4))
    assert result['scenes'][0]['regions']['object']['x'] == pytest.approx(.075)
    assert not result['warnings']


def test_local_face_detector_tracks_a_moving_inset_and_reloads_it(tmp_path):
    store = SimpleNamespace(root=Path(__file__).resolve().parents[2]/'data')
    portrait = Path(sys.prefix)/('Lib' if sys.platform == 'win32' else f'lib/python{sys.version_info.major}.{sys.version_info.minor}')
    portrait /= 'site-packages/matplotlib/mpl-data/sample_data/grace_hopper.jpg'
    ffmpeg = eyes.ffmpeg_tool('ffmpeg', required=False)
    if not portrait.is_file() or not eyes.proposal_available(store) or not ffmpeg:
        pytest.skip('Needs local face detector, sample portrait and FFmpeg')
    with Image.open(portrait) as image:
        face = image.resize((120, 141))
    frames = []
    for i in range(24):
        image = Image.new('RGB', (640, 360), '#1d214e')
        image.paste(face, (16+5*i, 192))
        frames.append(image.tobytes())
    subprocess.run([ffmpeg, '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '640x360',
                    '-r', '4', '-i', 'pipe:0', '-vcodec', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1',
                    '-f', 'mp4', tmp_path/'source.media'], input=b''.join(frames), check=True, timeout=20)
    args = (store, tmp_path, dict(width=640, height=360, duration=6), 0, 6, Event(), lambda *_: None)
    result = eyes.detect(*args)
    assert not result['warnings']
    scene, = result['scenes']
    path = scene.get('camera_tracks', {}).get('camera', [])
    assert len(path) >= 5
    assert path[-1]['x'] - path[0]['x'] == pytest.approx(.17, abs=.025)
    assert eyes.detect(*args) == result
