"""Speech span planning preserves the text without wasted punctuation renders."""
import random
import unicodedata

import pytest

from mymio_heart.engine import streaming_chunks, fluent_streaming_chunks


@pytest.mark.parametrize(('text', 'expected'), [
    ('Poczekaj... Naprawdę?! Tak!', ['Poczekaj... ', 'Naprawdę?! ', 'Tak!']),
    ('To kosztuje 3.14 euro. Dziękuję!', ['To kosztuje 3.14 euro. ', 'Dziękuję!']),
    ('Strona https://example.com?q=co?!&x=3.14 ma plik test.wav. Gotowe!',
     ['Strona https://example.com?q=co?!&x=3.14 ma plik test.wav. ', 'Gotowe!']),
    ('dr. Kowalski i prof. Nowak. Następny!', ['dr. Kowalski i prof. Nowak. ', 'Następny!']),
    ('To np. wersja 1.2.3, a nie adres mail@example.com. Tak.',
     ['To np. wersja 1.2.3, a nie adres mail@example.com. ', 'Tak.']),
    ('Mr. Smith, Mme. Dupont, Sig.ra Rossi i bl.a. Anna. Koniec.',
     ['Mr. Smith, Mme. Dupont, Sig.ra Rossi i bl.a. Anna. ', 'Koniec.']),
    ('J. Kowalski czyta. Dobrze!', ['J. Kowalski czyta. ', 'Dobrze!']),
    ('„Co?!”  Tak…\n\nWiem.', ['„Co?!”  ', 'Tak…\n\n', 'Wiem.']),
    ('  !?\nDziękuję! \n...', ['  !?\nDziękuję! \n...']),
    ('Słuchaj!Bez spacji?Tak!', ['Słuchaj!', 'Bez spacji?', 'Tak!']),
])
def test_sentence_boundaries_keep_punctuation_and_spoken_tokens_together(text, expected):
    assert streaming_chunks(text, 300) == expected
    assert ''.join(expected) == text


def test_polish_punctuation_message_uses_three_spans_instead_of_six():
    text = 'Poczekaj... Naprawdę?! Tak!'
    chunks = streaming_chunks(text, 300)
    assert len(chunks) == 3
    assert all(any(char.isalpha() for char in chunk) for chunk in chunks)


@pytest.mark.parametrize('text', [
    'zażółćgęśląjaźń' * 35,
    '🙂🚀🦉' * 90,
    '  Zażółć gęślą jaźń!\n\t' * 24,
    'ą ' * 95 + '[B EY1 S] guitar. ' + 'dziękuję ' * 90,
    'långsamma ord [laughter] ZHE2 och crème brûlée! ' * 20,
])
@pytest.mark.parametrize('limit', [64, 100, 300])
def test_byte_splitting_retains_exact_unicode_and_whitespace(text, limit):
    chunks = streaming_chunks(text, limit)
    assert ''.join(chunks) == text
    assert all(0 < len(chunk.encode('utf-8')) <= limit for chunk in chunks)
    assert all(chunk.strip() for chunk in chunks)
    for control in ('[B EY1 S]', '[laughter]', 'ZHE2'):
        if control in text:
            assert any(control in chunk for chunk in chunks)


def test_long_word_cut_never_inserts_a_space_or_loses_terminal_punctuation():
    text = 'ą' * 150 + '?!'
    chunks = streaming_chunks(text, 300)
    assert ''.join(chunks) == text
    assert all(len(chunk.encode('utf-8')) <= 300 for chunk in chunks)
    assert all('ą' in chunk for chunk in chunks)


def test_streaming_properties_on_deterministic_multilingual_messages():
    randomizer = random.Random(834921)
    vocabulary = ['Dziękuję', 'żółw', 'schön', 'cœur', 'blå', 'ciao', 'España',
                  '[laughter]', '[B EY1 S]', '🙂', '3.14', 'https://example.com?q=co?!']
    separators = [' ', '  ', '\t', ', ', '... ', '?! ', '\n', '\n\n']
    for _ in range(240):
        text = ''.join(randomizer.choice(vocabulary) + randomizer.choice(separators)
                       for _ in range(randomizer.randint(3, 35))) + 'Koniec.'
        limit = randomizer.choice((64, 100, 150, 300))
        chunks = streaming_chunks(text, limit)
        assert ''.join(chunks) == text
        assert all(0 < len(chunk.encode('utf-8')) <= limit for chunk in chunks)
        assert all(any(not char.isspace() and not unicodedata.category(char).startswith('P')
                       for char in chunk) for chunk in chunks)
        assert text.count('[laughter]') == sum(chunk.count('[laughter]') for chunk in chunks)
        assert text.count('[B EY1 S]') == sum(chunk.count('[B EY1 S]') for chunk in chunks)


@pytest.mark.parametrize('text', ['...?!', '!!!\n...', 'a' + ' ' * 301, ' ' * 301 + 'a', 'a' + '.' * 301])
def test_unusable_punctuation_or_whitespace_fails_before_native_generation(text):
    with pytest.raises(ValueError, match='spoken words|Whitespace or punctuation'):
        streaming_chunks(text, 300)


def test_oversized_native_control_has_a_clear_error():
    with pytest.raises(ValueError, match='pronunciation tag exceeds'):
        streaming_chunks('[' + 'B EY1 S ' * 50 + ']', 300)


@pytest.mark.parametrize('limit', [True, False, 0, 3, 3.5, None])
def test_invalid_limits_fail_without_a_loop(limit):
    with pytest.raises(ValueError, match='UTF-8'):
        streaming_chunks('🙂', limit)


def test_empty_input_has_no_native_spans():
    assert streaming_chunks(' \n\t', 300) == []


def test_live_packs_short_sentences_but_keeps_paragraphs_and_native_reactions():
    text = 'Naprawdę? Tak! [laughter] To świetna wiadomość.\nDalsza część.'
    assert fluent_streaming_chunks(text) == [
        'Naprawdę? Tak! [laughter] To świetna wiadomość.\n', 'Dalsza część.']


def test_live_first_passage_has_smaller_packing_budget_and_exact_unicode():
    sentence = 'Dziękuję za obecność i świetną zabawę! '
    text = sentence * 24 + '[laughter] Do zobaczenia!'
    chunks = fluent_streaming_chunks(text)
    assert ''.join(chunks) == text
    assert len(chunks) > 2
    assert len(chunks[0].encode('utf-8')) <= 180
    assert all(len(chunk.encode('utf-8')) <= 300 for chunk in chunks)
    assert any('[laughter] Do zobaczenia!' in chunk for chunk in chunks)
