"""Use the same reviewed selection examples as the TypeScript consumer tests."""
from copy import deepcopy
import json
from pathlib import Path

import pytest

from mymio_heart.voice_samples import select_reference

CONTRACT = json.loads((Path(__file__).parent / 'fixtures' / 'voice_selection_contract.json').read_text('utf-8'))


@pytest.mark.parametrize('case', CONTRACT['cases'], ids=[case['name'] for case in CONTRACT['cases']])
def test_saved_recording_selection_contract(case):
    profile = deepcopy(case.get('profile', CONTRACT['profile']))
    before = deepcopy(profile)
    result = select_reference(profile, case['emotion'], case['speech_type'], case['language'], natural=case.get('natural',False))
    assert result['reference_id'] == case['reference_id']
    assert result['fallback'] is case['fallback']
    assert profile == before
