"""Locate Twitch crowd reactions without copying chat text into suggestions."""
from __future__ import annotations

from collections import Counter
import math
import re
from typing import Annotated, Literal
import unicodedata

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from .voice_import_source import ImportCancelled


Signal = Literal["activity", "hype", "laughter", "surprise", "clip", "custom"]
Phrase = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]


class ChatScan(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    version: str = Field(pattern="^[a-f0-9]{32}$")
    mode: Literal["only", "combined"] = "only"
    offset: float = Field(default=0, ge=-14400, le=14400)
    delay: float = Field(default=3, ge=0, le=30)
    min_viewers: int = Field(default=2, ge=1, le=50)
    signals: list[Signal] = Field(default_factory=lambda: ["activity", "hype", "laughter", "surprise", "clip"],
                                  min_length=1, max_length=6)
    phrases: list[Phrase] = Field(default_factory=list, max_length=30)

    @model_validator(mode="after")
    def validate_signals(self):
        if "custom" in self.signals and not self.phrases:
            raise ValueError("Add at least one custom chat phrase.")
        if len(set(self.signals)) != len(self.signals):
            raise ValueError("Choose each Twitch signal only once.")
        return self


_WINDOW = 6
_BOTS = {"nightbot", "streamelements", "streamlabs", "moobot", "fossabot", "wizebot",
         "sery_bot", "botrix", "soundalerts", "tangia", "commanderroot"}
_POLISH = str.maketrans("ąćęłńóśźż", "acelnoszz")
_LABELS = {"activity": "Chat spike", "laughter": "Chat laughter", "hype": "Chat hype",
           "surprise": "Chat surprise", "custom": "Custom chat phrase", "clip": "Clip requests"}
_MATCH = {
    "laughter": re.compile(r"\b(?:(?:kekw)+w*|kek|(?:lulw?)+|omegalul+|lol+|lmao+|rofl|x+d+|(?:ha){2,}h?|"
                           r"(?:he){2,}|pepelaugh|gigachuckle|icant|beka|padlem|padlam)\b|[😂🤣💀]"),
    "hype": re.compile(r"\b(?:(?:pog)+g*|pog(?:champ|u|gers|crazy)|let(?:['’]?s)? go+|hype+|jazda+|"
                       r"jedziemy+|dawaj+|sztos+|brawo+|gg+|ggez|clutch|gigachad|pepejam)\b|"
                       r"^w+[ !]*$|[🔥👏🎉]"),
    "surprise": re.compile(r"\b(?:omg+|wtf+|wow+|no way+|what+|monka[swh]+|cooo+|"
                           r"o kurde|nie wierze|co tu sie stalo|niemozliwe|o moj boze)\b|[😱🤯😮]|\?{3}"),
    "clip": re.compile(r"(?<!\w)!(?:clip|klip)\b|\b(?:clip (?:it|that|this)|clipuj(?:cie)?|"
                       r"klipuj(?:cie)?|zrob(?:cie)? klip|daj(?:cie)? klip|ktos klip)\b|^(?:clip|klip)[ !?]*$"),
}


def _normalize(text):
    text = unicodedata.normalize("NFKC", text).casefold().translate(_POLISH)
    return " ".join(text.split())


def _check(stop):
    if stop.is_set():
        raise ImportCancelled()


def _bursts(rows, kind, cfg, duration, stop):
    """Count distinct viewers in a sliding window against neighboring six-second periods."""
    # Fixed periods estimate the local audience without letting a heavy poster
    # inflate the baseline. Exclude both periods touched by the moving window.
    baseline = Counter(period for period, _ in {(int(t // _WINDOW), name) for t, name in rows})
    periods = int(duration // _WINDOW)
    viewers = Counter()
    left = 0
    bucket = -1
    for right, (when, name) in enumerate(rows):
        if right % 512 == 0:
            _check(stop)
        while rows[left][0] <= when - _WINDOW:
            old = rows[left][1]
            viewers[old] -= 1
            if not viewers[old]:
                del viewers[old]
            left += 1
        viewers[name] += 1
        count = len(viewers)
        if count < cfg.min_viewers:
            continue
        current = int(when // _WINDOW)
        if current != bucket:
            bucket = current
            samples = [baseline[i] for i in range(max(0, bucket-6), min(periods, bucket+6))
                       if i != bucket and i != bucket-1]
            # A short recording may have no independent baseline. Comparing
            # against the first half of the same burst would undercount it.
            if samples:
                normal = sum(samples) / len(samples)
            elif periods >= 2:
                normal = min(baseline[0], baseline[1])
            else:
                normal = 0
        if kind == "activity":
            if count < max(2, normal * 1.8):
                continue
            base = 59
        elif kind in ("clip", "custom"):
            base = 80
        else:
            if normal and count < normal * 1.5:
                continue
            base = 69
        # Weight the number of independent participants, never the number of
        # times an emote was pasted. A crowd surge gets more credit on a quiet feed.
        score = min(100, round(base + 8 * math.log2(1 + count / (1 + normal))))
        yield when, score, count, right-left+1, kind


def analyze(entries, cfg: ChatScan, duration: float, stop) -> list[dict]:
    """Return reaction times on the source clock, retaining no names or message content."""
    _check(stop)
    streams = {kind: [] for kind in cfg.signals}
    rules = {kind: pattern for kind, pattern in _MATCH.items() if kind in streams}
    if "custom" in streams:
        terms = "|".join(re.escape(_normalize(word)) for word in cfg.phrases)
        rules["custom"] = re.compile(r"(?<!\w)(?:" + terms + r")(?!\w)")
    for i, entry in enumerate(entries):
        if i % 512 == 0:
            _check(stop)
        if entry["platform"] != "twitch":
            continue
        when = round(entry["time"] + cfg.offset, 3)
        if not 0 <= when < duration:
            continue
        name = _normalize(entry["author"])
        if not name or name in _BOTS:
            continue
        text = _normalize(entry["text"])
        if not text:
            continue
        command = text.startswith("!") and len(text) > 1 and text[1].isalnum()
        if "activity" in streams and not command:
            streams["activity"].append((when, name))
        for kind, rule in rules.items():
            if command and kind != "custom" and not (kind == "clip" and rule.match(text)):
                continue
            if rule.search(text):
                streams[kind].append((when, name))

    bursts = []
    for kind, rows in streams.items():
        _check(stop)
        rows.sort()
        bursts.extend(_bursts(rows, kind, cfg, duration, stop))

    # Merge adjacent reactions for at most two windows. A steady chain of
    # overlapping reactions must not swallow the rest of the recording.
    # Prefer the better-supported reaction, then the earliest equally strong one.
    groups = []
    previous = group_start = -math.inf
    for hit in sorted(bursts):
        when = hit[0]
        if when - previous >= _WINDOW or when - group_start >= 2 * _WINDOW:
            groups.append(hit)
            group_start = when
        elif hit[1:3] > groups[-1][1:3]:
            groups[-1] = hit
        previous = when
    _check(stop)
    result = []
    for when, score, count, messages, kind in groups:
        viewers = "viewer" if count == 1 else "viewers"
        posts = "message" if messages == 1 else "messages"
        reason = f"{count} Twitch {viewers} sent {messages} matching {posts} within {_WINDOW} seconds."
        result.append(dict(time=max(0., round(when-cfg.delay, 3)), chat_time=when,
                           messages=messages, viewers=count, score=score, signal=_LABELS[kind], reason=reason))
    return result
