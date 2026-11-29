"""Equivalent accented transcripts share a normalized, unchanged-input prompt."""
from collections import OrderedDict
import hashlib
import json
from pathlib import Path
import unicodedata

import pytest

from mymio_heart import omnivoice_runtime as runtime
from test_omnivoice_runtime import Prompt, native, torch


def old_prompt_key(native, transcript):
    """The pre-normalization identity, including existing multiline markers."""
    identity = {"format": runtime.PROMPT_VERSION, "runtime": runtime._package_version(),
        "checkpoint": native.model._mymio_checkpoint_fingerprint,
        "reference_sha256": hashlib.sha256(Path(native.reference['path']).read_bytes()).hexdigest(),
        "transcript": transcript, "preprocess": True}
    if runtime._speech_linebreaks(transcript) != transcript:
        identity['transcript_preprocessing'] = 'linebreak-spaces-v1'
    return hashlib.sha256(json.dumps(identity, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


@pytest.mark.parametrize('transcript', [
    'Cześć, dziękuję, że słuchasz mojego głosu.',
    'Je préfère écouter cette voix française.',
    'Schöne Grüße für gewöhnliche Zuhörer.',
    'Välkommen, här hör du min röst.',
    'Cześć.\r\nDziękuję za wiadomość.',
])
def test_canonically_equivalent_transcripts_reuse_prompt_without_changing_saved_text(native, transcript):
    decomposed = unicodedata.normalize('NFD', transcript)
    assert decomposed != transcript
    nfd_reference = {**native.reference, 'transcript': decomposed}
    nfc_reference = {**native.reference, 'transcript': transcript}
    original_nfd, original_nfc = dict(nfd_reference), dict(nfc_reference)
    first = runtime.reference_prompt(native.model, nfd_reference, native.store, True)
    second = runtime.reference_prompt(native.model, nfc_reference, native.store, True)
    assert first is second
    assert first.ref_text == runtime._speech_linebreaks(transcript)
    assert len(native.model.prompt_calls) == 1
    assert len(list((native.store.root/'voice-prompts/omnivoice').glob('*.pt'))) == 1
    assert nfd_reference == original_nfd and nfc_reference == original_nfc


@pytest.mark.parametrize('transcript', ['Cześć, dziękuję za wiadomość.', 'Cześć.\nDziękuję za wiadomość.'])
def test_existing_nfc_disk_prompt_key_remains_reusable(native, transcript):
    key = old_prompt_key(native, transcript)
    directory = native.store.root/'voice-prompts/omnivoice'
    directory.mkdir(parents=True)
    target = directory/(key+'.pt')
    expected = Prompt(torch.full((2, 5), 3, dtype=torch.int64), runtime._speech_linebreaks(transcript), .2)
    expected.save(target)
    before = target.read_bytes()
    reference = {**native.reference, 'transcript': transcript}
    actual = runtime.reference_prompt(native.model, reference, native.store, True)
    assert not native.model.prompt_calls
    assert torch.equal(actual.ref_audio_tokens, expected.ref_audio_tokens)
    assert actual.ref_text == expected.ref_text and target.read_bytes() == before


def test_old_decomposed_disk_and_memory_prompts_cannot_bypass_normalization(native):
    transcript = unicodedata.normalize('NFD', 'Cześć, dziękuję za wiadomość.')
    key = old_prompt_key(native, transcript)
    directory = native.store.root/'voice-prompts/omnivoice'
    directory.mkdir(parents=True)
    target = directory/(key+'.pt')
    stale = Prompt(torch.full((2, 5), 3, dtype=torch.int64), transcript, .2)
    stale.save(target)
    native.model._mymio_prompt_cache = OrderedDict([(key, stale)])
    before = target.read_bytes()
    reference = {**native.reference, 'transcript': transcript}
    current = runtime.reference_prompt(native.model, reference, native.store, True)
    assert current is not stale
    assert current.ref_text == 'Cześć, dziękuję za wiadomość.'
    assert len(native.model.prompt_calls) == 1
    assert native.model.prompt_calls[0][1] == current.ref_text
    assert target.read_bytes() == before and reference['transcript'] == transcript
