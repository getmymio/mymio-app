"""Repair handoff and bounded repeat-cache checks without loading an LLM."""
import asyncio
from copy import deepcopy
import gc
import json
import os
import re
from types import SimpleNamespace
import weakref

import pytest

from mymio_heart import chat, donation_analysis as analysis
from mymio_heart.donation_repair_schema import valid_word_results
from mymio_heart.native_controls import NONVERBAL_TAGS, control_strings
from mymio_heart.sandbox import PrivateStore
from mymio_heart.storage import Store


def preferences(**changes):
    return analysis.AnalysisSettings(enabled=True, repair_spaces=True, repair_diacritics=True,
                                     **changes).model_dump()


@pytest.fixture
def repair_model(tmp_path, monkeypatch):
    owner = Store(tmp_path / 'workspace')
    entry = deepcopy(chat._entry('qwen3-0.6b-q8'))
    path = chat._model_path(owner, entry)
    path.parent.mkdir(parents=True)
    path.write_bytes(b'GGUF repair fixture, never loaded')
    state = SimpleNamespace(owner=owner, entry=entry, path=path, calls=[], answer=lambda text: text,
                            answer_words=None, finish_reason='stop')

    async def infer(store, messages, mode, max_tokens, temperature, timeout):
        state.calls.append({'messages': deepcopy(messages), 'mode': mode, 'max_tokens': max_tokens,
                            'temperature': temperature, 'timeout': timeout,
                            'selection': deepcopy(chat._inference_selection.get())})
        words = json.loads(messages[-1]['content'])['words']
        candidate = state.answer_words(words) if state.answer_words else [state.answer(word) for word in words]
        return {'text': json.dumps({'words': candidate}, ensure_ascii=False),
                'finish_reason': state.finish_reason, 'device': 'cpu'}

    monkeypatch.setattr(analysis, '_selected_model', lambda store, value, language: entry)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'test-runtime'))
    monkeypatch.setattr(chat, '_infer', infer)
    return state


def run(state, text='dziekuje za pomoc!', *, store=None, language='pl', value=None, emotes=None):
    return asyncio.run(analysis.analyse_text(store or state.owner, text, language,
        settings_override=value or preferences(), emotes={} if emotes is None else emotes))


@pytest.mark.parametrize('language,source,target,edits', [
    ('de', '[q] Grussean @Grossmann! KEKW', '[q] Grüße an @Grossmann! KEKW', {'Grussean': 'Grüße an'}),
    ('fr', 'Mon  coeur [laughter] @Coeur!', 'Mon  cœur [laughter] @Coeur!', {'coeur': 'cœur'}),
])
def test_locale_digraphs_survive_grammar_validation_and_cache(repair_model, language, source, target, edits):
    repair_model.answer = lambda word: edits.get(word, word)
    assert run(repair_model, source, language=language)['repaired_text'] == target
    repeated = run(repair_model, source, language=language)
    assert repeated['repaired_text'] == target and repeated['repair']['reused']
    assert not analysis.valid_repair(source, target, preferences(), language='en')
    assert not analysis.valid_repair(source, target.replace('@Grossmann', '@Großmann').replace('@Coeur', '@Cœur'), preferences(), language=language)
    assert not analysis.valid_repair(source, target, {**preferences(), 'repair_diacritics':False}, language=language)


def test_complete_multi_clause_repair_preserves_faces_emoji_and_emotes(repair_model):
    source = 'Czescwszystkim! Dziekujeza superstream :) ❤️ KEKW'
    repair_model.answer = lambda text: text.replace('Czescwszystkim', 'Cześć wszystkim').replace(
        'Dziekujeza', 'Dziękuję za').replace('superstream', 'super stream')
    result = run(repair_model, source)
    assert result['original_text'] == source
    assert result['repaired_text'] == 'Cześć wszystkim! Dziękuję za super stream :) ❤️ KEKW'
    assert result['repair']['applied'] and not result['repair']['reused']
    assert result['repair']['timings']['llm_seconds'] >= 0
    request = repair_model.calls[0]
    sent = json.loads(request['messages'][-1]['content'])['words']
    assert sent == ['Czescwszystkim', 'Dziekujeza', 'superstream']
    assert request['mode'] == 'donation-repair' and request['temperature'] == 0
    assert 96 <= request['max_tokens'] < 512


@pytest.mark.parametrize('language', analysis.LANGUAGES)
@pytest.mark.parametrize('accents,spaces', [(True, False), (False, True), (True, True)])
def test_both_localized_examples_obey_the_requested_edits(repair_model, language, accents, spaces):
    value = analysis.AnalysisSettings(enabled=True, repair_spaces=spaces, repair_diacritics=accents).model_dump()
    run(repair_model, language=language, value=value)
    messages = repair_model.calls[0]['messages']
    assert len(messages) == 6
    for index in (1, 3):
        before, after = json.loads(messages[index]['content']), json.loads(messages[index + 1]['content'])
        assert before['language'] == language
        assert valid_word_results(before, after)
        if spaces:
            assert sum(word.count(' ') for word in after['words']) >= 2
    assert ('Sprawdź końcówki wszystkich słów' if language == 'pl' else
            'Check ALL items and ALL missing boundaries') in messages[0]['content']


def test_polish_task_instructions_distinguish_missing_accents_from_copying(repair_model):
    repair_model.answer = lambda word: word.replace('Czesc', 'Cześć')
    assert run(repair_model, 'Czesc wszystkim!')['repaired_text'] == 'Cześć wszystkim!'
    prompt = repair_model.calls[0]['messages'][0]['content']
    assert 'Przywróć poprawną polską pisownię' in prompt
    assert 'ą, ć, ę, ł, ń, ó, ś, ź, ż' in prompt
    assert 'Nie zmieniaj poprawnego słowa na inne znaczenie' in prompt
    # Generic examples remain held out from the reported greeting: no hardcoded
    # Czesc→Cześć replacement or new dictionary can bypass model validation.
    assert all('Czesc' not in message['content'] and 'Cześć' not in message['content']
               for message in repair_model.calls[0]['messages'][:-1])


@pytest.mark.parametrize('accents,spaces', [(True, False), (False, True)])
def test_polish_prompt_explicitly_keeps_disabled_repair_kinds_off(repair_model, accents, spaces):
    run(repair_model, value=analysis.AnalysisSettings(enabled=True, repair_diacritics=accents,
                                                    repair_spaces=spaces).model_dump())
    prompt = repair_model.calls[0]['messages'][0]['content']
    assert ('Dodawanie polskich znaków jest wyłączone' in prompt) is (not accents)
    assert ('Rozdzielanie zlepionych wyrazów jest wyłączone' in prompt) is (not spaces)


def test_prompt_revision_does_not_reuse_previous_identity_edits(repair_model, monkeypatch):
    source = 'Czesc wszystkim!'
    run(repair_model, source)
    repair_model.answer = lambda word: word.replace('Czesc', 'Cześć')
    monkeypatch.setattr(analysis, '_REPAIR_PROMPT_VERSION', analysis._REPAIR_PROMPT_VERSION + 1)
    assert run(repair_model, source)['repaired_text'] == 'Cześć wszystkim!'
    assert len(repair_model.calls) == 2


def test_all_native_tags_phones_pinyin_and_other_tokens_are_opaque(repair_model):
    controls = ' '.join(NONVERBAL_TAGS) + ' [B EY1 S] MA3'
    source = '[q] ' + controls + ' dziekujeza pomoc! https://example.org/laska @laska 123.45 KEKW :) 👨‍👩‍👧‍👦'
    repair_model.answer = lambda text: text.replace('dziekujeza', 'dziękuję za')
    result = run(repair_model, source)
    assert result['repair']['applied']
    assert control_strings(result['repaired_text']) == control_strings(source)
    sent = json.loads(repair_model.calls[0]['messages'][-1]['content'])['words']
    assert sent == ['dziekujeza', 'pomoc']
    assert all(tag not in sent for tag in NONVERBAL_TAGS)
    assert all(item not in sent for item in ('[q]', '[B EY1 S]', 'MA3', 'https://', '@laska', '123.45', 'KEKW', ':)', '👨‍👩‍👧‍👦'))


@pytest.mark.parametrize('change', ['drop', 'duplicate', 'reorder', 'delete_letter'])
def test_invalid_word_count_order_or_letters_reject_the_entire_suggestion(repair_model, change):
    def answer(words):
        if change == 'drop':
            return words[:-1]
        if change == 'duplicate':
            return words + [words[0]]
        if change == 'reorder':
            return words[::-1]
        return [words[0][1:], *words[1:]]

    repair_model.answer_words = answer
    source = '[sigh] dziekuje za pomoc ❤️ KEKW'
    assert run(repair_model, source)['repaired_text'] == source
    assert run(repair_model, source)['repair']['applied'] is False
    assert len(repair_model.calls) == 2


@pytest.mark.parametrize('source,target', [
    ('café', 'cafe'), ('café', 'cafè'), ('żółw', 'zolw'),
    ('[sigh] dziekuje', '[ sigh ] dziękuję'),
    ('[question-ah] dziekuje', '[question- ah] dziękuję'),
    ('[B EY1 S] dziekuje', '[B E Y1 S] dziękuję'),
    ('MA3 dziekuje', 'MA 3 dziękuję'), ('❤️ dziekuje', '❤ ️ dziękuję'),
    ('👨‍👩‍👧‍👦 dziekuje', '👨‍ 👩‍👧‍👦 dziękuję'), (':) dziekuje', ': ) dziękuję'),
    ('hello  world', 'hello world'), ('hello\nworld', 'hello world'),
    ('grosse', 'große'), ('Straße', 'Strasse'),
    ('https://example.org/cafe\u0301 dziekuje', 'https://example.org/café dziękuję'),
])
def test_guard_rejects_existing_accent_loss_protected_splits_and_content_changes(source, target):
    assert not analysis.valid_repair(source, target, preferences())


def test_word_reconstruction_keeps_original_case_and_whitespace(repair_model):
    repair_model.answer = lambda text: text.replace('dobrywieczor', 'dobry wieczór')
    source = '  dobrywieczor\n\nwszystkim!  '
    result = run(repair_model, source)
    assert result['repaired_text'] == '  dobry wieczór\n\nwszystkim!  '
    assert result['repair']['applied']


@pytest.mark.parametrize('answer', ['I changed the whole donation.', None, 123])
def test_content_rewrites_and_nontext_outputs_are_never_cached(repair_model, answer):
    repair_model.answer = lambda text: answer
    first, repeated = run(repair_model), run(repair_model)
    assert not first['repair']['applied'] and not repeated['repair'].get('reused')
    assert len(repair_model.calls) == 2
    with analysis._repair_cache_lock:
        assert not analysis._repair_cache.get(repair_model.owner)


def test_token_exhaustion_cannot_cache_even_an_otherwise_valid_string(repair_model):
    repair_model.finish_reason = 'length'
    first, repeated = run(repair_model), run(repair_model)
    assert not first['repair']['applied'] and not repeated['repair']['applied']
    assert len(repair_model.calls) == 2


def test_marker_prefix_collision_cannot_rewrite_user_placeholder_text(repair_model):
    source = '__KEEP0__ dziekujeza pomoc :)'
    repair_model.answer = lambda text: text.replace('dziekujeza', 'dziękuję za')
    result = run(repair_model, source)
    assert result['repaired_text'] == '__KEEP0__ dziękuję za pomoc :)'
    assert json.loads(repair_model.calls[0]['messages'][-1]['content'])['words'] == ['dziekujeza', 'pomoc']


def test_repeated_private_snapshots_reuse_only_a_validated_repair(repair_model):
    repair_model.answer = lambda text: text.replace('dziekuje', 'dziękuję')
    first = run(repair_model, store=PrivateStore(repair_model.owner))
    repeated = run(repair_model, store=PrivateStore(PrivateStore(repair_model.owner)))
    assert first['repaired_text'] == repeated['repaired_text'] == 'dziękuję za pomoc!'
    assert repeated['repair']['reused'] is True and repeated['repair']['timings']['llm_seconds'] == 0
    assert len(repair_model.calls) == 1
    first['repair']['timings']['total_seconds'] = 999
    repeated['changes'][0]['after'] = 'modified result'
    assert run(repair_model)['changes'][0]['after'] == 'dziękuję za pomoc!'
    assert run(repair_model)['repair']['timings']['total_seconds'] != 999


@pytest.mark.parametrize('change', ['settings', 'diacritics', 'language', 'emotes', 'word_order', 'word_text'])
def test_repair_cache_keeps_private_settings_languages_and_emote_recognition_separate(repair_model, change):
    source = 'Kekw dziekuje za pomoc!'
    run(repair_model, source, store=PrivateStore(repair_model.owner))
    value, language, emotes = preferences(), 'pl', {}
    if change == 'settings':
        value['repair_spaces'] = False
    elif change == 'diacritics':
        value['repair_diacritics'] = False
    elif change == 'language':
        language = 'en'
    elif change == 'word_order':
        source = 'Kekw pomoc za dziekuje!'
    elif change == 'word_text':
        source = 'Kekw dziekuje za wsparcie!'
    else:
        emotes = {'Kekw': {'name': 'Kekw'}}
    result = run(repair_model, source, store=PrivateStore(repair_model.owner), value=value, language=language, emotes=emotes)
    assert not result['repair']['reused'] and len(repair_model.calls) == 2


@pytest.mark.parametrize('change', ['express_reactions', 'emoji', 'punctuation', 'timeout', 'replacement', 'pronunciation'])
def test_downstream_reading_changes_reuse_validated_repair_without_caching_the_reading(repair_model, change):
    source = 'dziekuje za pomoc! 🙂 KEKW'
    repair_model.answer = lambda text: text.replace('dziekuje', 'dziękuję')
    initial = preferences(seven_tv_mode='speak', seven_tv_pronunciations={'KEKW': 'pierwszy śmiech'})
    first = run(repair_model, source, store=PrivateStore(repair_model.owner), value=initial)
    updated = deepcopy(initial)
    if change == 'express_reactions':
        updated['express_reactions'] = True
    elif change == 'emoji':
        updated['emoji_mode'] = 'speak'
    elif change == 'punctuation':
        updated['punctuation_mode'] = 'skip'
    elif change == 'timeout':
        updated['timeout_seconds'] = 6
    elif change == 'replacement':
        updated['replacements'] = [{'find': 'pomoc', 'replace': 'wsparcie'}]
    else:
        updated['seven_tv_pronunciations']['KEKW'] = 'inny śmiech'
    repeated = run(repair_model, source, store=PrivateStore(repair_model.owner), value=updated)
    assert repeated['repair']['reused'] is True and len(repair_model.calls) == 1
    assert repeated['repaired_text'] == first['repaired_text'] == 'dziękuję za pomoc! 🙂 KEKW'
    if change == 'replacement':
        assert 'wsparcie' in repeated['spoken_text'] and 'wsparcie' not in first['spoken_text']
    elif change == 'pronunciation':
        assert 'inny śmiech' in repeated['spoken_text'] and 'pierwszy śmiech' in first['spoken_text']


@pytest.mark.parametrize('change', ['edited', 'replaced', 'revision', 'missing'])
def test_same_model_id_does_not_reuse_a_stale_file_identity(repair_model, change):
    run(repair_model)
    if change == 'edited':
        repair_model.path.write_bytes(b'GGUF changed model fixture, different size')
    elif change == 'replaced':
        old = repair_model.path.stat()
        replacement = repair_model.path.with_suffix('.replacement')
        replacement.write_bytes(repair_model.path.read_bytes())
        os.utime(replacement, ns=(old.st_atime_ns, old.st_mtime_ns))
        replacement.replace(repair_model.path)
        assert (repair_model.path.stat().st_ino, repair_model.path.stat().st_ctime_ns) != (old.st_ino, old.st_ctime_ns)
    elif change == 'revision':
        repair_model.entry['revision'] = 'new-test-revision'
    else:
        repair_model.path.unlink()
    assert not run(repair_model)['repair']['reused'] and len(repair_model.calls) == 2
    if change == 'missing':
        assert not run(repair_model)['repair']['reused'] and len(repair_model.calls) == 3


def test_repair_cache_rechecks_file_identity_after_inference(repair_model):
    def replace_while_running(text):
        repair_model.path.write_bytes(b'GGUF replaced during mocked inference')
        return text

    repair_model.answer = replace_while_running
    assert run(repair_model)['repair']['available']
    with analysis._repair_cache_lock:
        assert not analysis._repair_cache.get(repair_model.owner)


def test_separate_workspaces_do_not_share_repairs(repair_model, tmp_path):
    second = Store(tmp_path / 'other-workspace')
    path = chat._model_path(second, repair_model.entry)
    path.parent.mkdir(parents=True)
    path.write_bytes(repair_model.path.read_bytes())
    run(repair_model)
    assert not run(repair_model, store=PrivateStore(second))['repair']['reused']
    assert len(repair_model.calls) == 2


def test_repeat_cache_is_bounded_and_does_not_keep_its_owner_alive(repair_model, tmp_path):
    for index in range(65):
        run(repair_model, f'dziekuje za pomoc {chr(97 + index // 26)}{chr(97 + index % 26)}!')
    with analysis._repair_cache_lock:
        assert len(analysis._repair_cache[repair_model.owner]) == 64
    assert run(repair_model, 'dziekuje za pomoc cm!')['repair']['reused']
    assert not run(repair_model, 'dziekuje za pomoc aa!')['repair']['reused']
    assert len(repair_model.calls) == 66

    def temporary_owner():
        owner = Store(tmp_path / 'temporary-workspace')
        path = chat._model_path(owner, repair_model.entry)
        path.parent.mkdir(parents=True)
        path.write_bytes(b'GGUF temporary local fixture')
        run(repair_model, store=PrivateStore(owner))
        return weakref.ref(owner)

    reference = temporary_owner()
    gc.collect()
    assert reference() is None


def test_runtime_and_model_readiness_are_checked_before_cache_reuse(repair_model, monkeypatch):
    run(repair_model)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (False, None))
    result = run(repair_model)
    assert not result['repair']['available'] and result['repaired_text'] == result['original_text']
    assert len(repair_model.calls) == 1


def test_cancelled_repair_never_populates_cache_and_restores_selection(repair_model):
    before = chat._inference_selection.get()

    def cancel(text):
        raise asyncio.CancelledError()

    repair_model.answer = cancel
    with pytest.raises(asyncio.CancelledError):
        run(repair_model)
    assert chat._inference_selection.get() == before
    with analysis._repair_cache_lock:
        assert not analysis._repair_cache.get(repair_model.owner)


@pytest.mark.parametrize('source', ['a ' * 65, 'a' * 81])
def test_word_limits_keep_original_with_explicit_reason_before_inference(repair_model, source):
    result = run(repair_model, source)
    assert result['repaired_text'] == source and not result['repair']['applied']
    assert '64 editable words of 80 letters' in result['repair']['reason']
    assert repair_model.calls == []


def test_only_protected_tokens_need_no_word_model_request(repair_model):
    source = '[q] [laughter] [B EY1 S] MA3 @laska https://example.org/laska 123 KEKW :) ❤️'
    result = run(repair_model, source)
    assert result['repaired_text'] == source and not result['repair']['applied']
    assert result['repair']['timings']['llm_seconds'] == 0
    assert repair_model.calls == []


@pytest.mark.parametrize('candidate,expected', [
    ('c z a c i e', 'czacie'), ('Dzień Dobry c z a c i e', 'Dzień Dobry czacie'),
    ('N A S A', 'NASA'), ('Ż Ó Ł W', 'ŻÓŁW'), ('å ä ö', 'åäö'), ('q\u0301 r s', 'q\u0301rs'),
    ('a b c słowo d e f', 'abc słowo def'),
    ('mama w domu', 'mama w domu'), ('I am here', 'I am here'),
    ('a to i tam', 'a to i tam'), ('a i', 'a i'), ('ab c', 'ab c'),
])
def test_single_letter_runs_are_rejoined_without_touching_normal_word_groups(candidate, expected):
    assert analysis._rejoin_spelled_letters(candidate) == expected


def test_spelling_artifact_cleanup_stays_inside_its_source_word(repair_model):
    source = '[sigh] DzienDobryczacie! c z a c i e :) ❤️ KEKW https://example.org/c/z/a'
    repair_model.answer = lambda word: 'Dzień Dobry c z a c i e' if word == 'DzienDobryczacie' else word
    result = run(repair_model, source)
    assert result['repaired_text'] == '[sigh] Dzień Dobry czacie! c z a c i e :) ❤️ KEKW https://example.org/c/z/a'
    assert analysis.valid_repair(source, result['repaired_text'], preferences())
    assert result['repair']['applied'] and not result['repair']['reused']
    assert run(repair_model, source)['repaired_text'] == result['repaired_text']
    assert len(repair_model.calls) == 1


def test_legitimate_new_function_word_boundaries_are_kept(repair_model):
    source = 'mamawdomu!'
    repair_model.answer = lambda word: 'mama w domu'
    assert run(repair_model, source)['repaired_text'] == 'mama w domu!'


def test_identical_word_requests_reuse_edits_without_leaking_prior_protected_source(repair_model):
    repair_model.answer = lambda word: word.replace('Czescwszystkim', 'Cześć wszystkim').replace(
        'Dziekujeza', 'Dziękuję za').replace('superstream', 'super stream')
    first_source = '[q] [sigh] Czescwszystkim! Dziekujeza superstream :) ❤️ KEKW https://first.example/a @first 123'
    second_source = '[f] [laughter] Czescwszystkim?\nDziekujeza\tsuperstream :D 🔥 OMEGALUL https://other.example/b @other 987.50'
    first = run(repair_model, first_source, store=PrivateStore(repair_model.owner))
    second = run(repair_model, second_source, store=PrivateStore(repair_model.owner))
    assert first['repair']['applied'] and second['repair']['reused'] and len(repair_model.calls) == 1
    assert second['repaired_text'] == '[f] [laughter] Cześć wszystkim?\nDziękuję za\tsuper stream :D 🔥 OMEGALUL https://other.example/b @other 987.50'
    assert second['original_text'] == second_source
    assert analysis.valid_repair(second_source, second['repaired_text'], preferences())
    with analysis._repair_cache_lock:
        entry = next(iter(analysis._repair_cache[repair_model.owner].values()))
        assert entry == {'words': ('Cześć wszystkim', 'Dziękuję za', 'super stream')}
