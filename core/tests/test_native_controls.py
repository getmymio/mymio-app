"""Native controls remain indivisible while source text/offsets stay exact."""
import pytest

from mymio_heart.native_controls import check_boundaries, mask_controls, protected_spans
from mymio_heart.delivery_groups import split_groups
from mymio_heart.engine import streaming_chunks
from mymio_heart.expressive_speech import PlanRequest, ExpressiveTimelineRequest


@pytest.mark.parametrize('control', ['[laughter]', '[sigh]', '[question-oh]', '[B EY1 S]', 'ZHE2', 'TONE2'])
def test_native_controls_keep_source_positions_and_survive_automatic_word_groups(control):
    text = 'jeden dwa trzy cztery pięć sześć siedem osiem dziewięć ' + control + ' dziesięć! Potem pytanie?'
    masked = mask_controls(text)
    assert len(masked) == len(text)
    spans = split_groups(text, 24)
    assert ''.join(span['text'] for span in spans) == text
    check_boundaries(text, [span['end_char'] for span in spans])
    for span in spans:
        assert text[span['start_char']:span['end_char']] == span['text']
    assert any(control in span['text'] for span in spans)


def test_long_cmu_override_counts_as_one_atomic_phrase_token():
    control = '[HH AH0 L OW1 W ER1 L D HH AH0 L OW1 W ER1 L D]'
    text = 'one two three four five six seven eight nine ' + control + ' ten eleven twelve'
    spans = split_groups(text)
    assert ''.join(span['text'] for span in spans) == text
    check_boundaries(text, [span['end_char'] for span in spans])
    assert sum(control in span['text'] for span in spans) == 1


@pytest.mark.parametrize('text', ['[ordinary human note]', '[q]', '[not-a-native-effect]'])
def test_unrelated_bracketed_text_is_not_claimed_as_a_native_control(text):
    assert not protected_spans(text)
    assert mask_controls(text) == text


@pytest.mark.parametrize('control', ['[B EY1 S]', '[laughter]', 'ZHE2'])
def test_stream_byte_boundary_never_cuts_supported_native_controls(control):
    text = 'ą ' * 95 + control + ' next words ' * 30
    chunks = streaming_chunks(text, 300)
    assert ''.join(''.join(chunks).split()) == ''.join(text.split())
    assert all(len(chunk.encode('utf-8')) <= 300 for chunk in chunks)
    assert any(control in chunk for chunk in chunks)
    assert all(not chunk.endswith('[B') and not chunk.startswith('EY1') for chunk in chunks)


@pytest.mark.parametrize('control,cut', [('[B EY1 S]', 3), ('[laughter]', 4), ('ZHE2', 2)])
def test_manual_delivery_rejects_boundaries_inside_native_controls(control, cut):
    text = 'Say ' + control + ' now.'
    at = 4 + cut
    with pytest.raises(ValueError, match='native speech control'):
        PlanRequest(text=text,profile_id='voice',mode='manual',segments=[{'text':text[:at]}, {'text':text[at:]}])


def test_timeline_blocks_cannot_slice_a_pronunciation_override():
    text = 'Say [B EY1 S] now.'
    with pytest.raises(ValueError, match='native speech control'):
        ExpressiveTimelineRequest(text=text,profile_id='voice',blocks=[{'id':'a','text':'Say [B '}, {'id':'b','text':'EY1 S] now.'}])
