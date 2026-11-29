import asyncio
import json
import math

import pytest
from fastapi.testclient import TestClient

from mymio_heart import alignment
from mymio_heart.app import create_app
from mymio_heart.storage import Store


def test_audio_spans_preserve_source_words_and_accents():
    chunks = [{"text": " Hello", "timestamp": (0.2, 0.7)}, {"text": " Mimio!", "timestamp": (0.7, 1.3)}]
    assert alignment.match_words("Hello Mymio!", chunks, 1.4) == [
        {"word": "Hello", "start": 0.2, "end": 0.7}, {"word": "Mymio!", "start": 0.7, "end": 1.3}]
    assert alignment.normalize_word("ŻÓŁĆ!") == "żółć"


@pytest.mark.parametrize("chunks", [
    [{"text": "Hello", "timestamp": (0, 1)}],  # Missing a word, never interpolate.
    [{"text": "Goodbye", "timestamp": (0, 1)}, {"text": "world", "timestamp": (1, 2)}],
    [{"text": "Hello", "timestamp": (0, 1.5)}, {"text": "world", "timestamp": (1, 2)}],
    [{"text": "Hello", "timestamp": (0, math.nan)}, {"text": "world", "timestamp": (1, 2)}],
    [{"text": "Hello", "timestamp": (0, 1)}, {"text": "world", "timestamp": (1, None)}],
    [{"text": "Hello", "timestamp": (0, 1)}, {"text": "world", "timestamp": (2.01, 2.05)}],
])
def test_uncertain_or_invalid_spans_disable_measured_reveal(chunks):
    assert alignment.match_words("Hello world", chunks, 2) == []


def test_disabling_timing_never_loads_recognizer(tmp_path, monkeypatch):
    store = Store(tmp_path)
    store.data["alignment_enabled"] = False
    monkeypatch.setattr(alignment, "create_recognizer", lambda *_: pytest.fail("Disabled timing loaded a model"))
    assert alignment.align_words(store, tmp_path / "missing.wav", "Hello", 1) == {"words": [], "word_timing": "approximate"}


@pytest.mark.parametrize("checkpoint,expected", [
    ({"language_codes": ["pl"], "languages": ["Polish"]}, "pl"),
    ({"language_codes": ["sv"]}, "sv"),
    ({"language_codes": ["fr", "fr"], "languages": ["French"]}, "fr"),
    ({"language_codes": ["en", "zh"], "languages": ["English", "Chinese"]}, None),
    ({"language_codes": ["pl"], "languages": ["English", "Polish"]}, None),
    ({"language_codes": ["pl"], "languages": ["German"]}, None),
    ({"language_codes": ["unknown", "pl"]}, None),
    ({"language_codes": ["unknown"]}, None),
    ({"language_codes": ["yue"]}, None),  # Unsupported by Whisper tiny's 99-language tokenizer.
    ({"language_codes": "pl"}, None),
    ({"language_codes": [True]}, None),
    ({"languages": ["English"]}, None),  # Old labels can omit other supported languages.
    ({"languages": ["Polish"], "revision": "a" * 40}, "pl"),
    ({"languages": ["Custom"], "revision": "a" * 40}, None),
    ({}, None),
    (None, None),
])
def test_checkpoint_language_uses_only_unambiguous_declared_metadata(checkpoint, expected):
    assert alignment.checkpoint_language(checkpoint) == expected


@pytest.mark.parametrize('saved,labels,checkpoint,expected,source', [
    ('pl', ['en'], {'language_codes': ['sv']}, 'pl', 'profile'),
    (None, ['pl', 'pl', None], {'language_codes': ['en', 'pl']}, 'pl', 'sample'),
    (None, ['pl', 'sv'], {'language_codes': ['en', 'pl']}, None, None),
    (None, [None], {'language_codes': ['sv']}, 'sv', 'checkpoint'),
    (None, ['unknown'], {'language_codes': ['en', 'pl']}, None, None),
])
def test_voice_language_uses_declared_profile_samples_or_trained_model(tmp_path, saved, labels, checkpoint, expected, source):
    store = Store(tmp_path)
    references = [{'id': str(index), 'language_id': label} for index, label in enumerate(labels)]
    profile = {'reference_id': '0', 'checkpoint_id': 'model',
               'samples': [{'reference_id': reference['id']} for reference in references],
               'generation': {'language_id': saved}}
    store.data['references'] = references
    store.data['checkpoints'] = [{'id': 'model', **checkpoint}]
    before = json.dumps(store.data, sort_keys=True)
    assert alignment.voice_language_context(store, profile) == {'language': expected, 'source': source}
    assert json.dumps(store.data, sort_keys=True) == before


@pytest.mark.parametrize("language,expected", [("pl", {"task": "transcribe", "language": "pl"}),
    (None, {"task": "transcribe"}), ("unknown", {"task": "transcribe"})])
def test_recognition_receives_valid_language_without_rewriting_source_words(tmp_path, monkeypatch, language, expected):
    import numpy
    import soundfile
    store = Store(tmp_path)
    calls = []

    def recognize(samples, **options):
        calls.append(options)
        return {"chunks": [{"text": " Witaj", "timestamp": (0, .4)}, {"text": " ponownie", "timestamp": (.4, .9)}]}

    monkeypatch.setattr(alignment, "installed", lambda *_: True)
    monkeypatch.setattr(alignment, "_pipeline", recognize)
    monkeypatch.setattr(alignment, "_loaded_path", str(alignment.model_folder(store)))
    monkeypatch.setattr(soundfile, "read", lambda *args, **kwargs: (numpy.zeros(16000, dtype="float32"), 16000))
    result = alignment.align_words(store, tmp_path / "fixture.wav", "Witaj ponownie!", 1, language)
    assert calls[0]["generate_kwargs"] == expected
    assert result["word_timing"] == "audio"
    assert [word["word"] for word in result["words"]] == ["Witaj", "ponownie!"]


def test_timing_settings_persist_and_background_download_reports_real_failure(tmp_path, monkeypatch):
    monkeypatch.setattr(alignment, "download_alignment", lambda *_: (_ for _ in ()).throw(RuntimeError("private upstream detail")))
    application = create_app(tmp_path)
    with TestClient(application) as client:
        assert client.get("/api/alignment").json()["installed"] is False
        assert client.put("/api/alignment", json={"enabled": False}).json()["enabled"] is False
        response = client.post("/api/alignment/download")
        assert response.status_code == 202
        identifier = response.json()["id"]
        import time
        for _ in range(100):
            job = client.get(f"/api/jobs/{identifier}").json()
            if job["status"] == "failed":
                break
            time.sleep(0.01)
        assert job["status"] == "failed"
        assert "private upstream detail" not in json.dumps(job)
    assert Store(tmp_path).data["alignment_enabled"] is False


def test_media_caption_choice_is_installed_only_and_persists_through_older_clients(tmp_path, monkeypatch):
    ready = False
    monkeypatch.setattr(alignment.media_word_timing, "available", lambda store: ready)
    with TestClient(create_app(tmp_path)) as client:
        assert client.get("/api/alignment").json()["backend"] == "whisper-tiny"
        assert client.put("/api/alignment", json={"backend": "media-base"}).status_code == 422
        ready = True
        active = client.put("/api/alignment", json={"backend": "media-base"}).json()
        assert active["installed"] and active["media_installed"] and active["backend"] == "media-base"
        assert client.put("/api/alignment", json={"enabled": False}).json()["backend"] == "media-base"
        assert client.app.state.store.data["jobs"] == []
    assert Store(tmp_path).data["alignment_backend"] == "media-base"


def test_media_caption_worker_reused_exact_matches_only_and_closes_on_release(tmp_path, monkeypatch):
    store = Store(tmp_path)
    store.data["alignment_backend"] = "media-base"
    monkeypatch.setattr(alignment.media_word_timing, "available", lambda store: True)
    monkeypatch.setattr(alignment, "_pipeline", None)
    monkeypatch.setattr(alignment, "_loaded_path", None)
    starts, closed = [], []
    class Worker:
        def __init__(self, source, threads):
            starts.append((source.root, threads))
        def chunks(self, path, language, duration):
            assert language == "pl"
            return [{"text": "Witaj", "timestamp": (0.1, .5)}]
        def close(self):
            closed.append(True)
    monkeypatch.setattr(alignment.media_word_timing, "MediaWordTiming", Worker)
    def align(text):
        return alignment.align_words(store, tmp_path / "voice.wav", text, 1, "pl")
    assert align("Witaj!")["word_timing"] == "audio"
    assert align("Witaj ponownie!")["word_timing"] == "approximate"
    from mymio_heart.audio_hardware import threads_for
    assert starts == [(store.root, threads_for(store))] and alignment.recognizer_status(store)["loaded"]
    monkeypatch.setattr(alignment, 'threads_for', lambda source: 4)
    assert align("Witaj!")["word_timing"] == "audio"
    assert starts[-1] == (store.root, 4) and closed == [True]
    assert alignment.release_recognizer(store) and closed == [True, True]
    assert not alignment.recognizer_status(store)["loaded"]


@pytest.fixture
def tiny_hardware(tmp_path, monkeypatch):
    import numpy
    import soundfile
    store = Store(tmp_path)
    for name in ('_pipeline', '_loaded_path', '_loaded_device', '_target_device'):
        monkeypatch.setattr(alignment, name, None)
    monkeypatch.setattr(alignment, 'installed', lambda *_: True)
    monkeypatch.setattr(soundfile, 'read', lambda *args, **kwargs: (numpy.zeros(16000, dtype='float32'), 16000))
    yield store, lambda: alignment.align_words(store, tmp_path / 'voice.wav', 'Witaj!', 1, 'pl')
    alignment.release_recognizer(store)


@pytest.mark.parametrize('device', ['cuda', 'rocm', 'xpu'])
def test_tiny_caption_accelerator_is_opt_in_and_reuses_the_current_device(tiny_hardware, monkeypatch, device):
    from mymio_heart import engine
    store, align = tiny_hardware
    probes, loads = [], []

    def available(preference):
        probes.append(preference)
        return {f'{device}_available': True}

    def create(folder, target='cpu'):
        loads.append(target)
        return lambda *args, **kw: {'chunks': [{'text': ' Witaj', 'timestamp': (.1, .5)}]}

    monkeypatch.setattr(engine, 'runtime_capabilities', available)
    monkeypatch.setattr(alignment, 'create_recognizer', create)
    first = align()
    assert first['word_timing'] == 'audio' and not probes and loads == ['cpu']
    store.data['model_memory_settings'] = {'caption_device': 'auto'}
    assert align() == align() == first
    assert loads == ['cpu', device]
    assert alignment.recognizer_status(store)['device'] == device


@pytest.mark.parametrize('failure', ['load', 'run'])
def test_tiny_caption_retries_once_on_cpu_after_failed_gpu_and_reports_it(tiny_hardware, monkeypatch, failure):
    import torch
    from mymio_heart import engine
    from mymio_heart.audio_hardware import status
    store, align = tiny_hardware
    store.data['model_memory_settings'] = {'caption_device': 'auto'}
    loads = []
    monkeypatch.setattr(engine, 'runtime_capabilities', lambda _: {'cuda_available': True})
    monkeypatch.setattr(torch.cuda, 'is_initialized', lambda: True)
    monkeypatch.setattr(torch.cuda, 'empty_cache', lambda: loads.append('release-cuda'))

    def create(folder, target='cpu'):
        loads.append(target)
        if target == 'cuda' and failure == 'load':
            raise RuntimeError('private driver detail')

        def recognize(*args, **kwargs):
            if target == 'cuda':
                raise RuntimeError('private driver detail')
            return {'chunks': [{'text': ' Witaj', 'timestamp': (.1, .5)}]}

        return recognize

    monkeypatch.setattr(alignment, 'create_recognizer', create)
    result = align()
    assert result['word_timing'] == 'audio' and 'This caption used CPU.' in result['word_timing_warning']
    assert result == align() and loads == ['cuda', 'release-cuda', 'cpu']
    device_status = status(store)
    assert device_status['caption_effective_device'] == 'cpu'
    assert 'switched to CPU' in device_status['caption_message'] and 'private' not in json.dumps(device_status)


@pytest.mark.parametrize('device', ['cuda', 'rocm', 'xpu'])
def test_releasing_gpu_captions_clears_only_their_allocator(tiny_hardware, monkeypatch, device):
    import torch
    from mymio_heart import engine
    store, align = tiny_hardware
    store.data['model_memory_settings'] = {'caption_device': 'auto'}
    released = []
    monkeypatch.setattr(engine, 'runtime_capabilities', lambda _: {f'{device}_available': True})
    monkeypatch.setattr(alignment, 'create_recognizer', lambda *args: lambda *args, **kwargs: {
        'chunks': [{'text': ' Witaj', 'timestamp': (.1, .5)}],
    })
    for name in ('cuda', 'xpu'):
        runtime = getattr(torch, name)
        monkeypatch.setattr(runtime, 'is_initialized', lambda: True)
        monkeypatch.setattr(runtime, 'empty_cache', lambda name=name: released.append(name))
    assert align()['word_timing'] == 'audio'
    assert alignment.release_recognizer(store)
    assert not alignment.recognizer_status(store)['loaded']
    assert released == ['xpu' if device == 'xpu' else 'cuda']


def test_tiny_auto_uses_cpu_when_installed_runtime_has_no_gpu(tiny_hardware, monkeypatch):
    from mymio_heart import engine
    store, align = tiny_hardware
    store.data['model_memory_settings'] = {'caption_device': 'auto'}
    monkeypatch.setattr(engine, 'runtime_capabilities', lambda _: {'mps_available': True})
    monkeypatch.setattr(alignment, 'create_recognizer',
                        lambda folder: lambda *args, **kw: {'chunks': [{'text': ' Witaj', 'timestamp': (.1, .5)}]})
    assert align()['word_timing'] == 'audio'
    assert alignment.recognizer_status(store)['device'] == 'cpu'
