"""Clip Farm looks and motion use source time and respect the layer stack."""
import subprocess
from threading import Event

import pytest
from pydantic import ValidationError

from mymio_heart.studio_clip_render import ClipRender, render_clip, _commands
from mymio_heart.voice_import_source import ffmpeg_tool


def make(effects=None):
    return ClipRender.model_validate(dict(
        start=1, end=3, panels=[dict(source='screen', x=0, y=0, w=1, h=1)],
        scenes=[dict(start=1, end=3, regions={})], format="square", effects=effects))


def commands(spec):
    return list(_commands(spec, spec.panels[0], 720, 720, "crop@panel0"))


def test_effects_default_and_unaffected_sources_are_static():
    assert 'effects' not in make().model_dump(exclude_none=True)
    assert commands(make()) == commands(make(dict(motion="push", target="camera")))
    assert commands(make()) == commands(make(dict(motion="punch", amount=0)))
    assert len(commands(make(dict(motion="push")))) == 60


@pytest.mark.parametrize("effect", [
    {"motion":"x;evil"}, {"look":"drawtext"}, {"brightness":1.1}, {"amount":-.01},
    {"transition_seconds":2}, {"cue":-2}, {"contrast":float('nan')}, {"target":"chat"},
])
def test_reject_unknown_or_invalid_effects(effect):
    with pytest.raises(ValidationError):
        make(effect)


def test_punch_has_defined_start_peak_and_recovery():
    from mymio_heart.studio_clip_effects import camera_move
    spec=make(dict(motion="punch", amount=1, cue=2, span=1))
    start=camera_move(spec,1,1,.5,.5)
    peak=camera_move(spec,2,1,.5,.5)
    assert start == camera_move(spec,2.7,1,.5,.5) == (1,.5,.5)
    assert peak == (1.5,.5,.5)
    assert 1 < camera_move(spec,1.75,1,.5,.5)[0] < peak[0]


@pytest.mark.parametrize('look,motion', [('mono','punch'), ('cinema','shake'), ('amber','left')])
def test_effects_on_real_video_keep_frame_count_and_sound(tmp_path,look,motion):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("Needs FFmpeg")
    src,out=tmp_path/'stream.mp4',tmp_path/'clip.mp4'
    subprocess.run([ffmpeg,'-v','error','-f','lavfi','-i','color=red:s=240x240:r=30:d=4',
                    '-f','lavfi','-i','sine=d=4','-vf','drawbox=x=0:y=0:w=48:h=240:c=white:t=fill',
                    '-c:v','libx264','-c:a','aac',src],check=True)
    spec=make(dict(look=look,motion=motion,amount=1,cue=2,span=1,vignette=.3))
    render_clip(src,dict(duration=4,has_audio=True),out,spec,2,Event(),lambda *_:None)
    def raw(*args):
        return subprocess.check_output([ffmpeg,'-v','error','-i',out,*args,'-'])
    samples=raw('-vn','-ac','1','-ar','16000','-f','s16le')
    assert abs(len(samples)/32000 - 2)<.05
    frames=raw('-an','-vf','scale=36:36','-pix_fmt','rgb24','-f','rawvideo')
    assert len(frames)==60*36*36*3
    if look=='mono':
        def pixel(n,x):
            i=((n*36+18)*36+x)*3
            return frames[i:i+3]
        assert max(pixel(30,18))-min(pixel(30,18))<6
        assert pixel(0,5)[0]-pixel(30,5)[0]>100
        assert abs(pixel(0,5)[0]-pixel(59,5)[0])<5
