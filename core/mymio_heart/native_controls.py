"""Exact source spans and request-local trust for inline speech controls."""
from contextlib import contextmanager
from contextvars import ContextVar
import re

import regex

NONVERBAL_NAMES = ("laughter", "sigh", "confirmation-en", "question-en", "question-ah",
    "question-oh", "question-ei", "question-yi", "surprise-ah", "surprise-oh", "surprise-wa",
    "surprise-yo", "dissatisfaction-hnn")
# Native spelling and order match OmniVoice's documented tokenizer helper.
# These are indivisible text spans, not newly added single-token vocabulary.
NONVERBAL_TAGS = tuple(f"[{name}]" for name in NONVERBAL_NAMES)
NONVERBAL = frozenset(NONVERBAL_NAMES)
_NONVERBAL_PASSAGE = re.compile(r'[\s.,;:!?…！？，；：。]*'
    r'(?:(?:' + '|'.join(map(re.escape, NONVERBAL_TAGS)) + r')[\s.,;:!?…！？，；：。]*)+')
_PHONES = frozenset("AA AE AH AO AW AY B CH D DH EH ER EY F G HH IH IY JH K L M N NG OW OY P R S SH T TH UH UW V W Y Z ZH".split())
_BRACKETS = re.compile(r'\[[^\[\]\r\n]*\]')
_PINYIN = re.compile(r'[A-Z]+[1-5]')
FISH_DIRECTOR_TAG = re.compile(r'\[([^\[\]<>\r\n]{1,240})\]')
FISH_PHONEME_BLOCK = regex.compile(r'<\|phoneme_start\|>([\p{L}\p{M}012\u02c8\u02cc\u02d0. -]{1,120})<\|phoneme_end\|>')
FISH_POINT_TAGS = frozenset({'laughs', 'sighs', 'laughing', 'sighing'})
_fish_director = ContextVar('mymio_fish_director', default=False)


@contextmanager
def fish_director_scope(enabled: bool):
    """Permit authored delivery directions for this private request only."""
    token = _fish_director.set(enabled is True)
    try:
        yield
    finally:
        _fish_director.reset(token)


def fish_director_enabled() -> bool:
    return _fish_director.get()


def phoneme_shorthand(inner: str) -> bool:
    phones = inner.split()
    return bool(phones) and all(re.sub(r'[012]$', '', phone) in _PHONES for phone in phones)


def only_nonverbal(text: str, *, fish=False) -> bool:
    """Recognize an explicitly scored reaction with no words to interpret."""
    if fish and '[' in text:
        def canonical(match):
            tag = match[1]
            if tag not in FISH_POINT_TAGS:
                return match.group()
            return '[laughter]' if tag.startswith('laugh') else '[sigh]'

        text = FISH_DIRECTOR_TAG.sub(canonical, text)
    return '[' in text and _NONVERBAL_PASSAGE.fullmatch(text) is not None


def protected_spans(text: str) -> list[tuple[int, int]]:
    spans = []
    for match in _BRACKETS.finditer(text):
        inner = match.group()[1:-1]
        if inner in NONVERBAL or phoneme_shorthand(inner):
            spans.append(match.span())
    # This is the native text normalizer's documented uppercase pinyin form.
    spans.extend(match.span() for match in _PINYIN.finditer(text))
    return sorted(spans)


def control_strings(text: str) -> tuple[str, ...]:
    """Return exact, ordered native controls for strict repair validation.

    Preserve spelling, punctuation, whitespace, multiplicity and order. A
    phoneme override such as ``[B EY1 S]`` is one control even though ``EY1``
    also matches the uppercase pinyin pattern inside it. Action tags such as
    ``[q]`` and unsupported emotion labels such as ``[happy]`` are not native
    controls and must be handled by their respective application workflows.
    """
    values, end = [], -1
    for start, stop in protected_spans(text):
        if start < end:
            continue
        values.append(text[start:stop])
        end = stop
    return tuple(values)


def mask_controls(text: str) -> str:
    """Hide spaces/punctuation inside controls while preserving every offset."""
    result = list(text)
    for start, end in protected_spans(text):
        result[start:end] = 'x' * (end - start)
    return ''.join(result)


def inside_control(text: str, offset: int, *, fish=False) -> tuple[int, int] | None:
    return next(((start, end) for start, end in render_control_spans(text, fish=fish) if start < offset < end), None)


def check_boundaries(text: str, offsets, *, fish=False) -> None:
    spans = render_control_spans(text, fish=fish)
    if any(start < offset < end for offset in offsets for start, end in spans):
        raise ValueError('Keep each complete native speech control or pronunciation tag together when splitting speech.')


def render_control_spans(text: str, *, fish=False) -> list[tuple[int, int]]:
    spans = protected_spans(text)
    director = fish_director_enabled()
    if director or fish:
        spans.extend(match.span() for match in FISH_DIRECTOR_TAG.finditer(text)
                     if director or match[1] in FISH_POINT_TAGS)
    if director:
        spans.extend(match.span() for match in FISH_PHONEME_BLOCK.finditer(text))
    return sorted(set(spans))
