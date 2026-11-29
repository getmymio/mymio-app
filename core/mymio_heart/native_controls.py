"""Exact source spans for documented OmniVoice controls, without a model import."""
import re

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


def only_nonverbal(text: str) -> bool:
    """Recognize an explicitly scored reaction with no words to interpret."""
    return '[' in text and _NONVERBAL_PASSAGE.fullmatch(text) is not None


def protected_spans(text: str) -> list[tuple[int, int]]:
    spans = []
    for match in _BRACKETS.finditer(text):
        inner = match.group()[1:-1]
        phones = inner.split()
        if inner in NONVERBAL or phones and all(re.sub(r'[012]$', '', phone) in _PHONES for phone in phones):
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


def inside_control(text: str, offset: int) -> tuple[int, int] | None:
    return next(((start, end) for start, end in protected_spans(text) if start < offset < end), None)


def check_boundaries(text: str, offsets) -> None:
    spans = protected_spans(text)
    if any(start < offset < end for offset in offsets for start, end in spans):
        raise ValueError('Keep each complete native speech control or pronunciation tag together when splitting speech.')
