"""Source-readable fictional characters used only by the private speech sandbox.

The inspirations identify broad public performance styles, not endorsements,
psychological profiles or claims about the people behind those performances.
"""
from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path

from fastapi import HTTPException

LANGUAGES = ('en', 'pl', 'de', 'fr', 'it', 'sv', 'es')
_DATA = json.loads(Path(__file__).with_name('sandbox_personas.json').read_text(encoding='utf-8'))


def _validate_catalog():
    identifiers = set()
    for item in _DATA['personas']:
        if item['id'] in identifiers or set(item['prompts']) != set(LANGUAGES):
            raise ValueError('Sandbox persona IDs must be unique and all seven languages must be present.')
        if not item['strengths'] or not item['rough_edges'] or any(not text.strip() for text in item['prompts'].values()):
            raise ValueError('Each fictional sandbox persona needs strengths, rough edges and translated prompts.')
        identifiers.add(item['id'])
    if set(_DATA['instructions']) != set(LANGUAGES):
        raise ValueError('Sandbox persona identity instructions must cover all seven languages.')


_validate_catalog()
_BY_ID = {item['id']: item for item in _DATA['personas']}


def preset(identifier: str) -> dict:
    """Return a detached character; neither callers nor requests can edit the library."""
    value = _BY_ID.get(identifier)
    if value is None:
        raise HTTPException(404, 'This fictional test persona is unavailable. Choose another sandbox preset.')
    item = deepcopy(value)
    item['prompts'] = {language: _DATA['instructions'][language].format(name=item['name']) + '\n' + item['prompts'][language]
                       for language in LANGUAGES}
    return item


def catalog() -> list[dict]:
    return [preset(identifier) for identifier in _BY_ID]


def resolve(identifier: str, language: str, questions: list[dict]) -> tuple[dict, str]:
    item = preset(identifier)
    if language not in LANGUAGES:
        raise ValueError('Choose one of the seven supported reply languages.')
    persona = {'id': 'sandbox-preset-' + item['id'], 'name': item['name'], 'language': language,
               'answers': {question['id']: '' for question in questions},
               'preset_id': item['id'], 'inspired_by': item['inspired_by']}
    if 'grammatical_gender' in item:
        persona['grammatical_gender'] = item['grammatical_gender']
    return persona, item['prompts'][language]
