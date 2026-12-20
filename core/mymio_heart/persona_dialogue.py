"""Extract spoken words from common dialogue-writing artefacts in persona replies."""

import re
from functools import lru_cache
from unicodedata import normalize

from .native_controls import FISH_DIRECTOR_TAG, FISH_PHONEME_BLOCK, NONVERBAL_TAGS, phoneme_shorthand


QUOTE_PAIRS = {('"', '"'), ('„', '”'), ('„', '“'), ('“', '”'), ('”', '”'), ('»', '«'), ('«', '»')}
_NAME_LEADS = r'gdyby|jeśli|if|wenn|si|se|om'
_ATTRIBUTION = (
    r'rzekł(?:a)?by|powiedzia(?:łby|łaby|ł|ła)|odpowiedzia(?:łby|łaby|ł|ła)|'
    r'(?:would|might|(?:he|she|they)[’\']d)\s+(?:say|reply|answer)|said|replied|answered|'
    r'sagen|antworten|sagte|dirait|répondrait|dit|direbbe|risponderebbe|disse|diría|respondería|dijo|säga|svara'
)
_STAGE_VERB = (
    r'westchn(?:ął|ęła)|zachichota(?:ł|ła)|zaśmia(?:ł się|ła się)|uśmiechn(?:ął się|ęła się)|'
    r'wzdycha|chichocze|śmieje się|uśmiecha się|'
    r'doda(?:ł|ła)|rzek(?:ł|ła)|odpar(?:ł|ła)|powiedzia(?:ł|ła)|odpowiedzia(?:ł|ła)|mrukn(?:ął|ęła)|'
    r'(?:(?:he|she|they)\s+)?(?:sighed|sighs|chuckled|chuckles|laughed|laughs|smiled|smiles|whispered|whispers)|'
    r'(?:he|she|they)\s+(?:said|added|replied)|'
    r'(?:er|sie)\s+(?:sagte|seufzte|lachte)|(?:il|elle)\s+(?:dit|soupira|ricana)|'
    r'(?:él|ella)\s+(?:dijo|suspiró|se rio)|(?:lui|lei)\s+(?:disse|sospirò|rise)|'
    r'(?:han|hon|hen)\s+(?:sa|suckade|skrattade)'
)
_DASH_ASIDE = re.compile(r'\s+[—–-]\s*[*_]*\s*(?:' + _STAGE_VERB +
                         r')\b[^.!?\r\n—–]{0,100}[.!?][*_]*\s*(?:[—–-]\s*|$)', re.IGNORECASE)
_MARKED_ASIDE = re.compile(
    r'(?:^|(?<=\s))(?P<marker>\*{1,2}|\(|\[)\s*(?:' + _STAGE_VERB +
    r')\b[^\r\n*\])]{0,100}(?P<end>\*{1,2}|\)|\])', re.IGNORECASE)
_ORPHAN_EMPHASIS = re.compile(r'(?<![\w*])\*{2,3}(?=\S)|(?<=\S)\*{2,3}(?![\w*])')
_DIALOGUE_DASH = re.compile(r'(?<=[.!?…])\s+[–—]\s+(?=\w)')
_MATCHING_MARKERS = {'*': '*', '**': '**', '(': ')', '[': ']'}

# These are common directions in model-written dialogue. Keep them separate
# from the narrator grammar and from the speaker's authored questionnaire.
_CUES = {
    'en': ('laugh, laughs, laughter, laughing, chuckle, chuckles, bursts out laughing',
           'sigh, sighs, sighing', 'smile, smiles, grins, snaps fingers, snaps their fingers, finger snap'),
    'pl': ('śmiech, smiech, chichot, wybucham śmiechem, wybucham smiechem, śmieję się, smieje sie',
           'westchnienie, wzdycham',
           'uśmiech, usmiech, uśmiecham się, usmiecham sie, pstryknięcie palcami, pstrykniecie palcami, pstrykam palcami'),
    'de': ('lacht, lachen, kichert', 'seufzt, seufzer', 'lächelt, lächeln, fingerschnippen'),
    'fr': ('rire, rit, éclate de rire', 'soupir, soupire', 'sourire, sourit, claque des doigts'),
    'it': ('risata, ride, scoppia a ridere', 'sospiro, sospira', 'sorriso, sorride, schiocca le dita'),
    'sv': ('skratt, skrattar, brister ut i skratt', 'suck, suckar', 'leende, ler, knäpper med fingrarna'),
    'es': ('risa, se ríe, suelta una carcajada', 'suspiro, suspira', 'sonrisa, sonríe, chasquea los dedos'),
}
_NATIVE = {tag[1:-1]: tag for tag in NONVERBAL_TAGS}
_SOUND = r'\[(?:' + '|'.join(map(re.escape, _NATIVE)) + r')\]'
_TRAILING_SOUNDS = re.compile(r'(?:[ \t\r\n]*' + _SOUND + r')+\s*$')
_DUPLICATE_SOUND = re.compile(r'(' + _SOUND + r')(?:[ \t\r\n]*\1)+')
_SOUND_RE = re.compile(_SOUND)
_SOUNDS_WITH_SPACING = re.compile(r'[ \t]*(?:' + _SOUND + r'[ \t]*)+')
_BRACKET_LABEL = re.compile(r'(?P<stars>\*{0,3})\[(?P<label>[^\[\]\r\n]{1,48})\](?P=stars)')
_UNSUPPORTED_MOOD_LABELS = frozenset({
    'angry', 'calm', 'excited', 'happy', 'neutral', 'sad', 'surprised', 'tender', 'whisper', 'whispering',
    'gniew', 'radość', 'smutek', 'szept', 'szok', 'zaskoczenie', 'zdziwienie', 'złość',
})
_FISH_GENERATED_DIRECTION = re.compile(
    r'(?:(?:speak(?:s|ing)?|say(?:s|ing)?|voice drops|pause(?:s)?|slow(?:s)? down|'
    r'whisper(?:s|ing)?|shout(?:s|ing)?|breathes|takes a breath|mów(?:i)?|powiedz|pauza|szeptem)\b.*|'
    r'(?:softly|quietly|slowly|quickly|seriously|sarcastically|excitedly|angrily|shakily|'
    r'cicho|ciszej|głośno|wolno|szybko|ironicznie)(?:\s*[,.;:].*)?)', re.IGNORECASE)
_FISH_MARKUP = re.compile(r'(?P<token><\|[^<>\r\n]*\|>)|</?emphasis>', re.IGNORECASE)
_INCOMPLETE_CUE = re.compile(r'\*{0,3}\[([a-z-]{0,24})\s*$', re.IGNORECASE)
_WRAPPED_CUE = re.compile(r'(?<!\w)(?:\[(?P<bracket>[^\[\]\r\n]{1,48})\]|'
                          r'\((?P<paren>[^()\r\n]{1,48})\)|'
                          r'(?P<stars>\*{1,2})(?P<aside>[^*\r\n]{1,48})(?P=stars))(?!\w)')


@lru_cache(maxsize=8)
def _cue_patterns(language):
    tags = ('[laughter]', '[sigh]', '')
    groups = list(zip(_CUES['en'], tags))
    if language != 'en' and language in _CUES:
        groups.extend(zip(_CUES[language], tags))
    cues = {label: tag for labels, tag in groups for label in labels.split(', ')}
    terms = '|'.join(re.escape(term) for term in sorted(cues, key=len, reverse=True))
    trailing = re.compile(r'(?:^[ \t]*|(?<!\.\.)(?<=[.!?])[ \t]+)(?P<cue>' + terms +
                          r')(?P<tail>(?:[^\w\r\n]|' + _SOUND + r')*)$', re.IGNORECASE | re.MULTILINE)
    return cues, trailing


def normalize_cues(text: str, language: str | None, *, fish=False) -> str:
    """Translate explicit performance cues while leaving spoken prose intact."""
    cues, trailing = _cue_patterns(language if language in _CUES else 'en')
    text = normalize('NFC', text)
    original = text
    if fish:
        text = _FISH_MARKUP.sub(lambda match: ' ' if match['token'] else '', FISH_PHONEME_BLOCK.sub(' ', text))
        text = FISH_DIRECTOR_TAG.sub(
            lambda match: ' ' if (phoneme_shorthand(match[1]) or
                                  _FISH_GENERATED_DIRECTION.fullmatch(match[1].strip())) else match[0], text)

    def bracket_label(match):
        label = ' '.join(match['label'].casefold().split())
        if label in _UNSUPPORTED_MOOD_LABELS:
            return ''
        return _NATIVE.get(label, match[0])

    text = _BRACKET_LABEL.sub(bracket_label, text)

    def wrapped(match):
        label = next(match[key] for key in ('bracket', 'paren', 'aside') if match[key] is not None)
        label = ' '.join(label.strip(' .,!?…').casefold().split())
        return cues.get(label, match[0])

    text = _WRAPPED_CUE.sub(wrapped, text)
    # A lone "uśmiech" inside an ordinary sentence can be its subject or
    # object. The model sometimes repeats the same silent cue after an
    # ellipsis in a paragraph already ending with a separate performance cue.
    # Require both forms to be present before removing the inserted smile.
    if language == 'pl' and any(match['cue'].casefold() in ('uśmiech', 'usmiech') for match in trailing.finditer(text)):
        text = re.sub(r'(?P<ellipsis>\.\.\.|…)[ \t]+(?:uśmiech|usmiech)[ \t]+(?=[a-ząćęłńóśźż])'
                      r'(?=[^\r\n]*[.!?][ \t]+(?:śmiech|smiech|chichot)\b[^\w\r\n]*$)',
                      r'\g<ellipsis> ', text, flags=re.MULTILINE)

    def bare(match):
        tag = cues[match['cue'].casefold()]
        suffix = match['tail'].lstrip(' \t.,!?;:…')
        replacement = ' '.join(part for part in (tag, suffix) if part)
        if replacement and match[0][0].isspace() and match.start() and text[match.start() - 1] in '.!?':
            return ' ' + replacement
        return replacement

    result = _DUPLICATE_SOUND.sub(r'\1', trailing.sub(bare, text))
    if result == original:
        return result
    result = re.sub(r'[ \t]{2,}', ' ', result)
    return re.sub(r'[ \t]+$', '', result, flags=re.MULTILINE).strip()


def without_trailing_sounds(text: str) -> str:
    return _TRAILING_SOUNDS.sub('', text)


def without_incomplete_sound(text: str) -> str:
    match = _INCOMPLETE_CUE.search(text)
    if match and any(name.startswith(match[1].casefold()) for name in _NATIVE):
        return text[:match.start()].rstrip()
    return text


def without_sounds(text: str) -> str:
    return _SOUND_RE.sub(' ', text)


def mute_sounds(text: str) -> str:
    def between_words(match):
        left = text[match.start() - 1] if match.start() else ''
        right = text[match.end():match.end() + 1]
        return ' ' if left and right and left not in '\r\n' and right not in '\r\n,.!?…' else ''

    return _SOUNDS_WITH_SPACING.sub(between_words, text).strip()


def sound_cue_only(text: str) -> bool:
    return bool(_SOUND_RE.search(text)) and not any(char.isalnum() for char in without_sounds(text))


def spoken_words(text: str, speaker: str | None) -> str:
    """Remove clear narrator wrappers while preserving the words they enclose."""
    framed = 0
    if speaker:
        name = re.escape(speaker)
        lead = (r'^["„“”«»]?(?:(?:(?:' + _NAME_LEADS + r')\s+)' + name +
                r'\b[^\r\n]{0,360}?\b|' + name + r'\s+)(?:' + _ATTRIBUTION +
                r')\b[^\S\r\n]*(?:[:,]\s*|\r?\n\s*|(?=["„“”«»]))')
        text, framed = re.subn(lead, '', text, count=1, flags=re.IGNORECASE)
        persona_label = r'^(?:(?:hi|hello|hey|cześć|witaj)\s*[!.]\s+)?(?:as|jako)\s+' + name + r'\s*,\s*'
        text = re.sub(persona_label, '', text, count=1, flags=re.IGNORECASE)
    if len(text) > 2 and (text[0], text[-1]) in QUOTE_PAIRS:
        text = text[1:-1].strip()
    text, asides = _DASH_ASIDE.subn(' ', text)
    if framed or asides:
        text = _DIALOGUE_DASH.sub(' ', text)
    text = _MARKED_ASIDE.sub(lambda match: '' if _MATCHING_MARKERS[match['marker']] == match['end'] else match[0], text)
    return _ORPHAN_EMPHASIS.sub('', text).strip()
