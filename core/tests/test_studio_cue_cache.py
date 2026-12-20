"""Studio reuse proves actual completed audio reuse and invalidation boundaries."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
import hashlib
import threading
import wave

import pytest

from mymio_heart.storage import Store
from mymio_heart.studio_cue_cache import CacheBusy, StudioCueCache, cue_fingerprint
from omni_test_helpers import bundle
from test_fish_speech_routing import fish
from test_speech_memory import speech


def audio_result(store, identifier, value=1000):
    path = store.file('audio', identifier, 'wav')
    with wave.open(str(path), 'wb') as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(24000)
        stream.writeframes(int(value).to_bytes(2, 'little', signed=True) * 2400)
    return {'id': identifier, 'audio_url': f'/api/audio/{identifier}.wav', 'sample_rate': 24000,
            'duration': .1, 'words': [{'word': 'Hello', 'start': 0., 'end': .1}], 'word_timing': 'audio'}


def test_completed_cue_survives_cache_instance_restart_and_recovers_missing_public_link(tmp_path):
    store = Store(tmp_path)
    cache = StudioCueCache(store)
    result, hit = cache.render('a' * 64, lambda: audio_result(store, 'original'))
    assert not hit
    store.file('audio', result['id'], 'wav').unlink()
    restarted = StudioCueCache(store)
    cached, hit = restarted.render('a' * 64, lambda: pytest.fail('The completed cue must be reused.'))
    assert hit and cached == result
    assert store.file('audio', 'original', 'wav').is_file()


def test_duplicate_concurrent_cues_share_one_completed_render_across_cache_objects(tmp_path):
    store = Store(tmp_path)
    first, second = StudioCueCache(store), StudioCueCache(store)
    entered, release = threading.Event(), threading.Event()
    calls = []
    def render():
        calls.append(True)
        entered.set()
        assert release.wait(3)
        return audio_result(store, 'shared')
    with ThreadPoolExecutor(max_workers=2) as workers:
        one = workers.submit(first.render, 'a' * 64, render)
        assert entered.wait(3)
        two = workers.submit(second.render, 'a' * 64, render)
        release.set()
        outcomes = [one.result(), two.result()]
    assert len(calls) == 1 and sorted(hit for _result, hit in outcomes) == [False, True]


def test_failed_forced_take_does_not_replace_a_completed_cached_take(tmp_path):
    store, key = Store(tmp_path), 'a' * 64
    cache = StudioCueCache(store)
    original, _ = cache.render(key, lambda: audio_result(store, 'original'))
    def failed():
        raise RuntimeError('The render was cancelled.')
    with pytest.raises(RuntimeError):
        cache.render(key, failed, force=True)
    result, hit = cache.render(key, lambda: pytest.fail('Keep the earlier complete take.'))
    assert hit and result == original
    assert not list(cache.root.glob('*.part'))


@pytest.mark.parametrize('kind', ['silent', 'truncated'])
def test_incomplete_or_silent_generated_pcm_never_enters_cache(tmp_path, kind):
    store = Store(tmp_path)
    cache = StudioCueCache(store)
    result = audio_result(store, 'bad', 0 if kind == 'silent' else 1000)
    if kind == 'truncated':
        path = store.file('audio', result['id'], 'wav')
        path.write_bytes(path.read_bytes()[:-20])
    with pytest.raises(ValueError):
        cache.render('a' * 64, lambda: result)
    assert not list(cache.root.glob('*.json')) and not list(cache.root.glob('*.part'))


def test_changed_cached_audio_regenerates_instead_of_reusing_tampered_frames(tmp_path):
    store = Store(tmp_path)
    cache = StudioCueCache(store)
    cache.render('a' * 64, lambda: audio_result(store, 'first'))
    path = cache.root / ('a' * 64 + '.wav')
    with path.open('r+b') as target:
        target.seek(-2, 2)
        target.write(b'\x11\x12')
    result, hit = cache.render('a' * 64, lambda: audio_result(store, 'new'))
    assert not hit and result['id'] == 'new'


def test_quota_expiry_and_clear_keep_final_export_files(tmp_path):
    store, clock = Store(tmp_path), [100.]
    cache = StudioCueCache(store, max_entries=1, max_age=10, clock=lambda: clock[0])
    final = audio_result(store, 'final-export')
    original = store.file('audio', final['id'], 'wav').read_bytes()
    cache.render('a' * 64, lambda: audio_result(store, 'first'))
    clock[0] = 101.
    cache.render('b' * 64, lambda: audio_result(store, 'second'))
    assert cache.status()['entries'] == 1 and not (cache.root / ('a' * 64 + '.json')).exists()
    clock[0] = 112.
    result, hit = cache.render('b' * 64, lambda: audio_result(store, 'third'))
    assert not hit and result['id'] == 'third'
    assert cache.clear()['removed_entries'] == 1
    assert cache.status()['entries'] == 0
    assert store.file('audio', final['id'], 'wav').read_bytes() == original


def test_clear_during_owned_render_reports_busy_without_removing_completed_exports(tmp_path):
    store = Store(tmp_path)
    cache = StudioCueCache(store)
    entered, release = threading.Event(), threading.Event()
    def render():
        entered.set()
        assert release.wait(3)
        return audio_result(store, 'one')
    with ThreadPoolExecutor(max_workers=1) as workers:
        future = workers.submit(cache.render, 'a' * 64, render)
        assert entered.wait(3)
        try:
            with pytest.raises(CacheBusy):
                cache.clear()
            assert cache.status()['busy']
        finally:
            release.set()
        assert future.result()[1] is False


def test_fallback_audio_is_saved_only_under_its_effective_backend_key(tmp_path):
    store = Store(tmp_path)
    cache = StudioCueCache(store)
    cache.render('a' * 64, lambda: audio_result(store, 'cpu-fallback'), final_key=lambda: 'b' * 64)
    assert not (cache.root / ('a' * 64 + '.json')).exists()
    result, hit = cache.render('b' * 64, lambda: pytest.fail('The CPU-fallback cue is already complete.'))
    assert hit and result['id'] == 'cpu-fallback'


def test_cache_storage_failure_keeps_valid_rendered_audio_available(tmp_path, monkeypatch):
    store = Store(tmp_path)
    cache = StudioCueCache(store)
    def denied(*args):
        raise PermissionError('The cache directory is read-only.')
    monkeypatch.setattr(cache, '_write', denied)
    result, hit = cache.render('a' * 64, lambda: audio_result(store, 'uncached'))
    assert not hit and store.file('audio', result['id'], 'wav').is_file()
    assert not list(cache.root.glob('*.part'))


def prepared_engine(tmp_path):
    store = Store(tmp_path)
    checkpoint = bundle(tmp_path / 'model')
    refs = {}
    for identifier in ('reference', 'happy'):
        result = audio_result(store, identifier)
        refs[identifier] = {'id': identifier, 'path': str(store.file('audio', result['id'], 'wav')),
            'transcript': 'Cześć wszystkim.', 'language_id': 'pl'}
    state = {'backend': 'pytorch_cpu'}
    engine = SimpleNamespace(store=store, validate=lambda checkpoint_id, reference_id, **kwargs: (checkpoint, refs[reference_id]),
        _cue_cache_backend_identity=lambda checkpoint, generation: dict(state))
    return engine, refs, checkpoint, state


def test_fingerprint_ignores_layout_but_invalidates_generation_voice_model_and_backend(tmp_path):
    engine, refs, checkpoint, state = prepared_engine(tmp_path)
    cue = {'id': 'one', 'text': 'Cześć wszystkim.'}
    key = lambda block=cue, generation=None, speed=1: cue_fingerprint(engine, block, 'reference', 'model', speed, generation)
    initial = key()
    assert initial and key({**cue, 'id': 'reordered', 'start': 30, 'end': 31}) == initial
    assert key(generation={'seed': 17}) != initial
    assert key(generation={'num_step': 10, 'guidance_scale': 2.5}) != initial
    assert key(speed=1.1) != initial
    refs['reference']['transcript'] = 'Nowe słowa.'
    assert key() != initial
    refs['reference']['transcript'] = 'Cześć wszystkim.'
    path = Path(refs['reference']['path'])
    with path.open('r+b') as target:
        target.seek(-2, 2)
        target.write(b'\x01\x02')
    changed_audio = key()
    assert changed_audio != initial
    state['backend'] = 'vulkan'
    assert key() != changed_audio
    state['backend'] = 'pytorch_cpu'
    before_model = key()
    (Path(checkpoint['path']) / 'model.safetensors').write_bytes(b'changed-model')
    assert key() != before_model


def test_expressive_fingerprint_binds_every_actual_style_reference_and_pause(tmp_path):
    engine, refs, _checkpoint, _state = prepared_engine(tmp_path)
    cue = {'id': 'one', 'text': 'Cześć. Hej!', 'segments': [
        {'text': 'Cześć. ', 'reference_id': 'reference'}, {'text': 'Hej!', 'reference_id': 'happy', 'pause_after_ms': 100}]}
    initial = cue_fingerprint(engine, cue, 'reference', 'model', 1, {'seed': 9})
    edited = deepcopy(cue)
    edited['segments'][1]['pause_after_ms'] = 200
    assert cue_fingerprint(engine, edited, 'reference', 'model', 1, {'seed': 9}) != initial
    refs['happy']['transcript'] = 'Inny styl.'
    assert cue_fingerprint(engine, cue, 'reference', 'model', 1, {'seed': 9}) != initial


def test_cue_cache_performance_setting_tracks_only_takes_that_are_rendered(tmp_path):
    engine, refs, _checkpoint, _state = prepared_engine(tmp_path)
    cue = {'text': 'Hej!', 'segments': [{'text': 'Hej!', 'reference_id': 'happy'}]}
    backend_controls = []
    engine._cue_cache_backend_identity = lambda _, options: backend_controls.append(options) or {}
    def key():
        return cue_fingerprint(engine, cue, 'reference', 'model', 1, {'seed': 9})
    original = key()
    assert original
    refs['happy']['preserve_performance'] = False
    refs['reference']['preserve_performance'] = True
    assert key() == original and backend_controls[-1] == {'seed': 9}
    refs['happy']['preserve_performance'] = True
    assert key() != original and backend_controls[-1]['preprocess_prompt'] is False


def test_timeline_rerenders_only_edited_sentence_and_reorders_cached_audio(speech, tmp_path, monkeypatch):
    engine = speech.engine
    checkpoint = bundle(tmp_path / 'cache-model')
    references = {}
    for identifier in ('reference', 'happy'):
        output = audio_result(engine.store, identifier)
        references[identifier] = {'path': str(engine.store.file('audio', output['id'], 'wav')),
                                  'transcript': 'Original words.'}
    monkeypatch.setattr(engine, 'validate', lambda checkpoint_id, reference_id, **kwargs: ({**checkpoint, 'id': checkpoint_id}, references[reference_id]))
    monkeypatch.setattr(engine, '_cue_cache_backend_identity', lambda *_: {'requested': 'pytorch', 'backend': 'pytorch_cpu', 'effective': 'pytorch_cpu'})
    blocks = [{'id': 'one', 'text': 'Hello.'}, {'id': 'two', 'text': 'Welcome.'}, {'id': 'three', 'text': 'Goodbye.'}]
    first = engine.compile_timeline(blocks, 'reference', 'checkpoint', 1, generation={'seed': 17})
    assert len(speech.calls) == 3 and first['cue_cache']['hits'] == 0
    blocks[1]['text'] = 'A changed sentence.'
    second = engine.compile_timeline(blocks, 'reference', 'checkpoint', 1, generation={'seed': 17})
    assert len(speech.calls) == 4 and second['cue_cache']['hits'] == 2
    assert [row['cache_hit'] for row in second['blocks']] == [True, False, True]
    third = engine.compile_timeline(list(reversed(blocks)), 'reference', 'checkpoint', 1, generation={'seed': 17})
    assert len(speech.calls) == 4 and third['cue_cache']['hits'] == 3
    assert [row['text'] for row in third['blocks']] == ['Goodbye.', 'A changed sentence.', 'Hello.']
    assert third['duration'] == pytest.approx(.03)
    forced = engine.compile_timeline(blocks, 'reference', 'checkpoint', 1, generation={'seed': 17}, force_regenerate=True)
    assert len(speech.calls) == 7 and forced['cue_cache']['hits'] == 0
    bypass = engine.compile_timeline(blocks, 'reference', 'checkpoint', 1, generation={'seed': 17}, reuse_cues=False)
    assert len(speech.calls) == 10 and not bypass['cue_cache']['enabled']


def test_fish_timeline_reuses_unchanged_speech_audio_at_its_native_rate(fish):
    engine, checkpoint, reference, calls, _, _ = fish
    engine.store.data['alignment_enabled'] = False
    blocks = [{'id': 'first', 'text': 'Dzięki!'}, {'id': 'second', 'text': 'Do jutra.'}]
    first = engine.compile_timeline(blocks, reference['id'], checkpoint['id'], 1, {'seed': 17})
    assert first['sample_rate'] == 44100 and first['cue_cache']['misses'] == 2
    assert len(calls) == 2 and engine.store.file('audio', first['id'], 'srt').is_file()
    blocks[1]['text'] = 'Do zobaczenia!'
    second = engine.compile_timeline(blocks, reference['id'], checkpoint['id'], 1, {'seed': 17})
    assert len(calls) == 3 and second['cue_cache']['hits'] == 1
    assert [block['cache_hit'] for block in second['blocks']] == [True, False]


def test_changing_voice_characteristic_invalidates_only_a_matching_cue(speech, tmp_path, monkeypatch):
    engine = speech.engine
    checkpoint = bundle(tmp_path / 'cache-model')
    audio_result(engine.store, 'reference')
    reference = {'id': 'reference', 'path': str(engine.store.file('audio', 'reference', 'wav')),
                 'transcript': 'Dokładne słowa.', 'language_id': 'pl'}
    engine.store.data['references'] = [reference]
    profile = {'id': 'voice', 'reference_id': 'reference', 'language_id': 'pl'}
    engine.store.data['profiles'] = [profile]
    monkeypatch.setattr(engine, 'validate', lambda *_: (checkpoint, reference))
    monkeypatch.setattr(engine, '_cue_cache_backend_identity',
                        lambda *_: {'requested': 'pytorch', 'backend': 'pytorch_cpu', 'effective': 'pytorch_cpu'})
    blocks = [{'id': 'one', 'text': 'Rzeka płynie.'}, {'id': 'two', 'text': 'Rower stoi.'}]
    generation = {'seed': 17}
    engine.compile_timeline(blocks, 'reference', 'omnivoice', 1, generation, profile_id='voice')
    profile['speech_traits'] = {'version': 1, 'rules': [
        {'kind': 'rhotacism', 'language': 'pl', 'strength': 100}]}
    updated = engine.compile_timeline(blocks, 'reference', 'omnivoice', 1, generation, profile_id='voice')
    assert len(speech.calls) == 3
    assert [block['cache_hit'] for block in updated['blocks']] == [True, False]
    assert [block['text'] for block in updated['blocks']] == ['Rzeka płynie.', 'Rower stoi.']
    assert updated['blocks'][1]['speech_traits']['applied'] == ['rhotacism']
    assert 'Rower stoi.' in engine.store.file('audio', updated['id'], 'srt').read_text(encoding='utf-8')
