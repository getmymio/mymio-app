"""Transactional imported voices, exact language references and private previews."""
import asyncio
from copy import deepcopy
import hashlib
from pathlib import Path
import struct
import wave

from fastapi import HTTPException
import pytest

from mymio_heart import engine, speech_expression
from mymio_heart.storage import Store
from mymio_heart.voice_import_publish import publish_import
from mymio_heart.voice_samples import select_reference


@pytest.fixture
def prepared(tmp_path):
    store = Store(tmp_path)
    folder = tmp_path / 'voice-import' / 'imports' / 'example'
    folder.mkdir(parents=True)
    rows = []
    for index, language in enumerate(('pl', 'en')):
        path = folder / f'sample{index}.wav'
        with wave.open(str(path), 'wb') as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(24000)
            output.writeframes(b'\x10\x00' * 24000 * 4)
        rows.append({'id': f'sample{index}', 'path': str(path), 'persona_id': 'person1',
            'transcript': 'Cześć, żółw!' if language == 'pl' else 'Good morning!', 'language_id': language,
            'classification': 'needs_review', 'reviewed': True, 'selected': True, 'start': index * 5,
            'end': index * 5 + 4, 'source_start': 20 + index * 5, 'source_end': 24 + index * 5,
            'emotion': 'neutral', 'speech_type': 'normal', 'variant': 'original'})
    record = {'id': 'example', '_directory': str(folder), 'revision': 1,
        'source_id': 'source', 'source_offset': 20, 'personas': [{'id': 'person1', 'name': 'Persona 1'}], 'candidates': rows}
    return store, record


def publish(prepared, request_id='1' * 32):
    store, record = prepared
    return publish_import(store, record, ['sample0', 'sample1'], {'person1': 'Mój głos'}, {'person1': 'pl'}, request_id)


def test_publish_batch_is_atomic_unicode_language_aware_and_retry_is_idempotent(prepared):
    store, record = prepared
    originals = {Path(row['path']): Path(row['path']).read_bytes() for row in record['candidates']}
    result = publish(prepared)
    assert len(result['profiles']) == 1 and len(result['references']) == 2
    profile = result['profiles'][0]
    assert profile['name'] == 'Mój głos' and profile['generation']['language_id'] == 'pl'
    assert {sample['language_id'] for sample in profile['samples']} == {'pl', 'en'}
    assert all('path' not in row for row in result['references'])
    assert result['references'][0]['transcript'] == 'Cześć, żółw!'
    assert all(path.read_bytes() == content for path, content in originals.items())
    before = store.path.read_bytes()
    repeated = publish(prepared)
    assert repeated['reused'] and repeated['profiles'] == result['profiles']
    assert store.path.read_bytes() == before
    with pytest.raises(HTTPException) as conflict:
        publish_import(store, record, ['sample0'], {'person1': 'Changed'}, {'person1': 'pl'}, '1' * 32)
    assert conflict.value.status_code == 409


@pytest.mark.parametrize('already_saved', [False, True])
def test_vocal_swap_takes_follow_speech_references_in_each_language(prepared, monkeypatch, already_saved):
    store, record = prepared
    short, long = record['candidates']
    source = Path(long['path'])
    with wave.open(str(source), 'wb') as audio:
        audio.setparams((1, 2, 24000, 0, 'NONE', 'not compressed'))
        audio.writeframes(b'\x10\x00' * 24000 * 20)

    def one_speaker(_store, path, **_options):
        return {'version': 1, 'status': 'single_speaker',
                'verified_file_sha256': hashlib.sha256(Path(path).read_bytes()).hexdigest()}

    long.update(end=25, source_end=45, language_id='pl', transcript='Dłuższe nagranie.', rank=1000,
                vocal_reference=True, speaker_purity=one_speaker(store, source))
    english_long = source.with_name('english-long.wav')
    english_short = source.with_name('english-short.wav')
    english_long.write_bytes(source.read_bytes())
    english_short.write_bytes(Path(short['path']).read_bytes())
    record['candidates'] += [
        {**long, 'id': 'english-long', 'language_id': 'en', 'path': str(english_long), 'transcript': 'This is a longer take.'},
        {**short, 'id': 'english-short', 'language_id': 'en', 'path': str(english_short), 'transcript': 'Hello there.'},
    ]
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers', one_speaker)
    selected = [long['id'], 'english-long', 'english-short']
    if already_saved:
        existing = publish_import(store, record, [short['id']], {}, {'person1': 'pl'}, '8' * 32)['profiles'][0]
    else:
        selected.append(short['id'])
    result = publish_import(store, record, selected, {}, {'person1': 'pl'}, '9' * 32)
    profile = result['profiles'][0]
    assert [store.find('references', take['reference_id'])['duration'] for take in profile['samples']] == [4, 4, 20, 20]
    assert profile['reference_id'] == profile['samples'][0]['reference_id']
    assert select_reference(profile, language_id='en')['reference_id'] == profile['samples'][1]['reference_id']
    assert profile['samples'][2]['label'] == 'Vocal swap · 20.0s'
    if already_saved:
        assert profile['id'] == existing['id'] and profile['reference_id'] == existing['reference_id']


@pytest.mark.parametrize('variant,message', [('original', 'enhanced sample'), ('enhanced', 'source timing')])
def test_cleanup_reports_keep_their_own_source_quality_and_timestamps(prepared, variant, message):
    store, record = prepared
    candidate = record['candidates'][0]
    candidate.update(classification='enhanced', variant=variant, enhanced_path=candidate['path'],
        event_evidence=[{'kind': 'music', 'status': 'contaminated'}],
        enhancement={'timestamp_mapping_verified': False})
    with pytest.raises(HTTPException, match=message) as error:
        publish_import(store, record, ['sample0'], {}, {}, 'a' * 32)
    assert error.value.status_code == 422
    assert not store.data['profiles']


@pytest.mark.parametrize('status', ['single_speaker', 'multiple_speakers'])
def test_publish_checks_the_exact_prepared_mono_and_preserves_the_stereo_audition(prepared, monkeypatch, status):
    store, record = prepared
    row = record['candidates'][0]
    source = Path(row['path'])
    with wave.open(str(source), 'wb') as output:
        output.setparams((2, 2, 16000, 0, 'NONE', 'not compressed'))
        output.writeframes(struct.pack('<hhhh', 8000, -4000, -8000, 4000) * 32000)
    original = source.read_bytes()
    original_hash = hashlib.sha256(original).hexdigest()
    row['channel_analysis'] = {'method': 'average', 'channel': None}
    row['speaker_purity'] = {'version': 1, 'status': 'single_speaker', 'analysis_excerpt_sha256': original_hash}
    monkeypatch.setattr('mymio_heart.speech_normalization.normalize_speech',
                        lambda samples, rate, **_: (samples, {'applied': False}))
    checks = []

    def verify(_, path, **options):
        assert options['required'] is True
        checks.append(Path(path))
        with wave.open(str(path), 'rb') as audio:
            assert audio.getnchannels() == 1
            assert struct.unpack('<hh', audio.readframes(2)) == (2000, -2000)
        return {'version': 1, 'status': status, 'verified_file_sha256': hashlib.sha256(Path(path).read_bytes()).hexdigest()}

    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers', verify)

    def save():
        return publish_import(store, record, [row['id']], {'person1': 'Mój głos'}, {'person1': 'pl'}, '7' * 32)

    if status == 'multiple_speakers':
        with pytest.raises(HTTPException, match='one clear speaker'):
            save()
        assert not store.data['profiles'] and not store.data['references']
    else:
        result = save()
        saved = store.find('references', result['references'][0]['id'])
        assert saved['speaker_check']['verified_file_sha256'] == saved['normalization']['prepared_sha256'] != original_hash
        assert Path(saved['original_path']).read_bytes() == original
    assert len(checks) == 1 and checks[0] != source and source.read_bytes() == original


def test_failed_metadata_write_removes_only_new_files_and_restores_library(prepared, monkeypatch):
    store, record = prepared
    before = deepcopy(store.data)
    existing = store.root / 'references' / 'existing.wav'
    existing.write_bytes(b'keep me')
    def fail():
        raise OSError('Full disk')
    monkeypatch.setattr(store, 'save', fail)
    with pytest.raises(HTTPException) as failure:
        publish(prepared)
    assert failure.value.status_code == 503
    assert store.data == before
    assert list((store.root / 'references').iterdir()) == [existing]
    assert existing.read_bytes() == b'keep me'
    assert all(Path(row['path']).is_file() for row in record['candidates'])


def test_later_take_joins_saved_speaker_and_previews_use_saved_generation(prepared):
    from mymio_heart.voice_import_publish import _preview_settings
    store, record = prepared
    first, other = record['candidates']
    profile = publish_import(store, record, [first['id']], {}, {'person1':'pl'}, '5'*32)['profiles'][0]
    stored = store.find('profiles',profile['id'])
    stored.update(speed=1.25, checkpoint_id='custom-adapter')
    stored['generation'].update(num_step=45, seed=73)
    assert _preview_settings(store, record, other, 'en', 'quick', None)[2]['num_step'] == 16
    checkpoint, speed, generation, profile_id, saved_ref = _preview_settings(store, record, other, 'en', 'voice', 'en')
    assert (checkpoint,speed,generation['num_step'],generation['seed'],generation['language_id']) == ('custom-adapter',1.25,45,73,'pl')
    assert profile_id == profile['id'] and saved_ref is None
    other.update(speech_type='shout', emotion='excited')
    new = publish_import(store, record, [other['id']], {'person1':'Changed name'}, {}, '6'*32)['profiles'][0]
    assert new['id'] == profile['id'] and len(store.data['profiles']) == 1
    assert new['reference_id'] == profile['reference_id'] and new['generation']['num_step'] == 45
    assert new['name'] == profile['name'] and new['speed'] == 1.25 and len(new['samples']) == 2
    assert _preview_settings(store, record, other, 'en', 'voice', None)[-1] == new['samples'][-1]['reference_id']


def test_voice_quality_matches_new_profile_generation_defaults(prepared):
    from mymio_heart.voice_import_publish import _preview_settings
    store, record = prepared
    first = record['candidates'][0]
    checkpoint, speed, generation, _, _ = _preview_settings(store,record,first,'pl','voice','en')
    created = publish(prepared)['profiles'][0]
    assert checkpoint == created['checkpoint_id'] and speed == created['speed']
    assert generation == {**created['generation'],'language_id':'en'}


def test_import_prefers_ready_base_that_supports_takes_language(prepared):
    from omni_fixtures import install_omni_checkpoint
    from mymio_heart.catalog import preferred_ready_checkpoint
    from mymio_heart.voice_import_publish import _preview_settings

    store, record = prepared
    install_omni_checkpoint(store, 'english-base', language='en')
    adapter = install_omni_checkpoint(store, 'aaa-adapter', language='pl')
    adapter['adapter_path'] = str(store.root / 'adapter')
    install_omni_checkpoint(store, 'polish-base', language='pl')
    first = record['candidates'][0]
    assert _preview_settings(store, record, first, 'pl', 'quick', None)[0] == 'polish-base'
    assert _preview_settings(store, record, first, 'pl', 'voice', None)[0] == 'polish-base'
    assert publish(prepared)['profiles'][0]['checkpoint_id'] == 'polish-base'
    install_omni_checkpoint(store, 'omnivoice', language='pl')
    assert preferred_ready_checkpoint(store, 'pl') == 'omnivoice'
    assert preferred_ready_checkpoint(store, 'en') == 'english-base'


def test_import_defaults_to_ready_fish_when_omnivoice_runtime_is_unavailable(prepared, monkeypatch):
    from omni_fixtures import install_omni_checkpoint
    from mymio_heart import fish_assets
    from mymio_heart.voice_import_publish import _preview_settings

    store, record = prepared
    install_omni_checkpoint(store, 'omnivoice', language='pl')
    monkeypatch.setattr(fish_assets, 'status', lambda _: {'available': True})
    availability = {'engine_available': False}
    monkeypatch.setattr(engine, 'runtime_capabilities', lambda _: availability)
    checkpoint, _, generation, _, _ = _preview_settings(store, record, record['candidates'][0], 'pl', 'quick', None)
    assert checkpoint == fish_assets.CHECKPOINT_ID and generation == {'language_id': 'pl', 'seed': -1}
    assert publish(prepared)['profiles'][0]['checkpoint_id'] == fish_assets.CHECKPOINT_ID

    availability['engine_available'] = True
    assert _preview_settings(store, record, record['candidates'][0], 'pl', 'quick', None)[0] == 'omnivoice'


def test_explicit_fish_can_be_saved_and_retry_binds_the_engine(prepared):
    from mymio_heart.fish_assets import CHECKPOINT_ID
    from mymio_heart.voice_import_publish import _preview_settings

    store, record = prepared
    first, other = record['candidates']
    args = (store, record, [first['id']], {}, {'person1': 'pl'}, '1' * 32)
    result = publish_import(*args, checkpoint_id=CHECKPOINT_ID)
    profile = result['profiles'][0]
    assert profile['checkpoint_id'] == CHECKPOINT_ID
    assert publish_import(*args, checkpoint_id=CHECKPOINT_ID)['reused']
    with pytest.raises(HTTPException) as changed:
        publish_import(*args, checkpoint_id='omnivoice')
    assert changed.value.status_code == 409
    stored = store.find('profiles', profile['id'])
    stored['generation'].update({'num_step': 23, 'duration': 2.5, 'seed': 88})
    checkpoint, _, generation, _, _ = _preview_settings(store, record, first, 'pl', 'voice', None)
    assert checkpoint == CHECKPOINT_ID
    assert generation == {'language_id': 'pl', 'seed': 88}
    batch = publish_import(store, record, [other['id']], {}, {}, '2' * 32, checkpoint_id='omnivoice')
    assert batch['profiles'][0]['id'] == profile['id'] and batch['profiles'][0]['checkpoint_id'] == CHECKPOINT_ID


def test_media_pair_with_conflicting_speaker_embeddings_waits_for_side_by_side_review(prepared):
    import hashlib
    from mymio_heart.reference_comparison import compare_takes
    store, record = prepared
    first, other = record['candidates']
    other.update(emotion='excited', language_id='pl')
    for row, vector in ((first,[1.,0.]),(other,[0.,1.])):
        row['speaker_purity'] = {'version':1, 'status':'single_speaker', '_speaker_vector':vector,
            'embedding_model':'test-model', 'verified_file_sha256':hashlib.sha256(Path(row['path']).read_bytes()).hexdigest()}
    result = publish(prepared)
    profile = result['profiles'][0]
    alternate = result['references'][1]['id']
    assert profile['pending_speaker_references'] == [alternate]
    assert select_reference(profile,'excited','normal','pl')['reference_id'] == profile['reference_id']
    pair, = compare_takes(store, profile['reference_id'], [alternate])
    assert pair['status'] == 'needs_listening' and pair['binding']
    assert all('_speaker_vector' not in ref['speaker_check'] for ref in result['references'])


def test_explicit_machine_acceptance_rechecks_qualification_without_forging_human_review(prepared, monkeypatch):
    from mymio_heart import voice_import_assessment
    store, record = prepared
    record['candidates'][0]['reviewed'] = False
    calls = []
    def assess(actual_store, actual_record):
        assert actual_store is store and actual_record is record
        calls.append(True)
        return {'ready_ids': ['sample0']}
    monkeypatch.setattr(voice_import_assessment, 'assess_import', assess)
    result = publish_import(store, record, ['sample0'], {}, {}, 'a'*32, automated_acceptance=True)
    provenance = store.data['references'][-1]['provenance']
    assert calls == [True] and result['profiles']
    assert provenance['verification_source'] == 'automated_checks'
    assert not provenance['reviewed'] and not provenance['human_reviewed'] and not provenance['exact_transcript_verified']
    assert not record['candidates'][0]['reviewed']
    # Default/manual callers cannot reuse a machine-acceptance receipt.
    with pytest.raises(HTTPException) as conflict:
        publish_import(store, record, ['sample0'], {}, {}, 'a'*32)
    assert conflict.value.status_code == 409


def test_machine_acceptance_rejects_stale_saved_or_client_ready_claim(prepared, monkeypatch):
    from mymio_heart import voice_import_assessment
    store, record = prepared
    record['assessment'] = {'ready_ids': ['sample0']}
    record['candidates'][0]['reviewed'] = False
    monkeypatch.setattr(voice_import_assessment, 'assess_import', lambda *_: {'ready_ids': []})
    before = deepcopy(store.data)
    with pytest.raises(HTTPException) as error:
        publish_import(store, record, ['sample0'], {}, {}, 'b'*32, automated_acceptance=True)
    assert error.value.status_code == 422 and store.data == before


@pytest.mark.parametrize('automatic', [True, False], ids=['ranked-import', 'manual-order'])
def test_duplicate_style_takes_follow_import_priority_and_can_be_reordered(prepared, monkeypatch, automatic):
    from mymio_heart import voice_import_assessment
    store, record = prepared
    first, english = record['candidates']
    first['rank'] = 90
    english['rank'] = 115
    record['candidates'].append({**first, 'id': 'second-pl', 'rank': 110})
    selected = [first['id'], english['id'], 'second-pl']
    monkeypatch.setattr(voice_import_assessment, 'assess_import', lambda *_: {'ready_ids': selected})
    result = publish_import(store, record, selected, {}, {'person1': 'pl'}, 'c'*32,
                            automated_acceptance=automatic)
    profile = result['profiles'][0]
    first_id, english_id, best_id = [reference['id'] for reference in result['references']]
    assert profile['reference_id'] == best_id
    assert select_reference(profile, 'neutral', 'normal', 'pl')['reference_id'] == (best_id if automatic else first_id)
    assert select_reference(profile, 'neutral', 'normal', 'en')['reference_id'] == english_id
    assert next(sample['label'] for sample in profile['samples'] if sample['reference_id'] == best_id) == 'pl · sample 3'
    # The editor's Earlier/Later controls save the explicit sample order.
    profile['samples'].reverse()
    assert select_reference(profile, 'neutral', 'normal', 'pl')['reference_id'] == (first_id if automatic else best_id)


@pytest.mark.parametrize('field,value', [('reviewed', False), ('classification', 'mixed'),
    ('classification', 'contaminated'), ('persona_id', None), ('language_id', None),
    ('language_id', 'mixed'), ('transcript', '')])
def test_unaccepted_or_ambiguous_samples_cannot_create_voices(prepared, field, value):
    store, record = prepared
    record['candidates'][0][field] = value
    with pytest.raises(HTTPException):
        publish(prepared)
    assert store.data['profiles'] == [] and store.data['references'] == []
    assert not list((store.root / 'references').iterdir())


def test_candidate_paths_cannot_escape_import(prepared):
    store, record = prepared
    outside = store.root / 'elsewhere.wav'
    outside.write_bytes(Path(record['candidates'][0]['path']).read_bytes())
    record['candidates'][0]['path'] = str(outside)
    with pytest.raises(HTTPException) as failure:
        publish(prepared)
    assert failure.value.status_code == 422
    assert outside.is_file()


def test_import_uses_everyday_even_when_styled_take_has_higher_rank(prepared):
    store, record = prepared
    first, other = record['candidates']
    first.update(speech_type='chant', rank=120)
    other.update(language_id='pl', rank=85)
    with pytest.raises(HTTPException, match='Everyday'):
        publish_import(store, record, [first['id']], {}, {}, '4'*32)
    result = publish(prepared)
    assert result['profiles'][0]['reference_id'] == result['references'][1]['id']
    assert select_reference(result['profiles'][0], 'neutral', 'chant', 'pl')['reference_id'] == result['references'][0]['id']


def test_attach_reviewed_performance_preserves_everyday_and_is_idempotent(prepared):
    from mymio_heart.voice_import import StyleTake
    from mymio_heart.voice_import_publish import attach_style_take
    store, record = prepared
    default, chant = record['candidates']
    # Distinct performances must have different original audio bytes.
    with wave.open(chant['path'], 'wb') as writer:
        writer.setparams((1,2,24000,0,'NONE','not compressed'))
        writer.writeframes(b'\x20\x00'*96000)
    result = publish_import(store, record, [default['id']], {}, {}, '2'*32)
    profile = result['profiles'][0]
    payload = StyleTake(revision=1, profile_id=profile['id'], candidate_id=chant['id'], emotion='excited',
                        speech_type='chant', transcript='Jeszcze raz!', language_id='pl', reviewed=True)
    first = attach_style_take(store, record, payload)
    again = attach_style_take(store, record, payload)
    saved = store.find('profiles', profile['id'])
    assert saved['reference_id'] == profile['reference_id'] and len(saved['samples']) == 2
    assert select_reference(saved, 'neutral', 'chant', 'pl')['reference_id'] == first['reference_id']
    assert again == {**first, 'reused':True} and len(store.data['references']) == 2
    for change in ({'reviewed':False}, {'candidate_id':default['id']}, {'speech_type':'normal','emotion':'neutral'}):
        with pytest.raises(HTTPException):
            attach_style_take(store, record, payload.model_copy(update=change))
    chant['persona_id'] = 'other-speaker'
    with pytest.raises(HTTPException, match='from this speaker'):
        attach_style_take(store, record, payload)
    chant.update(classification='mixed', persona_id=None)
    with pytest.raises(HTTPException):
        attach_style_take(store, record, payload)
    assert len(store.data['references']) == 2


def test_language_wins_over_emotion_and_legacy_profiles_keep_previous_selection():
    profile = {'reference_id': 'polish', 'samples': [
        {'reference_id': 'polish', 'language_id': 'pl', 'emotion': 'happy', 'speech_type': 'normal'},
        {'reference_id': 'english', 'language_id': 'en', 'emotion': 'neutral', 'speech_type': 'normal'}]}
    assert select_reference(profile, 'happy', 'normal', 'pl')['reference_id'] == 'polish'
    assert select_reference(profile, 'happy', 'normal', 'en')['reference_id'] == 'english'
    assert select_reference(profile, 'happy', 'normal')['reference_id'] == 'polish'
    plan = {'source': 'natural', 'language': 'en', 'segments': [
        {'text': 'Hello!', 'index': 0, 'start_char': 0, 'end_char': 6, 'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal'}]}
    assert speech_expression.map_voice(plan, profile)['render_segments'][0]['reference_id'] == 'english'


def test_private_reference_scope_does_not_publish_or_leak_to_other_requests(prepared, monkeypatch):
    from omni_fixtures import install_omni_checkpoint

    store, record = prepared
    install_omni_checkpoint(store, 'omnivoice')
    native = engine.SpeechEngine(store)
    monkeypatch.setattr(engine, 'runtime_capabilities', lambda device: {'engine_available': True})
    reference = {'id': 'private', 'path': record['candidates'][0]['path'], 'transcript': 'Cześć', 'language_id': 'pl'}
    before = store.path.read_bytes()
    async def run():
        ready = asyncio.Event()
        release = asyncio.Event()
        async def preview():
            with engine.private_reference_scope(reference):
                assert (await asyncio.to_thread(native.validate, 'omnivoice', 'private'))[1] == reference
                ready.set()
                await release.wait()
        task = asyncio.create_task(preview())
        try:
            await asyncio.wait_for(ready.wait(), timeout=3)
            with pytest.raises(ValueError, match='Record or upload'):
                native.validate('omnivoice', 'private')
        finally:
            release.set()
            await task
    asyncio.run(run())
    assert store.path.read_bytes() == before and store.data['references'] == []
