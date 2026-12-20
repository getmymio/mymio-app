"""Fixed label-only grammar shared by the local worker and delivery planner."""
from copy import deepcopy
import json
from typing import get_args

from .schemas import FishActingCue

EMOTIONS = ['neutral', 'happy', 'sad', 'angry', 'excited', 'calm', 'tender']
SPEECH_TYPES = ['normal', 'whisper', 'shout', 'narration', 'conversation', 'chant']
PACES = {'slow': 0.88, 'normal': 1.0, 'brisk': 1.12}
FISH_ACTING_CUES = ('none', *get_args(FishActingCue))
# The typed output of the delivery LLM becomes a bounded acoustic direction.
# These descriptions also tell the planner what the selected cue will do.
FISH_ACTING_DIRECTIONS: dict[FishActingCue, str] = {
    'matter_of_fact': 'speak matter-of-factly',
    'gentle_reassurance': 'reassure gently',
    'warm_smile': 'let a small smile color the voice',
    'dry_teasing': 'tease with a dry edge',
    'bright_anticipation': 'sound expectant and bright',
    'held_back_frustration': 'hold back the frustration',
    'quiet_tension': 'speak with quiet tension',
    'theatrical_build': 'build emphasis through the phrase',
    'curious_turn': 'let curiosity rise',
}
MAX_GROUPS = 24
PREDICTION_SCHEMA = {
    'type': 'object', 'properties': {'segments': {
        'type': 'array', 'minItems': 1, 'maxItems': MAX_GROUPS,
        'items': {'type': 'array', 'minItems': 4, 'maxItems': 4, 'prefixItems': [
            {'type': 'integer', 'minimum': 0, 'maximum': MAX_GROUPS - 1},
            {'type': 'string', 'enum': EMOTIONS},
            {'type': 'string', 'enum': SPEECH_TYPES},
            {'type': 'string', 'enum': list(PACES)},
        ]},
    }}, 'required': ['segments'], 'additionalProperties': False,
}


def prediction_schema_for_messages(messages: list[dict]) -> dict:
    """Pin one output row to every supplied planner index before decoding.

    The worker supports the legacy generic grammar for non-planner requests.
    Real planner JSON supplies contiguous indices, letting grammar-constrained
    generation prevent missing, duplicated or reordered phrase labels.
    """
    schema = deepcopy(PREDICTION_SCHEMA)
    if not isinstance(messages, list):
        return schema
    user = next((message for message in reversed(messages)
                 if isinstance(message, dict) and message.get('role') == 'user'), None)
    if user is None:
        return schema
    try:
        content = json.loads(user.get('content', ''))
        sections = content.get('sections') if isinstance(content, dict) else None
        if (not isinstance(sections, list) or not 1 <= len(sections) <= MAX_GROUPS
                or any(not isinstance(section, dict) or type(section.get('index')) is not int
                       or section['index'] != index or not isinstance(section.get('text'), str)
                       or not section['text'].strip() for index, section in enumerate(sections))):
            return schema
    except (TypeError, ValueError):
        return schema
    row_template = schema['properties']['segments']['items']
    if content.get('engine') == 'fish-drama3':
        row_template['minItems'] = row_template['maxItems'] = 5
        row_template['prefixItems'].append({'type': 'string', 'enum': list(FISH_ACTING_CUES)})
    rows = []
    for index in range(len(sections)):
        row = deepcopy(row_template)
        row['prefixItems'][0] = {'const': index}
        rows.append(row)
    schema['properties']['segments'] = {
        'type': 'array', 'minItems': len(rows), 'maxItems': len(rows), 'prefixItems': rows,
    }
    return schema
