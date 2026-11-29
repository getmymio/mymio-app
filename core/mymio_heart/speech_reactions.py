"""Small, explicit reaction hints; no model, network or sentence rewriting."""
from __future__ import annotations

from bisect import bisect_right

import regex

# These are semantic evidence for the director, never a forced emotion. Text
# meaning (negation, grief, sarcasm) still has priority in its constrained plan.
TONE_HINTS = frozenset(('positive', 'gratitude', 'playful', 'affection', 'sadness', 'anger', 'uncertain'))
REACTION_TONES = {
    'smile': ('positive',), 'laugh': ('playful',), 'laugh_loud': ('playful',),
    'heart': ('affection',), 'kiss': ('affection',), 'wink': ('playful',),
    'tongue': ('playful',), 'celebrate': ('positive',), 'fire': ('positive',),
    'thanks': ('gratitude',), 'thumbs_up': ('positive',), 'clap': ('positive',),
    'cry': ('sadness',), 'sad': ('sadness',), 'broken_heart': ('sadness',),
    'angry': ('anger',), 'dissatisfaction': ('anger',), 'sigh': ('uncertain',),
    'think': ('uncertain',), 'nervous': ('uncertain',), 'surprise': ('uncertain',),
    'question': ('uncertain',), 'thumbs_down': ('uncertain',),
}
# A sigh emoji is ambiguous and a forced audible breath at a sentence boundary
# often sounds detached. Keep it as semantic evidence for delivery instead.
# Explicit source [sigh] controls and user pronunciation rules remain native.
REACTION_TAGS = {'laugh': '[laughter]', 'laugh_loud': '[laughter]',
                 'surprise': '[surprise-oh]', 'question': '[question-en]',
                 'thumbs_up': '[confirmation-en]', 'thumbs_down': '[dissatisfaction-hnn]',
                 'dissatisfaction': '[dissatisfaction-hnn]'}

_EXTRA_LABELS = {
    'emoji': {'❓': 'question', '❔': 'question', '🤨': 'think', '🙄': 'dissatisfaction', '☺': 'smile', '♥': 'heart'},
    'emoticon': {':?': 'question', ':-?': 'question'},
    'seven_tv': {'LULW': 'laugh', 'PogU': 'surprise'},
}
_SURPRISE_VARIANTS = {'😲': '[surprise-ah]', 'Pog': '[surprise-wa]', 'PogChamp': '[surprise-wa]',
                      'PogU': '[surprise-wa]'}
_EMOJI_PRESENTATION = regex.compile(r'\p{Emoji_Presentation}|\p{Regional_Indicator}|\u20e3|\p{Extended_Pictographic}\ufe0f')
_BARE_PICTOGRAPH = regex.compile(r'[\p{Emoji}&&\p{Extended_Pictographic}]', regex.VERSION1)
# These have common non-emoji meanings in text. An emoji presentation
# selector still makes them visual, for example a copyright emoji.
_TEXT_SYMBOLS = frozenset(('©', '®', '™', 'ℹ', '‼', '⁉', '↔', '↕', '▶', '◀', '▪', '▫'))


def is_emoji_reaction(cluster):
    """Decide whether a grapheme is a visual emoji rather than a text symbol."""
    if _EMOJI_PRESENTATION.search(cluster):
        return True
    base = cluster.removesuffix('\ufe0e')
    return base not in _TEXT_SYMBOLS and bool(_BARE_PICTOGRAPH.fullmatch(base))


def reaction_label(token, kind, fallback=None):
    return _EXTRA_LABELS.get(kind, {}).get(token, fallback)


def native_reaction_tag(label, token=None):
    """Choose an exact supported sound only for a clear vocal equivalent."""
    if label == 'surprise' and token in _SURPRISE_VARIANTS:
        return _SURPRISE_VARIANTS[token]
    return REACTION_TAGS.get(label)


def reaction_face_labels(emoticons):
    return {**emoticons, **_EXTRA_LABELS['emoticon']}


def reaction_emote_labels(tv_labels):
    return {**tv_labels, **_EXTRA_LABELS['seven_tv']}


def reaction_face_pattern(emoticons):
    """Recognize the same faces for delivery hints and spoken replacements."""
    patterns = []
    for token in sorted(emoticons, key=len, reverse=True):
        left = r'(?<![\p{N}_:/])' if token[0] in ':;<' else r'(?<![\p{L}\p{N}\p{M}_:/])'
        patterns.append(left + regex.escape(token) + r'(?![\p{L}\p{N}\p{M}_])')
    return regex.compile('|'.join(patterns) or '(?!)')

_MENTION = regex.compile(r"""(?ix)\b(?:don['’]?t\s+(?:say|type|write)|do\s+not\s+(?:say|type|write)|
    nie\s+(?:m[oó]w|pisz|czytaj)|(?:sag|schreib)\s+nicht|ne\s+(?:dis|dites|tape)\s+pas|
    non\s+(?:dire|scrivere)|(?:säg|skriv)\s+inte|no\s+(?:digas|escribas)|
    quote|cytat|zitat|citation|citazione|citat|cita|(?:the|to)\s+emote)\s*[:=]?\s*$""")
_QUOTE = regex.compile(r'''"[^"\n]*"|„[^“”\n]*[“”]|“[^”\n]*”|«[^»\n]*»|‘[^’\n]*’|(?<!\w)'[^'\n]*'(?!\w)''')
_REFERENCE = regex.compile(r'https?://\S+|www\.\S+|@[\p{L}\p{N}\p{M}_]+', regex.IGNORECASE)


def reaction_context_for(text, reaction_words):
    """Index quotes and clauses once per reading pass, including emoji-heavy chat."""
    from .delivery_groups import _CLEAR_DISTRESS, _CLEAR_GRIEF, _has_literal_cue
    quotes = [m.span() for m in _QUOTE.finditer(text)]
    quote_starts = [start for start, _ in quotes]
    clauses = regex.split(r'[.!?…。！？\n]+', text)
    starts = [0, *(m.end() for m in regex.finditer(r'[.!?…。！？\n]+', text))]
    first_words, previous_words = [], []
    last_spoken = None
    for index, clause in enumerate(clauses):
        words = regex.finditer(r'\p{L}[\p{L}\p{M}\p{N}_]*', clause)
        first = next((word.start() for word in words if word.group() not in reaction_words), len(clause))
        first_words.append(first)
        previous_words.append(last_spoken)
        if first < len(clause):
            last_spoken = index
    tones = {}

    def context(start, end):
        quote = bisect_right(quote_starts, start) - 1
        if (quote >= 0 and end <= quotes[quote][1]) or _MENTION.search(text[max(0, start-100):start]):
            return 'literal'
        index = bisect_right(starts, start) - 1
        # A reaction immediately after an exclamation still belongs to the
        # preceding sentence, until the next clause has its own words.
        previous = previous_words[index] if start - starts[index] <= first_words[index] else None
        key = (index, previous)
        if key not in tones:
            phrase = (clauses[previous] + ' ' if previous is not None else '') + clauses[index]
            subdued = _has_literal_cue(_CLEAR_GRIEF, phrase) or _has_literal_cue(_CLEAR_DISTRESS, phrase)
            tones[key] = 'subdued' if subdued else None
        return tones[key]

    return context


def tone_context(reactions):
    hints = []
    for reaction in reactions:
        for hint in REACTION_TONES.get(reaction, ()):
            if hint not in hints:
                hints.append(hint)
    return {'tone_hints': hints[:4]} if hints else {}


def reaction_source(text):
    """Mask links, mentions and native controls while keeping source offsets."""
    from .native_controls import protected_spans

    masked = list(text)
    protected = [*protected_spans(text), *(m.span() for m in _REFERENCE.finditer(text))]
    for start, end in protected:
        masked[start:end] = ' ' * (end - start)
    return ''.join(masked)


def source_reactions(text, emoji, emoticons, tv_labels, *, emoji_key):
    """Read literal known reactions, keeping URLs and native controls opaque."""
    from .seven_tv import token_matches

    visible = reaction_source(text)
    tv_labels = reaction_emote_labels(tv_labels)
    emoticons = reaction_face_labels(emoticons)
    context = reaction_context_for(visible, tv_labels.keys() | emoticons.keys())
    reactions = []
    seen = set()
    for match in token_matches(visible, tv_labels):
        name = match.group()
        if name not in seen and not context(*match.span()):
            reactions.append((match.start(), tv_labels[name]))
            seen.add(name)
    for match in reaction_face_pattern(emoticons).finditer(visible):
        if not context(*match.span()):
            reactions.append((match.start(), emoticons[match.group()]))
    for match in regex.finditer(r'\X', visible):
        cluster = match.group()
        if is_emoji_reaction(cluster):
            key = emoji_key(cluster)
            label = reaction_label(key, 'emoji', emoji.get(key))
            if label and not context(*match.span()):
                reactions.append((match.start(), label))
    return [label for _, label in sorted(reactions)]
