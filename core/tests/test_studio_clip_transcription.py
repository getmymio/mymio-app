import sys
import threading
from types import SimpleNamespace

import pytest

from mymio_heart import studio_clip_farm as farm, studio_video as video, studio_video_asr as asr
from mymio_heart.voice_import_models import MODELS, catalog


@pytest.mark.parametrize("extra,expected", [
    ({"whisper-small"}, "whisper-small"),
    ({"whisper-small", "whisper-large-v3-turbo"}, "whisper-large-v3-turbo"),
    ({"whisper-large-v3", "whisper-large-v3-turbo"}, "whisper-large-v3"),
])
def test_studio_prefers_highest_verified_model_without_downloading(tmp_path, monkeypatch, extra, expected):
    installed = {"whisper-base", "whisper-tiny"} | extra
    monkeypatch.setattr(video, "runtime_installed", lambda _: True)
    monkeypatch.setattr(video, "model_ready", lambda _, name, verify_hash=False: verify_hash and name in installed)
    assert video.recognize_model(SimpleNamespace(root=tmp_path)) == expected


def test_large_model_install_includes_local_tokenizer_and_128_bin_feature_config(tmp_path):
    available = {m["id"] for m in catalog(tmp_path) if m["optional"] and not m["ready"]}
    for name in ("whisper-large-v3", "whisper-large-v3-turbo"):
        assert name in available
        files = {asset["name"] for asset in MODELS[name]["assets"]}
        assert {"model.bin", "tokenizer.json", "config.json", "preprocessor_config.json", "vocabulary.json"} <= files


def test_collapsed_alignment_keeps_short_polish_words_in_caption_and_export(monkeypatch):
    tokens = [(0, 0, " Ej"), (0, .4, " czuję"), (.42, .42, " się"), (.42, .8, " dobrze,"), (.9, .9, " nie?")]
    segment = SimpleNamespace(start=0, end=.9, text=" Ej czuję się dobrze, nie?", words=[
        SimpleNamespace(start=a, end=b, word=text, probability=.8) for a, b, text in tokens])

    class Model:
        def __init__(self, *args, **kwargs):
            pass

        def transcribe(self, *args, **kwargs):
            return [segment], SimpleNamespace(language="pl")

    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=Model))
    [cue] = asr.recognize("fixture", "sample.wav", "pl", 2, 87, 1)["cues"]
    line = video.Caption.model_validate(cue)
    assert line.text == "Ej czuję się dobrze, nie?"
    assert line.words and line.start == 87
    assert "Ej czuję się dobrze, nie?" in video.make_srt([video.Interval(start=87, end=88)], [line])


def test_farm_recovery_adds_only_confirmed_speech_and_keeps_absolute_time():
    np = pytest.importorskip("numpy")
    valid = SimpleNamespace(text=" Łap to!", start=.3, end=1.2, avg_logprob=-.3, no_speech_prob=.1,
                            words=[SimpleNamespace(word=" Łap to!", start=.3, end=1.2, probability=.91)])
    weak = SimpleNamespace(**{**vars(valid), "text": " Napisy", "no_speech_prob": .88})
    waveform = np.ones(12 * 16000, dtype=np.float32) * .02
    candidates = [{"start": 0, "end": 32000}, {"start": 64000, "end": 96000},
                  {"start": 128000, "end": 160000}]

    class Model:
        def transcribe(self, audio, **options):
            assert options["language"] == "pl" and options["vad_filter"] is False
            return [next(answers)], SimpleNamespace(language="pl")

    answers = iter([valid, weak])
    existing = [{"start": 104, "end": 106, "text": "Mamy to!"}]
    restored = asr.recover_speech(Model(), waveform, candidates, existing, 100, "pl")
    assert [c["text"] for c in restored] == ["Łap to!", "Mamy to!"]
    assert restored[0]["start"] == pytest.approx(100.3)
    assert restored[0]["words"][0]["end"] == pytest.approx(101.2)


def test_polish_scan_uses_quality_worker_and_refreshes_analysis_when_model_changes(tmp_path, monkeypatch):
    def transcribe(store, folder, model, start, end, language, stop, report, track, clip_farm=False):
        assert clip_farm and language == "pl" and track == 1
        return {"language": language, "cues": [{"start": 1, "end": 2, "text": next(words)}]}

    words = iter(["Czesc", "Cześć!"])
    monkeypatch.setattr(video, "analyze", transcribe)
    monkeypatch.setattr(video, "scan", lambda *args, **kwargs: dict(methods=[], notice="", moments=[]))
    cfg = farm.Discover(categories=["fun"], language="pl", audio_track=1)

    def scan(model):
        return farm.entire_recording(None, tmp_path, {"duration": 60}, cfg, model, threading.Event(), lambda *_: None)

    base = scan("whisper-base")
    assert base[0][0]["text"] == "Czesc"
    assert any("Polish" in note for note in base[3])
    large = scan("whisper-large-v3")
    assert large[0][0]["text"] == "Cześć!"
    assert any("Large v3" in method for method in large[4])
    assert scan("whisper-large-v3")[0] == large[0]


def test_failed_extra_listen_keeps_main_caption_and_allows_fresh_scan(tmp_path, monkeypatch):
    def speech(*args, **kwargs):
        raise RuntimeError("No memory left for second pass.")

    class Model:
        def __init__(self, *args, **options):
            pass

        def transcribe(self, audio, **options):
            assert options["language"] == "pl" and options["task"] == "transcribe"
            assert options["beam_size"] == 5 and options["vad_parameters"]["threshold"] < .5
            return [SimpleNamespace(start=1, end=2, words=[], text=" Cześć!")], SimpleNamespace(language="pl")

    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=Model))
    monkeypatch.setitem(sys.modules, "faster_whisper.audio", SimpleNamespace(decode_audio=lambda *a, **kw: []))
    monkeypatch.setitem(sys.modules, "faster_whisper.vad",
                        SimpleNamespace(VadOptions=dict, get_speech_timestamps=speech))
    result = asr.recognize("fixture", "sample.wav", "pl", 2, 0, 10, clip_farm=True)
    monkeypatch.setattr(video, "analyze", lambda *a, **kw: result)
    monkeypatch.setattr(video, "scan", lambda *a, **kw: dict(methods=[], notice="", moments=[]))
    cfg = farm.Discover(categories=["fun"], language="pl")
    cues, _, _, notes, _ = farm.entire_recording(None, tmp_path, {"duration": 10}, cfg,
                                                "whisper-large-v3", threading.Event(), lambda *_: None)
    assert cues[0]["text"] == "Cześć!"
    assert any("missed speech" in note for note in notes)
    assert not list((tmp_path/"clip-farm").glob("words-*.json"))
