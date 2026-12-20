"""Portable voice archives preserve speech metadata without trusting ZIP paths."""
from copy import deepcopy
import hashlib
import io
import json
import math
from pathlib import Path
import stat
import struct
import subprocess
import sys
import threading
from types import SimpleNamespace
import wave
import zipfile

import pytest

from mymio_heart.storage import Store
from mymio_heart import voice_packages as packages


def wav_bytes(frequency=180):
    output = io.BytesIO()
    with wave.open(output, 'wb') as audio:
        audio.setparams((1, 2, 24000, 0, 'NONE', 'not compressed'))
        values = [round(6000 * math.sin(2 * math.pi * frequency * i / 24000)) for i in range(24000)]
        audio.writeframes(struct.pack('<' + 'h' * len(values), *values))
    return output.getvalue()


@pytest.fixture
def library(tmp_path, monkeypatch):
    store = Store(tmp_path / 'source')
    for identifier, emotion, frequency in [('ordinary', 'neutral', 180), ('joy', 'happy', 240)]:
        path = store.file('references', identifier, 'wav')
        path.write_bytes(wav_bytes(frequency))
        store.add('references', {'id': identifier, 'name': f'Nagranie {emotion}', 'path': str(path),
            'original_path': str(path), 'transcript': 'Cześć! Dziękuję za wspólny wieczór.',
            'language_id': 'pl', 'emotion': emotion, 'speech_type': 'normal', 'duration': 1})
    store.add('profiles', {'id': 'first', 'name': 'Mój głos', 'reference_id': 'ordinary',
        'checkpoint_id': 'omnivoice', 'speed': 1.08, 'generation': {'language_id': 'pl', 'num_step': 24, 'seed': 193},
        'samples': [{'reference_id': 'ordinary', 'emotion': 'neutral', 'speech_type': 'normal', 'label': 'Zwykły', 'language_id': 'pl'},
                    {'reference_id': 'joy', 'emotion': 'happy', 'speech_type': 'normal', 'label': 'Radość', 'language_id': 'pl'}],
        'unexported_secret': 'private token', 'speaker_check': {'verified_single_speaker': True}})
    store.add('profiles', {'id': 'second', 'name': 'Other voice', 'reference_id': 'ordinary',
        'checkpoint_id': 'omnivoice', 'speed': 1, 'samples': []})
    calls = {'prepare': [], 'speaker': []}
    def prepare(workspace, source, *, cancelled=None):
        calls['prepare'].append(Path(source).read_bytes())
        return {'path': str(source), 'original_path': str(source), 'normalization': {'changed': False, 'stage': 'clip-ingestion'}}
    def speaker(workspace, source, **kwargs):
        calls['speaker'].append(Path(source).read_bytes())
        return {'status': 'single_speaker', 'verified_file_sha256': hashlib.sha256(Path(source).read_bytes()).hexdigest()}
    monkeypatch.setattr('mymio_heart.reference_preparation.prepare_reference_clip', prepare)
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers', speaker)
    return store, calls


def exported(library, tmp_path):
    source, _ = library
    path = tmp_path / 'voices.zip'
    packages.export_package(source, path)
    return path


def contents(path):
    with zipfile.ZipFile(path) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


def repack(path, files):
    with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for name, value in files.items():
            archive.writestr(name, value)


def edit_voice(files, mutate):
    manifest = json.loads(files['manifest.json'])
    member = manifest['voices'][0]['file']
    voice = json.loads(files[member])
    mutate(voice)
    files[member] = json.dumps(voice, ensure_ascii=False).encode('utf-8')
    manifest['voices'][0]['sha256'] = hashlib.sha256(files[member]).hexdigest()
    files['manifest.json'] = json.dumps(manifest).encode('utf-8')


def test_export_lists_each_voice_as_utf8_json_and_deduplicates_recording_wavs(library, tmp_path):
    source, _ = library
    metadata = source.path.read_bytes()
    path = exported(library, tmp_path)
    files = contents(path)
    assert source.path.read_bytes() == metadata
    assert len([name for name in files if name.startswith('voices/')]) == 2
    assert len([name for name in files if name.startswith('recordings/')]) == 2
    text = '\n'.join(value.decode('utf-8') for name, value in files.items() if name.endswith('.json'))
    assert 'Cześć' in text and 'Radość' in text
    assert str(source.root) not in text and 'private token' not in text and 'speaker_check' not in text
    assert 'original_path' not in text and '"path"' not in text
    summary = packages.inspect_package(path)
    assert summary['profile_count'] == 2 and summary['reference_count'] == 2
    assert summary['voices'][0]['languages'] == ['pl']


def test_roundtrip_restores_multisample_language_controls_and_new_owned_paths(library, tmp_path):
    source, calls = library
    target = Store(tmp_path / 'target')
    path = exported(library, tmp_path)
    progress = []
    result = packages.import_package(target, path, progress=lambda value, message, details: progress.append((value, message)), transaction_id='import-one')
    assert result['profile_count'] == 2 and result['reference_count'] == 2
    assert len(calls['prepare']) == len(calls['speaker']) == 2
    assert progress[0][0] >= 0 and progress[-1][0] == 100
    restored = target.find('profiles', result['profile_ids'][0])
    assert restored['name'] == 'Mój głos' and restored['speed'] == 1.08
    assert restored['generation']['language_id'] == 'pl' and restored['generation']['num_step'] == 24
    assert [sample['label'] for sample in restored['samples']] == ['Zwykły', 'Radość']
    assert all(sample['language_id'] == 'pl' for sample in restored['samples'])
    for reference in target.data['references']:
        final = Path(reference['path'])
        assert final.is_file() and final.parent == target.root / 'references'
        assert Path(reference['original_path']) == final
        assert 'staging' not in str(final)
        assert final.read_bytes() in calls['prepare']
    assert not list((target.root / 'voice-packages' / 'staging').iterdir())
    assert all(identifier not in ('ordinary', 'joy', 'first', 'second') for identifier in [*result['reference_ids'], *result['profile_ids']])


def test_fish_package_keeps_its_model_with_or_without_a_local_install(library, tmp_path, monkeypatch):
    from mymio_heart import fish_assets

    source, _ = library
    source.find('profiles', 'first')['checkpoint_id'] = fish_assets.CHECKPOINT_ID
    path = tmp_path / 'fish-voice.zip'
    packages.export_package(source, path, ['first'])
    assert packages.inspect_package(path)['voices'][0]['checkpoint_id'] == fish_assets.CHECKPOINT_ID
    assert not any(name.endswith('.gguf') for name in contents(path))
    for installed in (False, True):
        monkeypatch.setattr(fish_assets, 'status', lambda _: {'available': installed})
        target = Store(tmp_path / f'target-{installed}')
        result = packages.import_package(target, path)
        restored = target.find('profiles', result['profile_ids'][0])
        assert restored['checkpoint_id'] == fish_assets.CHECKPOINT_ID
        assert restored['generation']['language_id'] == 'pl' and restored['generation']['seed'] == 193
        assert any(fish_assets.NAME in warning for warning in result['warnings']) == (not installed)


def test_package_versions_and_characteristic_recording_remapping(library, tmp_path):
    source, _ = library
    old = exported(library, tmp_path)
    assert packages.inspect_package(old)['version'] == 1
    voice = source.find('profiles', 'first')
    voice['speech_traits'] = {'version': 1, 'rules': [
        {'kind': 'voice_quality', 'language': 'pl', 'strength': 100, 'reference_id': 'joy'},
        {'kind': 'rhotacism', 'language': 'pl', 'strength': 65, 'find': 'rower', 'replacement': 'łoweł'}]}
    path = tmp_path / 'with-characteristics.zip'
    packages.export_package(source, path)
    assert packages.inspect_package(path)['version'] == 2
    files = contents(path)
    manifest = json.loads(files['manifest.json'])
    archived = json.loads(files[manifest['voices'][0]['file']])
    assert archived['speech_traits']['rules'][0]['reference_id'] == archived['samples'][1]['recording_id']
    assert archived['speech_traits']['rules'][0]['reference_id'] != 'joy'

    target = Store(tmp_path / 'target')
    result = packages.import_package(target, path)
    restored = target.find('profiles', result['profile_ids'][0])
    assert restored['speech_traits']['rules'][0]['reference_id'] == restored['samples'][1]['reference_id']
    assert restored['speech_traits']['rules'][1] == voice['speech_traits']['rules'][1]
    assert 'speech_traits' not in target.find('profiles', result['profile_ids'][1])

    edit_voice(files, lambda row: row['speech_traits']['rules'][0].update(reference_id='unrelated'))
    repack(path, files)
    with pytest.raises(packages.VoicePackageError, match='incomplete or unsupported'):
        packages.inspect_package(path)


def test_import_preserves_existing_voices_and_names_duplicates_clearly(library, tmp_path):
    source, _ = library
    path = exported(library, tmp_path)
    before_profiles = deepcopy(source.data['profiles'])
    original_bytes = {str(Path(ref['path'])): Path(ref['path']).read_bytes() for ref in source.data['references']}
    result = packages.import_package(source, path)
    assert source.data['profiles'][:2] == before_profiles
    assert result['voices'][0]['name'] == 'Mój głos (imported)'
    assert any('existing voice was kept' in warning for warning in result['warnings'])
    assert all(Path(path).read_bytes() == value for path, value in original_bytes.items())


def test_recording_performance_preference_roundtrips_only_for_selected_take(library, tmp_path):
    source, _ = library
    source.find('references', 'joy')['preserve_performance'] = True
    path = exported(library, tmp_path)
    assert packages.inspect_package(path)['version'] == 4
    target = Store(tmp_path / 'imported')
    result = packages.import_package(target, path)
    profile = target.find('profiles', result['profile_ids'][0])
    primary, styled = [target.find('references', sample['reference_id']) for sample in profile['samples']]
    assert 'preserve_performance' not in primary
    assert styled['preserve_performance'] is True

    files = contents(path)
    manifest = json.loads(files['manifest.json'])
    manifest['version'] = 3
    files['manifest.json'] = json.dumps(manifest).encode('utf-8')
    repack(path, files)
    with pytest.raises(packages.VoicePackageError, match='version 4'):
        packages.inspect_package(path)
    source.find('references', 'joy')['preserve_performance'] = False
    without_preference = tmp_path / 'ordinary.zip'
    packages.export_package(source, without_preference)
    assert packages.inspect_package(without_preference)['version'] == 1


def test_atomic_import_receipt_replays_without_preparing_or_duplicating(library, tmp_path):
    source, calls = library
    target = Store(tmp_path / 'target')
    path = exported(library, tmp_path)
    result = packages.import_package(target, path, transaction_id='owned-job')
    saved = target.data['_voice_package_import_receipts']['owned-job']
    assert saved['archive_sha256'] == hashlib.sha256(path.read_bytes()).hexdigest()
    assert saved['result']['profile_ids'] == result['profile_ids']
    repeated = packages.import_package(target, path, transaction_id='owned-job')
    assert repeated['reused'] and repeated['profile_ids'] == result['profile_ids']
    assert len(target.data['profiles']) == 2 and len(calls['prepare']) == 2


def test_export_selection_missing_ids_and_overwrite_protection(library, tmp_path):
    source, _ = library
    path = tmp_path / 'selected.zip'
    packages.export_package(source, path, ['second'])
    assert packages.inspect_package(path)['profile_count'] == 1
    existing = path.read_bytes()
    with pytest.raises(packages.VoicePackageError, match='already exists'):
        packages.export_package(source, path)
    assert path.read_bytes() == existing
    with pytest.raises(packages.VoicePackageError, match='no longer exists'):
        packages.export_package(source, tmp_path / 'missing.zip', ['missing'])
    assert not (tmp_path / 'missing.zip').exists()


@pytest.mark.parametrize('member', ['../outside.wav', '/outside.wav', 'C:/outside.wav', 'recordings\\outside.wav', 'extra.exe'])
def test_import_rejects_paths_and_unlisted_files_without_writing_library(library, tmp_path, member):
    path = exported(library, tmp_path)
    files = contents(path)
    files[member] = b'not a WAV'
    repack(path, files)
    target = Store(tmp_path / 'target')
    before = target.path.read_bytes()
    with pytest.raises(packages.VoicePackageError, match='outside the voice package layout'):
        packages.import_package(target, path)
    assert target.path.read_bytes() == before and not target.data['references']
    assert not list((target.root / 'references').iterdir())


def test_checksum_damage_is_a_friendly_failure_without_partial_voices(library, tmp_path):
    path = exported(library, tmp_path)
    files = contents(path)
    name = next(name for name in files if name.endswith('.wav'))
    files[name] = files[name][:-1] + bytes([files[name][-1] ^ 0xFF])
    repack(path, files)
    target = Store(tmp_path / 'target')
    with pytest.raises(packages.VoicePackageError, match='damaged or changed'):
        packages.import_package(target, path)
    assert not target.data['profiles'] and not list((target.root / 'references').iterdir())


def test_zip_symlink_is_not_extracted(library, tmp_path):
    path = exported(library, tmp_path)
    files = contents(path)
    with zipfile.ZipFile(path, 'w') as archive:
        for name, body in files.items():
            entry = zipfile.ZipInfo(name)
            if name.endswith('.wav'):
                entry.create_system = 3
                entry.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(entry, body)
    with pytest.raises(packages.VoicePackageError, match='unsupported files'):
        packages.inspect_package(path)


def test_casefold_duplicate_zip_members_are_rejected(library, tmp_path):
    path = exported(library, tmp_path)
    files = contents(path)
    files['MANIFEST.JSON'] = files['manifest.json']
    repack(path, files)
    with pytest.raises(packages.VoicePackageError):
        packages.inspect_package(path)


@pytest.mark.parametrize('mutation', [
    lambda voice: voice.update(speed=float('inf')),
    lambda voice: voice.update(primary_recording='missing'),
    lambda voice: voice.update(samples=[*voice['samples'], voice['samples'][0]]),
    lambda voice: voice['recordings'][0].update(file='../outside.wav'),
    lambda voice: voice.update(speaker_check={'verified_single_speaker': True}),
    lambda voice: voice['samples'][0].update(language_id='de'),
    lambda voice: voice['recordings'][0].update(transcript=''),
])
def test_invalid_or_untrusted_voice_details_are_rejected(library, tmp_path, mutation):
    path = exported(library, tmp_path)
    files = contents(path)
    edit_voice(files, mutation)
    repack(path, files)
    target = Store(tmp_path / 'target')
    with pytest.raises(packages.VoicePackageError):
        packages.import_package(target, path)
    assert not target.data['profiles'] and not list((target.root / 'references').iterdir())


def test_cancelled_import_rolls_back_created_files_and_metadata(library, tmp_path):
    path = exported(library, tmp_path)
    target = Store(tmp_path / 'target')
    before = target.path.read_bytes()
    cancelled = threading.Event()
    def progress(value, message, details):
        if value >= 50:
            cancelled.set()
    with pytest.raises(packages.VoicePackageCancelled):
        packages.import_package(target, path, progress=progress, cancelled=cancelled)
    assert target.path.read_bytes() == before
    assert not target.data['profiles'] and not target.data['references']
    assert not list((target.root / 'references').iterdir())
    assert not list((target.root / 'voice-packages' / 'staging').iterdir())


def test_metadata_failure_rolls_back_all_imported_voices_and_owned_wavs(library, tmp_path, monkeypatch):
    path = exported(library, tmp_path)
    target = Store(tmp_path / 'target')
    before = target.path.read_bytes()
    monkeypatch.setattr(target, 'save', lambda: (_ for _ in ()).throw(OSError('disk full')))
    with pytest.raises(packages.VoicePackageError, match='previous voices are kept'):
        packages.import_package(target, path)
    assert target.path.read_bytes() == before
    assert not target.data['profiles'] and not target.data['references']
    assert not list((target.root / 'references').iterdir())


def test_original_and_prepared_wavs_export_then_reprepare_original_once(library, tmp_path, monkeypatch):
    source, calls = library
    ref = source.data['references'][0]
    original = Path(ref['original_path']).read_bytes()
    prepared = source.root / 'reference-preparation' / 'prepared.wav'
    prepared.parent.mkdir()
    prepared.write_bytes(wav_bytes(260))
    ref['path'] = str(prepared)
    path = tmp_path / 'original-and-derived.zip'
    packages.export_package(source, path, ['second'])
    assert len([name for name in contents(path) if name.endswith('.wav')]) == 2
    target = Store(tmp_path / 'target')
    result = packages.import_package(target, path)
    assert calls['prepare'] == [original]
    restored = target.find('references', result['reference_ids'][0])
    assert Path(restored['original_path']).read_bytes() == original


def test_known_multiple_speakers_cannot_bypass_fresh_local_intake_check(library, tmp_path, monkeypatch):
    path = exported(library, tmp_path)
    target = Store(tmp_path / 'target')
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers',
                        lambda *args, **kwargs: {'status': 'multiple_speakers'})
    with pytest.raises(packages.VoicePackageError, match='contains different speakers'):
        packages.import_package(target, path)
    assert not target.data['profiles'] and not list((target.root / 'references').iterdir())


def test_missing_adapter_identity_survives_import_and_later_reexport(library, tmp_path):
    source, _ = library
    source.data['profiles'][1]['checkpoint_id'] = 'trained-special'
    source.data['checkpoints'].append({'id': 'trained-special', 'name': 'Custom trained voice',
        'engine': 'omnivoice', 'repo': 'example/custom', 'revision': 'abc123', 'adapter_path': str(source.root / 'private-adapter')})
    path = tmp_path / 'adapter.zip'
    packages.export_package(source, path, ['second'])
    target = Store(tmp_path / 'target')
    result = packages.import_package(target, path)
    profile = target.find('profiles', result['profile_ids'][0])
    assert profile['checkpoint_id'].startswith('package-model-')
    assert profile['package_model']['id'] == 'trained-special'
    assert any('not available in this library' in warning for warning in result['warnings'])
    again = tmp_path / 'again.zip'
    packages.export_package(target, again)
    document = next(json.loads(value) for name, value in contents(again).items() if name.startswith('voices/'))
    assert document['model']['id'] == 'trained-special'
    assert document['model']['is_adapter'] is True


def test_cli_export_is_read_only_even_when_app_has_running_jobs(library, tmp_path):
    source, _ = library
    source.data['jobs'].append({'id': 'running', 'kind': 'speech', 'status': 'running'})
    source.save()
    before = source.path.read_bytes()
    path = tmp_path / 'cli.zip'
    result = subprocess.run([sys.executable, '-m', 'mymio_heart.voice_packages', 'export',
        '--data-dir', str(source.root), '--output', str(path), '--profile', 'first'],
        capture_output=True, cwd=Path(__file__).resolve().parents[1], timeout=30)
    assert result.returncode == 0, result.stderr.decode('utf-8')
    assert source.path.read_bytes() == before
    assert json.loads(result.stdout)['profile_count'] == 1
    assert packages.inspect_package(path)['profile_count'] == 1


def test_import_checks_disk_space_before_extraction_or_intake(library, tmp_path, monkeypatch):
    path = exported(library, tmp_path)
    _, calls = library
    target = Store(tmp_path / 'target')
    original_metadata = target.path.read_bytes()
    checked = []
    def full_disk(folder):
        checked.append(Path(folder))
        return SimpleNamespace(free=1024)
    monkeypatch.setattr(packages.shutil, 'disk_usage', full_disk)
    with pytest.raises(packages.VoicePackageError, match='not enough free space') as failure:
        packages.import_package(target, path)
    assert failure.value.code == 'insufficient_space'
    assert 'Free at least' in str(failure.value) and 'existing voices are kept' in str(failure.value)
    assert len(checked) == 1 and checked[0].is_relative_to(target.root)
    assert not calls['prepare'] and not calls['speaker']
    assert target.path.read_bytes() == original_metadata
    assert not target.data['profiles'] and not target.data['references']
    assert not list((target.root / 'references').iterdir())
    assert not list((target.root / 'voice-packages' / 'staging').iterdir())
