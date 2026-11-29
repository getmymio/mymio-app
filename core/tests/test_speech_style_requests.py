"""Conservative explicit speech requests correct labels, never source text."""
from copy import deepcopy

import pytest

from mymio_heart.delivery_groups import punctuation_labels, split_groups


def labels(text, speech_type='normal'):
    return punctuation_labels({'text':text,'intonation':'statement'},
                              {'emotion':'calm','speech_type':speech_type,'pace':'slow'})


@pytest.mark.parametrize('text', [
    'Please whisper so nobody wakes up.', 'Mów szeptem, żeby nikt się nie obudził.',
    'Bitte flüstere, damit niemand aufwacht.', 'Chuchote pour ne réveiller personne.',
    'Sussurra per non svegliare nessuno.', 'Viska så att ingen vaknar.',
    'Susurra para no despertar a nadie.',
    'Could you please whisper?', 'Proszę, mów cicho.', 'Parle tout bas.', 'Parla sottovoce.',
])
@pytest.mark.parametrize('previous_style', ['normal','conversation','shout'])
def test_explicit_positive_whisper_requests_override_wrong_model_style(text, previous_style):
    result = labels(text, previous_style)
    assert result['speech_type'] == 'whisper'
    assert result['emotion'] == 'calm' and result['pace'] == 'slow'


@pytest.mark.parametrize('text', [
    'Please shout this line!', 'Krzycz głośno!', 'Bitte schrei!', 'Crie cette phrase !',
    'Grida questa frase!', 'Skrik den här meningen!', 'Grita esta frase!',
])
def test_explicit_shout_request_has_supported_recording_label_without_invented_tags(text):
    span = split_groups(text)[0]
    before = deepcopy(span)
    result = punctuation_labels(span, {'emotion':'neutral','speech_type':'normal','pace':'normal'})
    assert result['speech_type'] == 'shout'
    assert span == before and result['pace'] == 'normal'


@pytest.mark.parametrize('text', [
    'Do not whisper.', "Please don't whisper.", 'Nie mów szeptem.', 'Proszę, nie krzycz.',
    'Bitte flüstere nicht.', 'Bitte nicht flüstern.', 'Ne chuchote pas.', 'Ne parle pas bas.',
    'Non sussurrare.', 'Per favore non gridare.', 'Viska inte.', 'Skrik inte.',
    'No susurres.', 'No grites.',
])
@pytest.mark.parametrize('previous_style', ['whisper','shout'])
def test_clear_negated_style_requests_return_to_normal(text, previous_style):
    assert labels(text, previous_style)['speech_type'] == 'normal'


@pytest.mark.parametrize('text', [
    'No thanks.', 'Nie dziękuję.', 'Nein danke.', 'Non merci.', 'No grazie.', 'Nej tack.', 'No gracias.',
    'Thanks for nothing!', 'Dzięki za nic!',
])
def test_plain_declined_thanks_does_not_inherit_an_unrelated_whisper(text):
    assert labels(text, 'whisper')['speech_type'] == 'normal'


@pytest.mark.parametrize('text,previous_style', [
    ('I heard somebody whisper yesterday.', 'normal'),
    ('Whisper is a word.', 'normal'), ('Shout means to speak very loudly.', 'normal'),
    ('"Whisper this," she said.', 'normal'),
    ('The child has just fallen asleep.', 'whisper'),
    ('No thanks, I would rather whisper.', 'whisper'),
    ('We won!', 'normal'), ('Are you there?', 'conversation'),
])
def test_mention_punctuation_or_ambiguous_quiet_context_does_not_force_a_style(text, previous_style):
    assert labels(text, previous_style)['speech_type'] == previous_style
