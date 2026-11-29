import sys
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from mymio_heart.studio_video import Caption, Interval
from mymio_heart.studio_video_asr import recognize
from mymio_heart.studio_video_media import make_srt


def test_asr_preserves_source_word_times_and_srt_follows_retained_speech(monkeypatch):
    tokens = [" Cześć,", " dziś", " gramy", " razem!"]
    segment = SimpleNamespace(start=0, end=4, text="".join(tokens), words=[
        SimpleNamespace(start=i, end=i+1, word=text) for i, text in enumerate(tokens)])

    class Model:
        def __init__(self, *args, **kwargs):
            pass

        def transcribe(self, *args, **kwargs):
            assert kwargs["word_timestamps"]
            return [segment], SimpleNamespace(language="pl")

    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=Model))
    [cue] = recognize("fixture", "audio.wav", "pl", 1, 10, 4)["cues"]
    assert [(w["start"],w["end"]) for w in cue["words"]] == [(10,11),(11,12),(12,13),(13,14)]
    srt = make_srt([Interval(start=12.1,end=14), Interval(start=10,end=11)], [Caption(**cue)])
    assert "00:00:00,000 --> 00:00:01,900\ngramy razem!" in srt
    assert "00:00:01,900 --> 00:00:02,900\nCześć," in srt
    assert "dziś" not in srt
    split = make_srt([Interval(start=10,end=11.5), Interval(start=11.5,end=14)],[Caption(**cue)])
    assert split.count("dziś") == 1


def test_corrected_text_without_word_timings_is_kept_on_whole_line_only():
    cue = Caption(start=0,end=4,text="Pełna korekta!",whole_line_only=True)
    srt = make_srt([Interval(start=0,end=1), Interval(start=0,end=4)], [cue])
    assert srt.count("Pełna korekta!") == 1
    assert "00:00:01,000 --> 00:00:05,000" in srt
    with pytest.raises(ValidationError):
        Caption(start=0,end=4,text="Corrected",words=[{"start":0,"end":1,"text":" Before"}])
