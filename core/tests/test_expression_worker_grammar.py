"""The native structured-output grammar cannot omit supplied phrase indices."""
from copy import deepcopy
import json

import pytest

from mymio_heart import chat_worker
from mymio_heart.speech_expression_schema import PREDICTION_SCHEMA, prediction_schema_for_messages
from test_chat_runtime import fake_library, worker_payload


def messages(sections):
    return [{'role':'system', 'content':'Return phrase labels.'},
            {'role':'user', 'content':json.dumps({'language':'pl', 'sections':sections}, ensure_ascii=False)}]


@pytest.mark.parametrize('count', [1, 3, 24])
def test_worker_pins_every_phrase_index_and_keeps_emotion_choice(count):
    supplied = messages([{'index':index, 'text':f'Zdanie {index}!'} for index in range(count)])
    original = deepcopy(PREDICTION_SCHEMA)
    worker = chat_worker.Worker()
    worker.library, models, schemas, _ = fake_library('{"segments":[[0,"happy","normal","normal"]]}')
    try:
        worker.run(worker_payload(mode='expression', messages=supplied))
        actual = schemas[0]['properties']['segments']
        assert actual['minItems'] == actual['maxItems'] == count
        assert len(actual['prefixItems']) == count
        for index, row in enumerate(actual['prefixItems']):
            assert row['minItems'] == row['maxItems'] == 4
            assert row['prefixItems'][0] == {'const':index}
            assert row['prefixItems'][1]['enum'] == PREDICTION_SCHEMA['properties']['segments']['items']['prefixItems'][1]['enum']
        assert models[0].calls[0]['grammar'] == 'fixture grammar'
        assert PREDICTION_SCHEMA == original
    finally:
        worker.close()


@pytest.mark.parametrize('sections', [[], [{'index':0, 'text':''}], [{'index':True, 'text':'Hello'}],
    [{'index':1, 'text':'Hello'}], [{'index':0, 'text':'First'}, {'index':0, 'text':'Duplicate'}],
    [{'index':index, 'text':'Too many'} for index in range(25)]])
def test_non_planner_or_invalid_sections_keep_legacy_bounded_grammar(sections):
    assert prediction_schema_for_messages(messages(sections)) == PREDICTION_SCHEMA


@pytest.mark.parametrize('content', ['Hello', '[]', '{"sections":null}', '{"sections":"not a list"}', '{'])
def test_plain_legacy_worker_messages_remain_compatible(content):
    assert prediction_schema_for_messages([{'role':'user', 'content':content}]) == PREDICTION_SCHEMA


def test_last_user_sections_are_used_instead_of_a_prior_example():
    prior = messages([{'index':0, 'text':'First example'}])
    actual = messages([{'index':0, 'text':'First'}, {'index':1, 'text':'Second'}, {'index':2, 'text':'Third'}])
    schema = prediction_schema_for_messages([*prior, {'role':'assistant', 'content':'An example result'}, actual[-1]])
    assert len(schema['properties']['segments']['prefixItems']) == 3
