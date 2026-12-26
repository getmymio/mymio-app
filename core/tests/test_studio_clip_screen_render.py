"""Check screen transitions and the edited clip together at the MP4 boundary."""
import array
import subprocess
import threading

import pytest

from mymio_heart import studio_clip_chat
from mymio_heart.studio_clip_render import render_clip
from mymio_heart.studio_video_media import inspect_source
from test_studio_clip_render import ffmpeg, plan, stream
from test_studio_clip_sync import decoded_events, recording


def export(source, output, spec):
    return render_clip(source, inspect_source(source), output, spec, 1, threading.Event(), lambda *_: None)


def centers(tool, output):
    data = subprocess.check_output([tool, "-v", "error", "-i", output, "-an",
                                    "-vf", "crop=16:16,scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
    return list(zip(data[::3], data[1::3], data[2::3]))


def test_screens_add_real_frames_and_silence_around_only_selected_track(tmp_path, ffmpeg):
    source, output = tmp_path / "stream.mp4", tmp_path / "clip.mp4"
    stream(ffmpeg, source, audio=True)
    spec = plan(format="square", audio_track=1,
                intro=dict(background="#FF0000", transition="cut", duration=0.7),
                outro=dict(background="#0000FF", transition="cut", duration=1.1))
    assert export(source, output, spec) == pytest.approx(3.8)
    frames = centers(ffmpeg, output)
    assert len(frames) == 114
    assert all(r > 200 and g < 20 and b < 20 for r, g, b in frames[:21])
    assert all(g > 200 and r < 20 and b < 20 for r, g, b in frames[21:81])
    assert all(b > 200 and r < 20 and g < 20 for r, g, b in frames[81:])
    pcm = array.array("h", subprocess.check_output([
        ffmpeg, "-v", "error", "-i", output, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "-",
    ]))
    assert len(pcm) / 48000 == pytest.approx(3.8, abs=.03)
    assert max(map(abs, pcm[:32000])) < 20
    assert max(map(abs, pcm[131000:])) < 20
    # Only the second source track has the 660 Hz tone.
    body = pcm[34000:82000]
    assert sum(a <= 0 < b for a, b in zip(body, body[1:])) == pytest.approx(660, abs=3)


def test_outro_fade_stays_inside_card_and_disabled_intro_never_loads(tmp_path, ffmpeg):
    source, output = tmp_path / "stream.mp4", tmp_path / "clip.mp4"
    stream(ffmpeg, source)
    spec = plan(intro=dict(enabled=False, image="a"*64),
                outro=dict(background="#FFFFFF", transition="fade", duration=.6))
    assert export(source, output, spec) == pytest.approx(2.6)
    assert not inspect_source(output)["has_audio"]
    frames = centers(ffmpeg, output)
    assert len(frames) == 78
    assert frames[0][1] > 200 and frames[59][1] > 200
    assert max(frames[60]) < 20 and max(frames[-1]) < 60
    assert 55 < min(frames[63]) < 190 and min(frames[69]) > 230


def test_intro_preserves_packet_gap_and_flash_sync_after_seek(tmp_path, ffmpeg):
    source, output = tmp_path / "stream.mp4", tmp_path / "clip.mp4"
    recording(ffmpeg, source, "aselect='not(between(mod(t,2),0.30,0.36))'", rate=44100)
    spec = plan(start=.212, end=3.712, scenes=[dict(start=.212, end=3.712)],
                intro=dict(background="#000000", duration=1.2))
    export(source, output, spec)
    flashes, tones = decoded_events(ffmpeg, output)
    assert tones == pytest.approx([1.988, 3.988], abs=.01)
    assert flashes == pytest.approx(tones, abs=1/30)


def test_chat_and_subtitles_stay_in_the_clip_between_cards(tmp_path, ffmpeg):
    source, output = tmp_path / "source.media", tmp_path / "clip.mp4"
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=black:s=160x90:r=30:d=3",
                    "-c:v", "libx264", "-threads:v", "1", "-f", "mp4", source], check=True)
    replay = studio_clip_chat._save(tmp_path, {"entries":[
        {"time": .5, "author": "Ola", "text": "Hej!", "platform": "kick"}]})
    card = dict(background="#000000", duration=.5)
    spec = plan(format="square", intro=card, outro=card,
                chat={"version": replay["version"], "position": "bottom-left"},
                subtitles={"enabled": True, "position": "top-left", "transition": "cut", "lines":[
                    {"words": [{"text": "Cześć!", "start": .5, "end": 1.0}]}]})
    export(source, output, spec)
    data = subprocess.check_output([ffmpeg, "-v", "error", "-i", output, "-an", "-vf", "scale=180:180",
                                    "-pix_fmt", "gray", "-f", "rawvideo", "-"])
    def visible(n):
        begin = 180*180*n
        middle = begin + 180*90
        return max(data[begin:middle]) > 90, max(data[middle:middle+180*90]) > 90
    assert visible(8) == (False, False)
    assert visible(21) == (True, True)
    assert visible(40) == (False, True)
    assert visible(82) == (False, False)
