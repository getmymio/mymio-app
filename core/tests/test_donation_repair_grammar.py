import importlib.util
import json
from pathlib import Path
import re

import pytest

from mymio_heart import chat_worker
from mymio_heart.donation_repair_schema import (
    repair_schema, repair_schema_for_messages, repair_words_request, valid_word_results, word_pattern)
from test_chat_runtime import fake_library, worker_payload


def test_worker_uses_bounded_repair_grammar_without_changing_reply_grammar():
    worker = chat_worker.Worker()
    worker.library, models, schemas, _ = fake_library('{"text":"dziękuję za wsparcie"}')
    try:
        result = worker.run(worker_payload(mode="donation-repair"))
        assert result["text"] == '{"text":"dziękuję za wsparcie"}'
        assert schemas == [repair_schema()]
        assert models[0].calls[0]["grammar"] == "fixture grammar"
        assert "maxLength" not in schemas[0]["properties"]["text"]
        assert schemas[0]["additionalProperties"] is False
        worker.run(worker_payload(mode="reply"))
        assert models[0].calls[1]["grammar"] is None
    finally:
        worker.close()


def messages(words=None, **changes):
    request = {'language': 'pl', 'words': words or ['Czescwszystkim', 'Dziekujeza', 'superstream'],
               'repair_spaces': True, 'repair_diacritics': True, **changes}
    return [{'role': 'user', 'content': json.dumps(request, ensure_ascii=False)}]


def test_worker_uses_fixed_count_per_word_edit_lattice_for_structured_requests():
    worker = chat_worker.Worker()
    worker.library, models, schemas, _ = fake_library('{"words":["Cześć wszystkim","Dziękuję za","super stream"]}')
    payload = worker_payload(mode='donation-repair')
    payload['messages'] = messages()
    try:
        worker.run(payload)
        assert schemas == [repair_schema_for_messages(payload['messages'])]
        words = schemas[0]['properties']['words']
        assert words['minItems'] == words['maxItems'] == len(words['prefixItems']) == 3
        assert words['items'] is False
        assert all(item['pattern'].startswith('^') and item['pattern'].endswith('$') for item in words['prefixItems'])
        assert models[0].calls[0]['grammar'] == 'fixture grammar'
    finally:
        worker.close()


@pytest.mark.parametrize('text', ['old plain request', '{"text":"original","language":"pl"}'])
def test_absent_word_metadata_preserves_legacy_json_grammar(text):
    assert repair_schema_for_messages([{'role': 'user', 'content': text}]) == repair_schema()


@pytest.mark.parametrize('changes', [
    {'words': []}, {'words': ['a'] * 65}, {'words': ['a' * 81]}, {'words': ['x"y']},
    {'words': ['a\\b']}, {'words': ['a b']}, {'words': ['a\nb']}, {'words': ['word1']},
    {'language': 'hi'}, {'language': []}, {'repair_spaces': 1}, {'repair_diacritics': 'yes'},
])
def test_present_but_invalid_word_metadata_never_downgrades_to_unconstrained_text(changes):
    data = {'language': 'pl', 'words': ['slowo'], 'repair_spaces': True, 'repair_diacritics': True, **changes}
    with pytest.raises(ValueError):
        repair_schema_for_messages([{'role': 'user', 'content': json.dumps(data)}])


@pytest.mark.parametrize('language,source,expected', [
    ('en', 'thankyouall', 'thank you all'), ('pl', 'Dziekujeza', 'Dziękuję za'),
    ('de', 'furdeine', 'für deine'), ('fr', 'Tresbonne', 'Très bonne'),
    ('it', 'Ciaoatutti', 'Ciao a tutti'), ('sv', 'Viarhar', 'Vi är här'),
    ('es', 'Quealegria', 'Qué alegría'),
])
def test_language_patterns_allow_only_requested_accents_and_spaces(language, source, expected):
    assert re.fullmatch(word_pattern(source, language, True, True), expected)
    assert not re.fullmatch(word_pattern(source, language, False, True), expected)
    if source.replace(' ', '') != expected.replace(' ', ''):
        assert not re.fullmatch(word_pattern(source, language, True, False), expected)


@pytest.mark.parametrize('result', [
    {'words': ['Ciao tutti']}, {'words': ['Ciao a tutti!']}, {'words': ['ciao a tutti']},
    {'words': ['Ciao a tutti', 'extra']}, {'words': []}, {'words': [None]},
    {'words': ['Ciao a tutti'], 'extra': True}, {'text': 'Ciao a tutti'},
])
def test_exact_count_case_and_letter_guard_blocks_the_observed_italian_deletion(result):
    request = repair_words_request(messages(['Ciaoatutti'], language='it'))
    assert valid_word_results(request, {'words': ['Ciao a tutti']})
    assert not valid_word_results(request, result)


def test_existing_accents_and_combining_marks_remain_exact():
    assert not re.fullmatch(word_pattern('café', 'fr', True, True), 'cafe')
    assert not re.fullmatch(word_pattern('café', 'fr', True, True), 'cafè')
    assert re.fullmatch(word_pattern('q\u0301b', 'pl', True, True), 'q\u0301 b')
    assert not re.fullmatch(word_pattern('q\u0301b', 'pl', True, True), 'q \u0301b')


def test_installed_schema_converter_builds_the_lattice_without_loading_native_weights():
    # Load the pure-Python converter file directly. Importing llama_cpp itself
    # initializes a native DLL; grammar text conversion needs neither that DLL
    # nor a model. Actual sampler parsing is exercised by native benchmarks.
    package = importlib.util.find_spec('llama_cpp')
    if package is None or package.origin is None:
        pytest.skip('Optional llama.cpp Python schema converter is not installed')
    path = Path(package.origin).with_name('llama_grammar.py')
    spec = importlib.util.spec_from_file_location('mymio_test_repair_converter', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    grammar = module.LlamaGrammar.from_json_schema(json.dumps(repair_schema_for_messages(messages())), verbose=False)
    assert 'words-tuple-0' in grammar._grammar and '[eę]' in grammar._grammar
    assert 'char*' not in grammar._grammar and len(grammar._grammar) < 10000
