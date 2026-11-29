"""Native constrained output for donation spelling/spacing repair."""
import json
import re
import unicodedata


MAX_REPAIR_WORDS = 64
MAX_REPAIR_WORD_LETTERS = 80
_ACCENTS = {
    'en': {},
    'pl': {'a': 'aą', 'c': 'cć', 'e': 'eę', 'l': 'lł', 'n': 'nń', 'o': 'oó', 's': 'sś', 'z': 'zźż'},
    'de': {'a': 'aä', 'o': 'oö', 'u': 'uü'},
    'fr': {'a': 'aàâä', 'c': 'cç', 'e': 'eéèêë', 'i': 'iîï', 'o': 'oôö', 'u': 'uùûü', 'y': 'yÿ'},
    'it': {'a': 'aà', 'e': 'eèé', 'i': 'iì', 'o': 'oòó', 'u': 'uùú'},
    'sv': {'a': 'aåä', 'e': 'eé', 'o': 'oö'},
    'es': {'a': 'aá', 'e': 'eé', 'i': 'ií', 'n': 'nñ', 'o': 'oó', 'u': 'uúü'},
}

_PAIRS = {'de': {'ss': 'ß', 'SS': 'ẞ'},
          'fr': {'oe': 'œ', 'Oe': 'Œ', 'OE': 'Œ', 'ae': 'æ', 'Ae': 'Æ', 'AE': 'Æ'}}


def compact_letter_pair(pair, language):
    return _PAIRS.get(language, {}).get(pair)


def word_pattern(word, language, repair_spaces, repair_diacritics):
    """A flat edit lattice; every source letter is mandatory and ordered."""
    if not isinstance(word, str):
        raise ValueError('A word-repair fragment must contain letters.')
    word = unicodedata.normalize('NFC', word)
    if (not isinstance(language, str) or language not in _ACCENTS or type(repair_spaces) is not bool or type(repair_diacritics) is not bool
            or not 1 <= len(word) <= MAX_REPAIR_WORD_LETTERS
            or any(unicodedata.category(char)[0] not in ('L', 'M') for char in word)):
        raise ValueError('The word-repair request contains an unsupported language, flag or letter fragment.')
    parts = []
    for char in word:
        variants = _ACCENTS[language].get(char.lower(), char) if repair_diacritics else char
        if char.isupper():
            variants = variants.upper()
        # Existing accents and combining marks always remain exact. These
        # alphabet-only literals contain no JSON or regex escape characters.
        parts.append('[' + variants + ']' if len(variants) > 1 else char)
    # Combining marks belong to the preceding letter; never let a new space
    # split a grapheme that cannot compose to one NFC code point.
    tokens = []
    index = 0
    while index < len(parts):
        if repair_spaces and index and not unicodedata.category(word[index]).startswith('M'):
            tokens.append(' ?')
        compact = compact_letter_pair(word[index:index + 2], language) if repair_diacritics else None
        if compact:
            tokens.append('(' + parts[index] + (' ?' if repair_spaces else '') + parts[index + 1] + '|' + compact + ')')
            index += 2
        else:
            tokens.append(parts[index])
            index += 1
    return '^' + ''.join(tokens) + '$'


def repair_words_request(messages):
    """Read owned structured metadata; old text-only callers remain supported."""
    try:
        raw = json.loads(messages[-1]['content'])
    except (IndexError, KeyError, TypeError, json.JSONDecodeError):
        return None
    if not isinstance(raw, dict) or 'words' not in raw:
        return None
    if (set(raw) != {'language', 'words', 'repair_spaces', 'repair_diacritics'}
            or not isinstance(raw['words'], list) or not 1 <= len(raw['words']) <= MAX_REPAIR_WORDS
            or any(not isinstance(word, str) for word in raw['words'])):
        raise ValueError('Local word repair needs one to 64 letter fragments and explicit repair flags.')
    for word in raw['words']:
        word_pattern(word, raw['language'], raw['repair_spaces'], raw['repair_diacritics'])
    return raw


def repair_schema():
    # llama.cpp's schema converter expands a large maxLength into deeply
    # nested grammar rules and can overflow its native parser. The worker's
    # 512-token budget and the caller's strict 2,000-character validation bound
    # output instead; the grammar still permits exactly one JSON text field.
    return {"type": "object", "properties": {"text": {"type": "string"}},
            "required": ["text"], "additionalProperties": False}


def repair_schema_for_messages(messages):
    request = repair_words_request(messages)
    if request is None:
        return repair_schema()
    words = request['words']
    items = [{'type': 'string', 'pattern': word_pattern(word, request['language'],
             request['repair_spaces'], request['repair_diacritics'])} for word in words]
    return {'type': 'object', 'properties': {'words': {'type': 'array', 'prefixItems': items,
            'items': False, 'minItems': len(words), 'maxItems': len(words)}},
            'required': ['words'], 'additionalProperties': False}


def valid_word_results(request, result):
    if (not isinstance(result, dict) or set(result) != {'words'} or not isinstance(result['words'], list)
            or len(result['words']) != len(request['words'])):
        return False
    return all(isinstance(candidate, str) and re.fullmatch(word_pattern(word, request['language'],
               request['repair_spaces'], request['repair_diacritics']), candidate) is not None
               for word, candidate in zip(request['words'], result['words']))
