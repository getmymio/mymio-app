"""The complete native sound-tag vocabulary stays exact and indivisible."""
import ast
import importlib.util
from pathlib import Path
import re

import pytest

from mymio_heart.delivery_groups import split_groups
from mymio_heart.engine import streaming_chunks
from mymio_heart.native_controls import (NONVERBAL, NONVERBAL_NAMES, NONVERBAL_TAGS,
    check_boundaries, control_strings, mask_controls, protected_spans)


EXPECTED_NAMES = ('laughter', 'sigh', 'confirmation-en', 'question-en', 'question-ah',
    'question-oh', 'question-ei', 'question-yi', 'surprise-ah', 'surprise-oh',
    'surprise-wa', 'surprise-yo', 'dissatisfaction-hnn')


def test_registry_has_exactly_the_documented_ordered_native_sound_tags():
    assert NONVERBAL_NAMES == EXPECTED_NAMES
    assert NONVERBAL_TAGS == tuple(f'[{name}]' for name in EXPECTED_NAMES)
    assert NONVERBAL == frozenset(EXPECTED_NAMES)
    assert len(NONVERBAL_TAGS) == len(set(NONVERBAL_TAGS)) == 13


@pytest.mark.parametrize('tag', NONVERBAL_TAGS)
def test_every_native_sound_tag_has_an_exact_protected_span_and_boundary(tag):
    text = 'Dziękuję! ' + tag + ' Co słychać?'
    start, end = len('Dziękuję! '), len('Dziękuję! ') + len(tag)
    assert protected_spans(text) == [(start, end)]
    assert control_strings(text) == (tag,)
    assert mask_controls(text) == text[:start] + 'x' * len(tag) + text[end:]
    check_boundaries(text, (start, end))
    for at in range(start + 1, end):
        with pytest.raises(ValueError, match='native speech control'):
            check_boundaries(text, (at,))


@pytest.mark.parametrize('tag', NONVERBAL_TAGS)
def test_all_native_tags_survive_phrase_groups_and_streaming_byte_boundaries(tag):
    text = 'ą ' * 96 + tag + ' Słychać każdy wyraz, a potem kolejne zdanie. ' * 12
    groups = split_groups(text, 24)
    assert ''.join(group['text'] for group in groups) == text
    check_boundaries(text, (group['end_char'] for group in groups))
    assert sum(tag in group['text'] for group in groups) == 1
    chunks = streaming_chunks(text, 300)
    assert ''.join(chunks) == text
    assert sum(tag in chunk for chunk in chunks) == 1
    assert all(len(chunk.encode('utf-8')) <= 300 for chunk in chunks)
    assert streaming_chunks(tag, 300) == [tag]


@pytest.mark.parametrize('text', ['[happy]', '[sad]', '[angry]', '[excited]', '[giggle]',
    '[laugh]', '[breath]', '[cough]', '[Laughter]', '[SIGH]', '[ sigh]', '[sigh ]',
    '[question en]', '[question-éń]', '[q]', '[f]', '[LUL]', '[ordinary note]'])
def test_emotion_labels_action_tags_and_unknown_brackets_are_not_native_sounds(text):
    assert not protected_spans(text)
    assert control_strings(text) == ()
    assert mask_controls(text) == text


def test_native_control_strings_include_complete_phonemes_and_pinyin_once_in_order():
    text = '[q] To [HH AH0 L OW1] oraz ZHE2 [sigh] [sigh], [B EY1 S] i TONE2. [happy]'
    assert control_strings(text) == ('[HH AH0 L OW1]', 'ZHE2', '[sigh]', '[sigh]', '[B EY1 S]', 'TONE2')


@pytest.mark.parametrize(('original', 'changed'), [
    ('A [sigh] B', 'A [si gh] B'),
    ('A [question-en] B', 'A [question-éń] B'),
    ('A [B EY1 S] B', 'A [B EY1  S] B'),
    ('A ZHE2 B', 'A ZHE 2 B'),
    ('[sigh] [laughter]', '[laughter] [sigh]'),
    ('[sigh] [sigh]', '[sigh]'),
    ('A [happy] B', 'A [sigh] B'),
])
def test_exact_control_sequence_detects_mutations_insertion_removal_and_reordering(original, changed):
    assert control_strings(original) != control_strings(changed)


def test_unrelated_repairs_around_controls_keep_the_exact_native_sequence():
    assert control_strings('dziekujeza [sigh] pomoc [B EY1 S] ZHE2') == control_strings(
        'dziękuję za [sigh] pomoc [B EY1 S] ZHE2')


def test_registry_matches_the_actually_installed_native_recognition_pattern():
    installed = importlib.util.find_spec('omnivoice')
    if installed is None or not installed.origin:
        pytest.skip('The optional native speech runtime is not installed.')
    source = Path(installed.origin).parent / 'models' / 'omnivoice.py'
    tree = ast.parse(source.read_text(encoding='utf-8'))
    assignment = next(node for node in tree.body if isinstance(node, ast.Assign)
        and any(isinstance(target, ast.Name) and target.id == '_NONVERBAL_PATTERN' for target in node.targets))
    pattern = re.compile(ast.literal_eval(assignment.value.args[0]))
    assert tuple(pattern.findall(' '.join(NONVERBAL_TAGS))) == NONVERBAL_NAMES
    assert not pattern.search('[happy] [q] [Laughter] [question en]')
