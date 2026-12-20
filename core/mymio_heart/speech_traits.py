"""Deterministic, per-voice pronunciation and delivery for OmniVoice."""

from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass, replace
from hashlib import blake2s
import unicodedata

import regex

from .alignment import profile_language, voice_language_context
from .native_controls import render_control_spans
from .pronunciation import OPAQUE


VERSION = 1
MAX_EVENTS = 24
MAX_EXTRA_PASSES = 2
TIMING = frozenset(('fluency', 'stuttering', 'cluttering', 'dysarthria', 'apraxia'))
WORD = regex.compile(r"[\p{L}\p{M}\p{N}_]+(?:[-’'][\p{L}\p{M}\p{N}_]+)*")
PHRASE_BREAK = regex.compile(r"[,;:.!?…]+[”’\x22)]*\s+|\n+")
# Spelling candidates are whole-word overrides. Do not replace a raw
# letter globally: Polish rz usually represents a sibilant.
POLISH_R = {
    'rama': 'łama', 'radio': 'ładio', 'rak': 'łak', 'raz': 'łaz',
    'rower': 'łoweł', 'rowery': 'łoweły', 'kurka': 'kułka',
    'teraz': 'tełaz', 'dobry': 'dobły', 'tramwaj': 'tłamwaj',
    'wczoraj': 'wczołaj', 'proszę': 'płoszę', 'marznąć': 'małznąć',
}
# Keep short grammatical words and anchors for common numbers/amounts intact
# during automatic placement. A reviewed spelling rule can still opt in a word.
AUTOMATIC_EXCLUSIONS = frozenset({
    'nie', 'tak', 'not', 'no', 'kein', 'nicht', 'non', 'inte', 'nej', 'pas',
    'never', 'nigdy', 'złoty', 'złote', 'złotych', 'groszy', 'euro', 'dollars',
})
_text_guard = ContextVar('speech_trait_text_guard', default=None)


@contextmanager
def allow_trait_text(check):
    """Use the existing Live/Sandbox text filter on the actual render text."""
    token = _text_guard.set(check)
    try:
        yield
    finally:
        _text_guard.reset(token)


@dataclass(frozen=True)
class Passage:
    text: str
    reference_id: str
    speed_factor: float = 1.0
    delay_ms: int = 0


@dataclass(frozen=True)
class TraitPlan:
    passages: tuple[Passage, ...]
    applied: tuple[str, ...] = ()
    skipped: tuple[str, ...] = ()
    rewritten: bool = False
    take_kind: str | None = None

    @property
    def receipt(self):
        return {'applied': list(self.applied), 'skipped': list(self.skipped), 'rewritten': self.rewritten}

    @property
    def changed(self):
        return bool(self.applied)


@dataclass(frozen=True)
class TraitContext:
    rules: tuple[dict, ...]
    language: str | None
    seed: int
    allowed: frozenset[str] = frozenset()


def resolve_traits(store, profile_id, override, generation, reference_ids):
    """Freeze settings and verify every recording against its selected voice."""
    if profile_id is None:
        if override is not None:
            raise ValueError("Choose a saved voice before testing speech characteristics.")
        return None
    from .schemas import SpeechTraits

    with store.lock:
        profile = deepcopy(store.find('profiles', profile_id))
    if not profile:
        raise ValueError("The selected voice profile is no longer available.")
    settings = override if override is not None else profile.get('speech_traits')
    if settings is None:
        return None
    rules = SpeechTraits.model_validate(settings).model_dump(exclude_none=True)['rules']
    if not rules:
        return None
    allowed = {profile['reference_id'], *(sample['reference_id'] for sample in profile.get('samples', []))}
    allowed.difference_update(profile.get('pending_speaker_references') or [])
    if not set(reference_ids) <= allowed:
        raise ValueError("Each recording must belong to the selected voice to apply its speech characteristics.")
    language = profile_language({'generation': generation or {}}) or voice_language_context(store, profile)['language']
    # By default a given sentence and voice retain the same event placement.
    seed = (generation or {}).get('seed')
    if seed is None or seed < 0:
        seed = int.from_bytes(blake2s(profile_id.encode(), digest_size=4).digest(), 'big')
    return TraitContext(tuple(rules), language, seed, frozenset(allowed))


def _select(seed, kind, anchor, strength):
    if strength == 100:
        return True
    source = f'{seed}:{kind}:{anchor}'.encode()
    return int.from_bytes(blake2s(source, digest_size=4).digest(), 'big') * 100 < strength * 2**32


def _list_unique(values):
    return tuple(dict.fromkeys(values))


def plan_passage(text, reference_id, context, *, fixed_duration=False):
    base = TraitPlan((Passage(text, reference_id),))
    if context is None:
        return base
    rules = [rule for rule in context.rules if rule['language'] == context.language]
    if not rules:
        return replace(base, skipped=('language',))

    blocked = sorted([*render_control_spans(text), *(match.span() for match in OPAQUE.finditer(text)),
                      *(match.span() for match in regex.finditer(r'#[^\s]+', text))])
    words = [match for match in WORD.finditer(text)
             if not any(left < match.end() and match.start() < right for left, right in blocked)]
    folded = [unicodedata.normalize('NFC', word.group()).casefold() for word in words]
    endings = sorted({match.end() for match in PHRASE_BREAK.finditer(text)
                      if not any(left < match.end() and match.start() < right for left, right in blocked)})
    applied, skipped, substitutions = [], [], {}
    edits = 0

    # Explicit reviewed entries win over bundled candidates. Never feed one
    # replacement into another rule.
    aliases = sorted((rule for rule in rules if rule.get('replacement') or rule['kind'] == 'rhotacism'),
                     key=lambda rule: not bool(rule.get('replacement')))
    for rule in aliases:
        kind = rule['kind']
        if rule.get('replacement'):
            bank = {rule['find'].casefold(): rule['replacement']}
        elif context.language == 'pl' and not rule.get('reference_id'):
            bank = POLISH_R
        else:
            continue
        for index, (word, form) in enumerate(zip(words, folded)):
            target = bank.get(form)
            if (target is None or index in substitutions or edits == MAX_EVENTS
                    or not _select(context.seed, kind, f'{form}:{index}', rule['strength'])):
                continue
            if word.group().isupper():
                target = target.upper()
            elif word.group()[0].isupper():
                target = target[0].upper() + target[1:]
            if target != word.group():
                substitutions[index] = target
                applied.append(kind)
                edits += 1

    requested_takes = [rule for rule in rules if rule.get('reference_id')
                       and (not rule.get('find') or rule['find'].casefold() in folded)
                       and _select(context.seed, rule['kind'], text, rule['strength'])]
    takes = [rule for rule in requested_takes if rule['reference_id'] in context.allowed]
    if len(takes) != len(requested_takes):
        skipped.append('take_unavailable')
    take = takes[0] if takes else None
    if take and take['reference_id'] != reference_id:
        reference_id = take['reference_id']
    else:
        take = None
    if len({rule['reference_id'] for rule in takes}) > 1:
        skipped.append('take_conflict')
    if any(not rule.get('replacement') and not rule.get('reference_id') and rule['kind'] not in TIMING
           and not (rule['kind'] == 'rhotacism' and context.language == 'pl') for rule in rules):
        skipped.append('needs_pronunciation_or_take')

    boundaries = {0: (1.0, 0)}
    timing = [rule for rule in rules if rule['kind'] in TIMING and (
        not rule.get('reference_id') or any(key in rule for key in ('find', 'event', 'amount')))]
    if fixed_duration and timing:
        skipped.append('fixed_duration')
        timing = []
    repeated_words, paced_phrases, delayed_boundaries = set(), set(), set()
    for rule in timing:
        kind = rule['kind']
        target = rule.get('find', '').casefold()
        candidates = [index for index, word in enumerate(words)
                      if (folded[index] == target if target else
                          len(folded[index]) >= 3 and folded[index] not in AUTOMATIC_EXCLUSIONS
                          and not regex.search(r'[\p{N}_]', folded[index])
                          and not word.group().isupper()
                          and (index == 0 or not word.group()[0].isupper()))]
        amount = rule.get('amount', 40)
        if rule.get('event', 'repeat' if kind == 'stuttering' else 'pause') == 'repeat':
            # Count density independently from the repeat count. For a short
            # line, strength selects whether its first eligible beat repeats.
            stride = max(16, round(100 / max(1, 5 * rule['strength'] / 100)))
            eligible = candidates if target else candidates[::stride]
            for index in eligible:
                if index in repeated_words or edits == MAX_EVENTS or not _select(context.seed, kind, f'{text}:{index}', rule['strength']):
                    continue
                value = substitutions.get(index, words[index].group())
                substitutions[index] = value + ' ' + ' '.join([value.lower()] * (2 if amount >= 80 else 1))
                applied.append(kind)
                edits += 1
                repeated_words.update(range(max(0, index - 15), index + 16))
                if target:
                    break
            continue
        points = [0, *endings, len(text)]
        for left, right in zip(points, points[1:]):
            contained = [index for index in candidates if left <= words[index].start() < right]
            if not contained or edits == MAX_EVENTS or not _select(context.seed, kind, str(text[left:right]), rule['strength']):
                continue
            if kind in ('cluttering', 'dysarthria'):
                if left in paced_phrases or len(WORD.findall(text[left:right])) < 4:
                    continue
                cuts = {point for point in (*boundaries, left, right) if 0 < point < len(text)}
                if len(cuts) > MAX_EXTRA_PASSES:
                    skipped.append('needs_phrase_context')
                    continue
                factor = 1 + (0.05 + 0.15 * amount / 100) * (1 if kind == 'cluttering' else -1)
                boundaries[left] = (factor, boundaries.get(left, (1, 0))[1])
                boundaries.setdefault(right, (1, 0))
                paced_phrases.add(left)
            else:
                # A manual onset needs sufficient connected speech on both
                # sides. Automatically choose an existing phrase boundary.
                index = contained[0]
                offset = words[index].start() if target else left
                if offset < 1 or len(WORD.findall(text[:offset])) < 3 or len(WORD.findall(text[offset:])) < 3:
                    skipped.append('needs_phrase_context')
                    continue
                if offset in delayed_boundaries:
                    continue
                if offset not in boundaries and len(boundaries.keys() - {0, len(text)}) >= MAX_EXTRA_PASSES:
                    skipped.append('needs_phrase_context')
                    continue
                factor, delay = boundaries.get(offset, (1, 0))
                boundaries[offset] = (factor, max(delay, 100 + amount * 2))
                delayed_boundaries.add(offset)
            applied.append(kind)
            edits += 1
            if target:
                break

    if not applied and not take:
        return replace(base, skipped=_list_unique(skipped or ['no_selected_target']))
    cuts = sorted({*boundaries, len(text)})
    replacements = [(words[index].start(), words[index].end(), value) for index, value in sorted(substitutions.items())]
    passages = []
    for left, right in zip(cuts, cuts[1:]):
        value = text[left:right]
        if not value.strip():
            continue
        for start, end, replacement in reversed(replacements):
            if left <= start < right:
                value = value[:start-left] + replacement + value[end-left:]
        speed, delay = boundaries[left]
        passages.append(Passage(value, reference_id, speed, delay))
    take_kind = take['kind'] if take and take['kind'] not in applied else None
    return TraitPlan(tuple(passages), _list_unique([*applied, *([take_kind] if take_kind else [])]),
                     _list_unique(skipped), bool(substitutions), take_kind)


def use_available_take(plan, fallback, unavailable):
    if plan.passages[0].reference_id == fallback or plan.passages[0].reference_id not in unavailable:
        return plan
    return replace(plan, passages=tuple(replace(passage, reference_id=fallback) for passage in plan.passages),
                   applied=tuple(kind for kind in plan.applied if kind != plan.take_kind),
                   skipped=_list_unique((*plan.skipped, 'take_unavailable')), take_kind=None)


def guard_plans(plans, original_texts, reference_ids):
    checker = _text_guard.get()
    if checker and any(plan.rewritten for plan in plans):
        rendered = ''.join(passage.text for plan in plans for passage in plan.passages)
        if not checker(rendered):
            return [TraitPlan((Passage(text, reference),), skipped=('moderation',))
                    for text, reference in zip(original_texts, reference_ids)]
    return plans


def combined_receipt(plans):
    return {
        'applied': list(_list_unique(kind for plan in plans for kind in plan.applied)),
        'skipped': list(_list_unique(reason for plan in plans for reason in plan.skipped)),
        'rewritten': any(plan.rewritten for plan in plans),
    }
