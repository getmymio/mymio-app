"""Small exact-ID grammar for questionnaire batches; safe in the native worker."""
from __future__ import annotations

import json
import re

# llama-cpp-python accepts raw control characters in its generic JSON string
# rule. Persona answers may use Unicode and JSON escapes, but a literal newline
# inside a quoted answer makes the entire batch unreadable by the JSON parser.
_JSON_TEXT = r'^([^\x00-\x1f"\\]|[\\]["\\/bfnrt]|[\\]u[0-9a-fA-F]{4})'
_JSON_ANSWER = _JSON_TEXT + '{0,400}$'
GUIDE_SECTIONS = ('voice', 'perspective', 'reply_habits', 'boundaries')
GUIDE_SECTION_LIMIT = 240


def speaking_guide_schema(messages):
    try:
        source = json.loads(next(item['content'] for item in reversed(messages) if item['role'] == 'user'))
        identifiers = [row['id'] for row in source['authored_answers']]
        if (not 1 <= len(identifiers) <= 20
                or any(not isinstance(key, str) or not re.fullmatch(r'[a-z_]{1,40}', key) for key in identifiers)):
            raise ValueError('Invalid guide identifiers')
    except (KeyError, ValueError, TypeError, StopIteration) as error:
        raise ValueError('The speaking guide source is invalid.') from error
    text = {'type': 'string', 'maxLength': GUIDE_SECTION_LIMIT, 'pattern': _JSON_TEXT + f'{{0,{GUIDE_SECTION_LIMIT}}}$'}
    sections = {key: {'$ref': '#/$defs/text'} for key in GUIDE_SECTIONS}
    return {'type': 'object', '$defs': {'text': text}, 'properties': {**sections, 'question_ids': {
        'type': 'array', 'minItems': 1, 'maxItems': len(identifiers),
        'items': {'type': 'string', 'enum': identifiers}}},
        'required': [*GUIDE_SECTIONS, 'question_ids'], 'additionalProperties': False}


def batch_schema_for_messages(messages):
    try:
        payload = json.loads(next(item['content'] for item in reversed(messages) if item['role'] == 'user'))
        identifiers = payload['target_question_ids']
        if (not isinstance(identifiers, list) or not 1 <= len(identifiers) <= 4
                or len(set(identifiers)) != len(identifiers)
                or any(not isinstance(identifier, str) or not re.fullmatch(r'[a-z_]{1,40}', identifier) for identifier in identifiers)):
            raise ValueError('Invalid batch identifiers')
    except (KeyError, ValueError, TypeError, StopIteration, json.JSONDecodeError) as error:
        raise ValueError('The personality answer batch is invalid.') from error
    return {'type': 'object', '$defs': {'text': {'type': 'string', 'maxLength': 400, 'pattern': _JSON_ANSWER}},
        'properties': {'answers': {
        'type': 'array', 'minItems': len(identifiers), 'maxItems': len(identifiers),
        'prefixItems': [{'type': 'array', 'minItems': 2, 'maxItems': 2,
            'prefixItems': [{'type': 'string', 'const': identifier}, {'$ref': '#/$defs/text'}],
            'items': False} for identifier in identifiers], 'items': False}},
        'required': ['answers'], 'additionalProperties': False}
