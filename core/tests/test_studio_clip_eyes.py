"""Clip Farm framing checks, including a complete local decode and face lookup."""
import math
from pathlib import Path
import subprocess
import sys
from threading import Event
from types import SimpleNamespace

import numpy as np
from PIL import Image, ImageDraw, ImageFont
import pytest

from mymio_heart import studio_clip_eyes as eyes, studio_clip_eyes_worker as worker
from mymio_heart.studio_clip_render import ClipRender


META = dict(width=640, height=360, duration=6)
SUBJECT = dict(x=125/640, y=40/360, w=34/640, h=36/360)


def frame(i, face=None, chat_side='right'):
    img = Image.new('RGB', (640, 360), '#1d214e')
    draw = ImageDraw.Draw(img)
    x = 125+i*10
    draw.rectangle((x, 40, x+33, 75), fill='#fc0036', outline='#ffffff')
    draw.polygon(((x, 42), (x+32, 57), (x+8, 72)), fill='#fddd00')
    if chat_side:
        x = 466 if chat_side == 'right' else 5
        draw.rectangle((x, 27, x+168, 330), fill='#0e0e10')
        font = ImageFont.load_default(size=11)
        for j in range(13):
            text = ['alex [VIP]: wowow!', 'cris: Hi chat!', 'themod: welcome friends'][j % 3]
            draw.text((x+6, 33+16*j), text, fill='white', font=font)
    if face is not None:
        img.paste(face, (10, 192))
        if i >= 12:
            img.paste(face, (265, 192))
    return img


def movie(folder, face=None):
    ffmpeg = eyes.ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('Needs local FFmpeg')
    frames = b''.join(frame(i, face).tobytes() for i in range(24))
    subprocess.run([ffmpeg, '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '640x360',
                    '-r', '4', '-i', 'pipe:0', '-vcodec', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1',
                    '-f', 'mp4', folder/'source.media'], input=frames, check=True, timeout=20)


def check_render(result, start, end):
    return ClipRender.model_validate(dict(start=start, end=end, scenes=result['scenes'],
                                         panels=[dict(source='object', x=0, y=0, w=1, h=1)]))


def test_seed_tracks_first_frame_in_absolute_time_and_stops_on_cut():
    frames = [np.asarray(frame(i, chat_side=None))[:, :, ::-1] for i in range(8)]
    frames.extend([np.full_like(frames[0], 255)]*8)
    data = worker._analyze(dict(start=7.25, end=11.25, target=SUBJECT, fps=4), frames, None, lambda _: None)
    first, last = check_render(data, 7.25, 11.25).scenes
    assert first.start == first.track[0].time == 7.25
    assert first.end == last.start == 9.25
    assert first.track[0].x == pytest.approx(SUBJECT['x'])
    assert first.track[-1].x == pytest.approx((125+70)/640, abs=.005)
    assert not last.regions and not last.track
    assert '9.25' in data['warnings'][0]


def test_chat_switches_sides_and_empty_scenes_do_not_invent_cameras():
    frames = [np.asarray(frame(1, chat_side=side))[:, :, ::-1]
              for side in ('right', 'left', None) for _ in range(8)]
    data = worker._analyze(dict(start=0, end=6, target=None, fps=4), frames, None, lambda _: None)
    a, b, c = check_render(data, 0, 6).scenes
    assert a.end == b.start == 2 and b.end == c.start == 4
    assert a.regions['chat'].x > .65 and b.regions['chat'].x < .1
    assert not c.regions


def test_one_frame_flash_keeps_target_and_layout():
    frames = [np.asarray(frame(i, chat_side=None))[:, :, ::-1] for i in range(16)]
    frames[7] = np.full_like(frames[0], 255)
    data = worker._analyze(dict(start=3, end=7, target=SUBJECT, fps=4), frames, None, lambda _: None)
    shot, = check_render(data, 3, 7).scenes
    assert shot.track[-1].x == pytest.approx((125+150)/640, abs=.005)
    assert not data['warnings']


def test_full_decode_without_face_models_detects_motion_and_reuses_cached_boxes(tmp_path, monkeypatch):
    movie(tmp_path)
    monkeypatch.setattr(eyes, 'proposal_available', lambda _: False)
    calls = []
    args = (None, tmp_path, META, 1, 5, Event(), lambda p, _: calls.append(p))
    result = eyes.detect(*args)
    scene, = check_render(result, 1, 5).scenes
    assert scene.regions['chat'].x > .65
    assert scene.track[-1].x > scene.track[0].x+.13
    assert 'camera' not in scene.regions and result['warnings']
    assert calls[-1] == 100
    assert not list(tmp_path.glob('*.rgb'))
    calls.clear()
    assert eyes.detect(*args) == result
    assert calls == [100]

    # A newly installed detector invalidates the no-camera cache, as does a
    # change to the source file or a separately drawn tracking target.
    class Scan(Exception):
        pass

    def repeat(*args, **kwargs):
        raise Scan

    monkeypatch.setattr(eyes, 'run_process', repeat)
    with pytest.raises(Scan):
        eyes.detect(*args, target=SUBJECT)
    monkeypatch.setattr(eyes, 'proposal_available', lambda _: True)
    monkeypatch.setattr(eyes, 'runtime_python', lambda _: sys.executable)
    with pytest.raises(Scan):
        eyes.detect(*args)
    monkeypatch.setattr(eyes, 'proposal_available', lambda _: False)
    (tmp_path/'source.media').write_bytes(b'new')
    with pytest.raises(Scan):
        eyes.detect(*args)


def test_camera_and_second_guest_on_decoded_video(tmp_path):
    store = SimpleNamespace(root=Path(__file__).resolve().parents[2]/'data')
    portrait = Path(sys.prefix)/('Lib' if sys.platform == 'win32' else f'lib/python{sys.version_info.major}.{sys.version_info.minor}')
    portrait /= 'site-packages/matplotlib/mpl-data/sample_data/grace_hopper.jpg'
    if not portrait.is_file() or not eyes.proposal_available(store):
        pytest.skip('Optional portrait and local speech tools required')
    with Image.open(portrait) as image:
        movie(tmp_path, image.resize((120, 141)))
    data = eyes.detect(store, tmp_path, META, 0, 6, Event(), lambda *_: None, target=SUBJECT)
    assert not data['warnings']
    a, b = check_render(data, 0, 6).scenes
    assert set(a.regions) == {'camera', 'object', 'chat'}
    assert a.regions['camera'].x < .1 and a.end == b.start == 3
    assert .35 < b.regions['camera2'].x < .55
    assert b.track[-1].x > a.track[0].x+.33


@pytest.mark.parametrize('target', [
    {**SUBJECT, 'x': .999}, {**SUBJECT, 'w': 0}, {**SUBJECT, 'y': math.nan}, {**SUBJECT, 'extra': 0}])
def test_invalid_box_does_not_open_decoder(target, tmp_path):
    with pytest.raises(ValueError, match='box'):
        eyes.detect(None, tmp_path, META, 0, 6, Event(), None, target=target)


def test_cancelled_before_decode(tmp_path):
    event = Event()
    event.set()
    with pytest.raises(eyes.ImportCancelled):
        eyes.detect(None, tmp_path, META, 0, 6, event, None)
