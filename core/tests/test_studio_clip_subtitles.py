"""The MP4 and the downloadable SRT must follow the same approved subtitle edit."""
import subprocess
import threading

import pytest
from PIL import Image
from pydantic import ValidationError

from mymio_heart import studio_clip_farm as farm
from mymio_heart import studio_clip_render as render
from mymio_heart.voice_import_source import MediaToolError, ffmpeg_tool
from test_studio_clip_render import plan

OLD = [{"start": .3, "end": 2.1, "text": "Old caption"}]
WORDS = [
    {"text": "before", "start": .1, "end": .5},
    {"text": "Cześć", "start": .5, "end": 1.1, "effect": "pop"},
    {"text": "sekret", "start": 1.1, "end": 1.4, "effect": "hide"},
    {"text": "Łódź", "start": 1.5, "end": 2.4, "color": "#00BBFF"},
    {"text": "!", "start": 2.4, "end": 2.8},
    {"text": "after", "start": 2.8, "end": 3.5},
]


@pytest.mark.parametrize("enabled", [False, True])
def test_edited_srt_uses_trimmed_polish_words_even_without_burn_in(enabled):
    cut = plan(subtitles={"enabled": enabled, "lines": [{"words": WORDS}]})
    assert farm.subtitles(cut, OLD) == "1\n00:00:00,000 --> 00:00:02,000\nCześć Łódź!\n"
    assert farm.subtitles(plan(), OLD).endswith("Old caption\n")


@pytest.mark.parametrize("lines", [[], [{"words": [WORDS[2]]}], [{"words": [WORDS[0]]}]])
def test_removed_words_do_not_leak_from_old_transcript(lines):
    assert not farm.subtitles(plan(subtitles={"enabled": True, "lines": lines}), OLD)


def test_ffmpeg_without_libass_explains_how_to_keep_the_edited_srt(tmp_path, monkeypatch):
    def no_ass(*args, **kwargs):
        raise MediaToolError("media_tool_failed", "Encoding failed", "No such filter: 'ass'")

    monkeypatch.setattr(render, "run_process", no_ass)
    monkeypatch.setattr(render, "ffmpeg_tool", lambda name: name)
    cut = plan(subtitles={"enabled":True, "lines":[{"words":WORDS}]})
    with pytest.raises(ValueError, match="SRT") as raised:
        render.render_clip(tmp_path / "source.media", {"duration":4,"has_audio":False}, tmp_path / "clip.mp4",
                           cut, 1, threading.Event(), lambda *_:None)
    assert raised.value.public_clip_error
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("change", [
    {"size": 1000}, {"color": "red"}, {"accent": "#000000{\\fs100}"}, {"enabled": "false"},
    {"duration": -1}, {"position": "outside"}, {"font": "Arial\nDialogue:"}, {"effect": "unknown"},
    {"transition": "random"}, {"lines": [{"words": []}]}, {"lines": [{"words": WORDS}] * 2},
    {"lines": [{"words": [{**WORDS[1], "start": 1.1}]}]},
    {"lines": [{"words": [{**WORDS[1], "start": float('nan')}]}]},
    {"lines": [{"words": [{**WORDS[1], "text": "A\nDialogue: 0,"}]}]},
    {"lines": [{"words": [{**WORDS[1], "text": " "}]}]},
    {"lines": [{"words": [WORDS[1], {**WORDS[2], "start": .95}]}]},
])
def test_unsafe_or_overlapping_edits_rejected_before_render(change):
    with pytest.raises(ValidationError):
        plan(subtitles={"enabled": True, "lines": [{"words": WORDS}], **change})


def test_imported_timeline_keeps_real_leading_spaces_and_collapsed_timestamps():
    words = [{"text":"Dzieje", "start":1., "end":2.}, {"text":" się!", "start":2., "end":2.}]
    line = {"text":"Dzieje się!", "start":1., "end":2., "words":words}
    result = farm.Discover(categories=["joke"], captions=[line])
    assert result.captions[0].model_dump()["words"] == words
    for edits in [{"text":"Stary tekst"}, {"end":1.5}, {"words":list(reversed(words))}]:
        with pytest.raises(ValidationError):
            farm.Discover(categories=["joke"], captions=[{**line, **edits}])


@pytest.fixture
def movie(tmp_path):
    tool = ffmpeg_tool("ffmpeg", required=False)
    if not tool:
        pytest.skip("FFmpeg unavailable")
    source = tmp_path / "source.media"
    subprocess.run([tool, "-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=4",
                    "-f", "lavfi", "-i", "sine=d=4", "-c:v", "libx264", "-threads:v", "1",
                    "-c:a", "aac", "-f", "mp4", source], check=True)

    def render_video(options, **extras):
        spec = plan(subtitles=options, format="square", **extras)
        output = tmp_path / "video.mp4"
        render.render_clip(source, {"duration":4., "has_audio":True}, output, spec, 1, threading.Event(), lambda *_: None)
        def frame(time):
            pixels = subprocess.check_output([tool, "-v", "error", "-ss", str(time), "-i", output, "-frames:v", "1",
                                              "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
            return Image.frombytes("RGB", (720, 720), pixels)
        return frame
    return render_video


def bright_box(image):
    return image.convert("L").point(lambda p: 255 if p > 90 else 0).getbbox()


def test_chat_and_edited_words_share_trimmed_clock_and_show_requested_colors(movie, tmp_path):
    from mymio_heart import studio_clip_chat
    replay = studio_clip_chat._save(tmp_path, {"entries":[
        {"time":.5, "author":"Ola", "text":"Nieźle!", "platform":"kick"}]})
    frame = movie({"enabled": True, "position":"top-left", "effect":"highlight", "transition":"cut",
                   "accent":"#00FF00", "lines":[{"words":[
                       {"start":.9, "end":1.4, "text":"RYBA"},
                       {"start":1.4, "end":2., "text":"LODY", "color":"#FF0055"},
                   ]}]}, chat={"version":replay["version"], "position":"bottom-left"})
    assert bright_box(frame(.2).crop((0,0,720,280))) is None
    initial = frame(.5)
    assert bright_box(initial.crop((0,420,720,720)))  # Replay still visible
    upper = initial.crop((0,0,720,280))
    x1, y1, x2, y2 = bright_box(upper)
    assert 25 < x1 < 75 and 55 < y1 < 130 and x2 < 400
    assert sum(n for n, (r, g, _) in upper.getcolors(720*280) if g > 190 and r < 60) > 100
    assert sum(n for n, (r, g, _) in upper.getcolors(720*280) if r > 190 and g < 60) > 100
    later = frame(1.2).crop((0,0,720,280))
    assert sum(n for n, (r, g, _) in later.getcolors(720*280) if g > 190 and r < 60) < 5
    assert bright_box(frame(1.75).crop((0,0,720,280))) is None


def test_hidden_edited_caption_produces_clean_picture(movie):
    assert not bright_box(movie({"enabled":False, "lines":[{"words":WORDS}]})(.7))


@pytest.mark.parametrize("effect", ["reveal", "solo"])
def test_reveal_reserves_the_final_width_while_solo_disappears_between_words(movie, effect):
    frame = movie({"enabled":True, "position":"middle-center", "transition":"cut", "font":"heavy",
                   "effect":effect, "background":"plate", "lines":[{"words":[
                       {"text":"AAA", "start":.5, "end":1.2}, {"text":"BOOM", "start":1.5, "end":2.}
                   ]}]})
    first = bright_box(frame(.2))
    gap = bright_box(frame(.85))
    end = bright_box(frame(1.3))
    if effect == "reveal":
        assert first[2] < 360 < end[2] and abs(first[0] - end[0]) < 3
        assert gap is not None
    else:
        assert 350 < (first[0]+first[2])/2 < 370 and 350 < (end[0]+end[2])/2 < 370
        assert gap is None


def test_extremely_wide_word_is_wrapped_without_clipping(movie):
    frame = movie({"enabled":True, "position":"middle-center", "size":68, "transition":"cut",
                   "background":"shadow", "font":"mono", "lines":[{"words":[
                       {"text":"W"*100, "start":.5, "end":2., "effect":"pop"},
                   ]}]})
    left, top, right, bottom = bright_box(frame(.75))
    assert 15 < left < 150 and 570 < right < 705 and bottom - top > 22


def test_plate_does_not_paint_over_the_neighboring_rows_descenders(movie):
    line = {"words":[{"text":"Dzisiaj, siedzę", "start":.5, "end":1.3},
                     {"text":"JEDZIEMY DALEJ!", "start":1.3, "end":2.3}]}
    settings = {"enabled":True, "position":"middle-center", "size":55, "font":"heavy",
                "effect":"plain", "transition":"cut", "lines":[line]}
    def descenders(background):
        pic = movie(dict(settings, background=background))(.5)
        hist = pic.crop((0,340,720,360)).convert("L").histogram()
        return sum(hist[180:])
    assert descenders("plate") >= .94 * descenders("outline")


def test_heavy_pop_with_descenders_fits_the_centered_plate(movie):
    frame = movie({"enabled":True, "position":"middle-center", "size":60, "font":"heavy",
                   "effect":"pop", "background":"plate", "transition":"cut", "lines":[
                       {"words":[{"text":"Kiedy", "start":.5, "end":2.}]}
                   ]})
    _, top, _, bottom = bright_box(frame(.5))
    assert 324 <= top < bottom <= 396


def test_user_text_cannot_override_position_or_add_a_new_subtitle_line(movie):
    frame = movie({"enabled":True, "position":"bottom-right", "transition":"cut",
                   "lines":[{"words":[{"text":r"{\an7\pos(1,1)\fs200}A\NB", "start":.5, "end":2.}]}]})
    x1, y1, x2, y2 = bright_box(frame(1.))
    assert x2 > 620 and y1 > 550 and y2 - y1 < 60
    assert x2 - x1 > 250  # the attempted markup remains visible literal text


@pytest.mark.parametrize("transition", ["cut", "fade", "slide", "rise", "zoom"])
def test_line_transition_with_word_effects_keeps_text_visible_and_inside_frame(movie, transition):
    frame = movie({"enabled":True, "duration":400, "position":"middle-center", "size":50,
                   "effect":"pop", "lines":[{"transition":transition, "words":[
                       {"text":"Oj", "start":.5, "end":.58},
                       {"text":"październik", "start":.58, "end":1.3},
                       {"text":"śnieżny", "start":1.3, "end":2.5, "effect":"underline"},
                   ]}]})
    early, held = frame(.2), frame(.65)
    x, y, right, bottom = bright_box(held)
    assert 20 < x < right < 700 and 250 < y < bottom < 470
    left, top, end, _ = bright_box(early)
    if transition == "cut":
        assert early.convert("L").getextrema()[1] > 225
    else:
        # A word switch at 80 ms must not restart the whole line's 400 ms fade.
        assert 98 < early.convert("L").getextrema()[1] < 175
        if transition == "slide":
            assert left < x - 7
        if transition == "rise":
            assert top > y + 7
        if transition == "zoom":
            assert end-left < (right-x)*.95
