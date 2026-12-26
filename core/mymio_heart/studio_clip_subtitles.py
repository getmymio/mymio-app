"""Clip Farm subtitle edits use absolute source time. Export only the visible cut."""
from __future__ import annotations

from functools import lru_cache
from typing import Annotated, Literal

from PIL import ImageFont
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .voice_import_source import ImportCancelled

Color = Annotated[str, Field(pattern=r"^#[a-fA-F0-9]{6}$")]
Transition = Literal["cut", "fade", "rise", "slide", "zoom"]


class _Input(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)


class SubtitleWord(_Input):
    start: float = Field(ge=0, le=14400)
    end: float = Field(gt=0, le=14400)
    text: str = Field(min_length=1, max_length=100)
    effect: Literal["plain", "highlight", "pop", "underline", "hide"] | None = None
    color: Color | None = None

    @field_validator("text")
    @classmethod
    def printable(cls, value):
        if not value.strip() or any(ord(c) < 32 or c in "\x7f\x85\u2028\u2029" for c in value):
            raise ValueError("Each subtitle word needs text on a single line.")
        return value.strip()

    @model_validator(mode="after")
    def ordered(self):
        if self.end <= self.start:
            raise ValueError("End each subtitle word after it begins.")
        return self


class SubtitleLine(_Input):
    words: list[SubtitleWord] = Field(min_length=1, max_length=50)
    transition: Transition | None = None


class Subtitles(_Input):
    enabled: bool
    lines: list[SubtitleLine] = Field(max_length=1500)
    position: Literal["top-left", "top-center", "top-right", "middle-left", "middle-center",
                      "middle-right", "bottom-left", "bottom-center", "bottom-right"] = "bottom-center"
    size: int = Field(default=42, ge=22, le=68)
    color: Color = "#FFFFFF"
    accent: Color = "#FFE148"
    background: Literal["outline", "plate", "shadow"] = "outline"
    font: Literal["sans", "heavy", "mono"] = "sans"
    uppercase: bool = False
    effect: Literal["plain", "highlight", "pop", "underline", "reveal", "solo"] = "highlight"
    transition: Transition = "fade"
    duration: int = Field(default=180, ge=60, le=600)

    @model_validator(mode="after")
    def ordered(self):
        if sum(len(line.words) for line in self.lines) > 3500:
            raise ValueError("Keep at most 3,500 subtitle words per clip.")
        end = 0.
        for line in self.lines:
            for word in line.words:
                if word.start < end:
                    raise ValueError("Keep subtitle lines and words in time order without overlaps.")
                end = word.end
        return self

    def visible(self, start, end):
        # Keep the source timing in saved edits so extending a cut brings its words back.
        for line in self.lines:
            if line.words[0].start >= end:
                break
            words = [w for w in line.words if w.effect != "hide" and w.start < end and w.end > start]
            if words:
                yield words, line.transition or self.transition


def _space(text):
    return "" if text[0] in ",.!?:;" else " "


def edited_cues(spec):
    for words, _ in spec.subtitles.visible(spec.start, spec.end):
        yield {"start": max(spec.start, words[0].start), "end": min(spec.end, words[-1].end),
               "text": "".join(_space(w.text) + w.text for w in words).strip()}


# Match canvas font sizes. libass uses the font's ascent + descent as its
# nominal height while canvas and Pillow use the em. Measure at a fixed scale.
_FONTS = {
    "sans": ("arialbd.ttf", "Arial", "LiberationSans-Bold.ttf", "DejaVuSans-Bold.ttf"),
    "heavy": ("ariblk.ttf", "Arial Black", "DejaVuSans-Bold.ttf", "Arial Black.ttf"),
    "mono": ("courbd.ttf", "Courier New", "LiberationMono-Bold.ttf", "DejaVuSansMono-Bold.ttf"),
}


@lru_cache(maxsize=3)
def _font(name):
    primary, family, *alternatives = _FONTS[name]
    for path in [primary, *alternatives]:
        try:
            font = ImageFont.truetype(path, 256)
            return font, family if path == primary else font.getname()[0]
        except OSError:
            continue
    return ImageFont.load_default(size=256), family


def _rows(words, style, width, height):
    """Wrap once, reserving room for the widest active pop so lines never jitter."""
    font, _ = _font(style.font)
    items = []
    for w in words:
        text = w.text.upper() if style.uppercase else w.text
        items.append((w, text, font.getlength(text) / 256))
    space = font.getlength(" ") / 256
    size = style.size
    while True:
        limit = width * .88 / size
        rows, row, used, extra = [], [], 0., 0.
        for word, text, length in items:
            boost = .15 if (word.effect or style.effect) == "pop" else 0.
            padding = space if row and _space(text) else 0.
            if row and used + padding + length + max(extra, boost*length) > limit:
                rows.append(row)
                row, used, extra, padding = [], 0., 0., 0.
            if length * (1 + boost) > limit and size > 14:
                break
            # Very long unbroken words must fit even at the minimum font size.
            while length * (1 + boost) > limit and len(text) > 1:
                left, right = 1, len(text)
                while left + 1 < right:
                    mid = (left + right) // 2
                    if font.getlength(text[:mid]) / 256 * (1 + boost) <= limit:
                        left = mid
                    else:
                        right = mid
                rows.append([(word, text[:left], font.getlength(text[:left]) / 256)])
                text = text[left:]
                length = font.getlength(text) / 256
            row.append((word, text, length))
            used += padding + length
            extra = max(extra, length * boost)
        else:
            rows.append(row)
            if len(rows) <= 3 or size == 14:
                return rows, min(size, height * .8 / len(rows) / 1.2)
        size = max(14, size - 2)


def _bgr(color):
    return f"&H{color[5:7]}{color[3:5]}{color[1:3]}&"


def _literal(text):
    # ASS interprets braces as override tags and \N, \n, \h as layout.
    # A zero-width word joiner preserves a real slash without activating a command.
    return text.replace("\\", "\\\u2060").replace("{", r"\{").replace("}", r"\}")


def _clock(ticks):
    seconds, centis = divmod(ticks, 100)
    minutes, seconds = divmod(seconds, 60)
    return f"{minutes//60}:{minutes%60:02d}:{seconds:02d}.{centis:02d}"


def _motion(transition, x, y, size, duration, length, elapsed):
    """Share the line's transition clock across all word changes."""
    position = rf"\pos({x:.2f},{y:.2f})"
    if transition == "cut":
        return position
    d = min(duration, int(length * .4))
    fade = rf"\fade(255,0,255,{-elapsed},{d-elapsed},{length-d-elapsed},{length-elapsed})"
    if elapsed < d:
        amount = 1 - elapsed/d
        if transition in ("rise", "slide"):
            dx = -size*.6*amount if transition == "slide" else 0.
            dy = size*.6*amount if transition == "rise" else 0.
            position = rf"\move({x+dx:.2f},{y+dy:.2f},{x:.2f},{y:.2f},0,{d-elapsed})"
        elif transition == "zoom":
            z = 100 - 20*amount
            position += rf"\fscx{z:.2f}\fscy{z:.2f}\t(0,{d-elapsed},\fscx100\fscy100)"
    return position + fade


def _row_text(row, style, active, at, size):
    fragments = []
    for word, label, _ in row:
        if style.effect == "reveal" and word.start > at:
            # Reserve the space for upcoming words as the text is revealed.
            override = rf"\1a&HFF&\3a&HFF&\4a&HFF&\fs{size:.3f}"
        else:
            effect = (word.effect or style.effect) if word is active else "plain"
            emphasis = effect in ("highlight", "pop", "underline")
            color = word.color or (style.accent if emphasis else style.color)
            scale = 1.15 if effect == "pop" else 1
            override = rf"\1c{_bgr(color)}\u{int(effect == 'underline')}\fs{size*scale:.3f}"
        fragments.append((_space(label) if fragments else "") + "{" + override + "}" + _literal(label))
    return "".join(fragments)


def _plate(row, active, style, size, space, multiple):
    # libass boxed text overpaints descenders in adjacent rows. Put plates on
    # their own layer beneath all letters and keep inter-word padding uniform.
    width = 0.
    for word, label, length in row:
        if width and _space(label):
            width += space
        pop = active is word and (word.effect or style.effect) == "pop"
        width += length * (1.15 if pop else 1.)
    w = round(width * size + 12)
    h = round(min(size + 12, size * 1.2) if multiple else size + 12)
    return rf"\p1\1c&H000000&\1a&H33&}}m 0 0 l {w} 0 {w} {h} 0 {h}"


def _events(spec, width, height, stop):
    style = spec.subtitles
    vertical, horizontal = style.position.split("-")
    align, x = {"left": (4, width*.06), "center": (5, width*.5), "right": (6, width*.94)}[horizontal]
    font, _ = _font(style.font)
    factor = sum(font.getmetrics()) / 256
    space = font.getlength(" ") / 256
    # Center the visible glyphs on the same baseline as canvas' middle
    # alignment. The font's line box also includes invisible space above them.
    baseline = {"heavy": .115, "sans": .06, "mono": .035}[style.font]

    def tick(t):
        return round((min(spec.end, max(spec.start, t)) - spec.start) * 100)

    for words, transition in style.visible(spec.start, spec.end):
        if stop.is_set():
            raise ImportCancelled()
        first, last = tick(words[0].start), tick(words[-1].end)
        if first == last:
            continue
        fixed = None if style.effect == "solo" else _rows(words, style, width, height)
        changes = {first, last}
        for w in words:
            if (w.effect or style.effect) != "plain" or style.effect in ("solo", "reveal"):
                changes.add(tick(w.start))
                changes.add(tick(w.end))
        points = sorted(changes)
        for a, b in zip(points, points[1:]):
            active = next((w for w in words if tick(w.start) <= a < tick(w.end)), None)
            if not fixed and active is None:
                continue
            rows, size = fixed or _rows([active], style, width, height)
            line_height = size * 1.2
            h = line_height * len(rows)
            top = {"top": height*.1, "middle": (height-h)/2, "bottom": height*.9-h}[vertical]
            at = spec.start + (a+.5)/100
            for index, row in enumerate(rows):
                if style.effect == "reveal" and row[0][0].start > at:
                    continue
                y = top + (index+.5)*line_height
                params = size, style.duration, (last-first)*10, (a-first)*10
                event = rf"{_clock(a)},{_clock(b)},Caption,,0,0,0,,{{\an{align}"
                if style.background == "plate":
                    plate = _plate(row, active, style, size, space, len(rows) > 1)
                    yield f"Dialogue: 0,{event}{_motion(transition, x, y, *params)}{plate}"
                elif style.background == "outline":
                    event += rf"\bord{max(2, size*.07):.2f}"
                motion = _motion(transition, x, y - size*baseline, *params)
                label = _row_text(row, style, active, at, size*factor)
                yield f"Dialogue: 1,{event}{motion}}}{label}"


def write_ass(path, spec, width, height, stop):
    """Use a private UTF-8 file. No user text or colors enter the filter graph."""
    style = spec.subtitles
    if not style or not style.enabled:
        return False
    events = _events(spec, width, height, stop)
    first = next(events, None)
    if not first:
        return False
    _, family = _font(style.font)
    outline, shadow = {"plate": (0, 0), "outline": (max(2, style.size*.07), 0),
                       "shadow": (2, 3)}[style.background]
    with path.open("w", encoding="utf-8", newline="\n") as out:
        out.write(f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
WrapStyle: 2
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,{family},{style.size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,{outline:.2f},{shadow},5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
{first}
""")
        for event in events:
            out.write(event + "\n")
    return True
