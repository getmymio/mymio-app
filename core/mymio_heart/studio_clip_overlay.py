"""Paint timed chat in the final composition, independently of recorded chat crops."""
from __future__ import annotations

from bisect import bisect_right
from functools import lru_cache
from pathlib import Path
import re
from typing import Literal

from PIL import Image, ImageDraw, ImageFont
from pydantic import BaseModel, ConfigDict, Field

from .voice_import_source import ImportCancelled


class Replay(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    version: str = Field(pattern=r"^[a-f0-9]{32}$")
    style: Literal["twitch", "youtube", "kick", "x", "tiktok", "instagram"] = "twitch"
    position: Literal["top-left", "top-right", "bottom-left", "bottom-right"] = "bottom-left"
    offset: float = Field(default=0, ge=-14400, le=14400)
    count: int = Field(default=4, ge=2, le=7)
    hold: int = Field(default=15, ge=4, le=60)
    anonymous: bool = False


# Same 420px logical canvas as the interactive preview. Never pass message text
# through a shell, an FFmpeg filter expression or a subtitle markup parser.
THEMES = {
    "twitch": ("Stream Chat", "#c5a3ff", "#18181be9"),
    "youtube": ("Live chat", "#ff5252", "#101010ed"),
    "kick": ("CHAT", "#53fc18", "#101318ee"),
    "x": ("Live replies", "#48b2ff", "#04080eef"),
    "tiktok": ("LIVE", "#ff4164", None),
    "instagram": ("Live", "#ff81b0", None),
}
COLORS = ("#c8aaff", "#78e1fb", "#ffad79", "#82edbb", "#fc95bf", "#ffe287")
WIDTH, HEADER, ROW = 420, 44, 58


@lru_cache(maxsize=6)
def _font(bold=False):
    for font in (("segoeuib.ttf", "DejaVuSans-Bold.ttf", "Arial Bold.ttf") if bold else
                 ("segoeui.ttf", "DejaVuSans.ttf", "Arial.ttf")):
        try:
            return ImageFont.truetype(font, 19 if bold else 18)
        except OSError:
            continue
    return ImageFont.load_default(size=18)


def _fit(text, font, width):
    if font.getlength(text) <= width:
        return text
    lo, hi = 0, len(text)
    while lo + 1 < hi:
        mid = (lo + hi) // 2
        if font.getlength(text[:mid] + "…") <= width:
            lo = mid
        else:
            hi = mid
    return text[:lo] + "…"


def _message(draw, image, row, emotes, x, y, font):
    text = row["text"]
    edge = WIDTH - 18
    if emotes and row.get("platform") == "twitch" and any(t in emotes for t in text.split()):
        runs = re.findall(r"\s+|\S+", text)
        for i, run in enumerate(runs):
            art = emotes.get(run)
            width = art.width if art else font.getlength(run)
            reserve = font.getlength("…") if i + 1 < len(runs) else 0
            if x + width + reserve > edge:
                # Keep images whole. A partial token looks like a different code.
                tail = "…" if art else _fit("".join(runs[i:]), font, edge-x)
                draw.text((x, y), tail, "#ffffff", font)
                break
            if art:
                image.alpha_composite(art, (round(x), y+(24-art.height)//2))
            else:
                draw.text((x, y), run, "#ffffff", font)
            x += width
    else:
        draw.text((x,y), _fit(text, font, edge-x), "#ffffff", font)


def draw_replay(options, rows, emotes=None):
    style = options.style
    heading, accent, background = THEMES[style]
    height = HEADER + options.count * ROW + 8
    image = Image.new("RGBA", (WIDTH, height))
    if not rows:
        return image
    draw = ImageDraw.Draw(image)
    bold, normal = _font(True), _font()
    if background:
        draw.rounded_rectangle((0, 0, WIDTH-1, height-1), 3 if style == "kick" else 15, background)
        draw.rectangle((0, HEADER-3, WIDTH-1, HEADER-2), "#ffffff34")
        if style == "kick":
            draw.rectangle((0, 0, 4, height-1), accent)
        draw.ellipse((17, 16, 26, 25), accent)
        draw.text((36, 8), heading, "#ffffff", bold)
    else:
        draw.rounded_rectangle((8, 3, 80, 36), 9, accent)
        draw.text((22, 6), heading, "#ffffff", bold)
    for index, row in enumerate(rows):
        y = HEADER + index * ROW
        author = "Viewer" if options.anonymous else row["author"]
        tone = COLORS[sum(ord(c) for c in author) % len(COLORS)]
        if not options.anonymous and row.get("color"):
            tone = row["color"]
        if not background:
            draw.rounded_rectangle((3, y, WIDTH-4, y+54), 25 if style == "tiktok" else 12, "#060912c9")
        if style in ("twitch", "kick"):
            x = 17
        else:
            x = 61
            draw.ellipse((11, y+7, 51, y+47), tone, outline=accent if not background else None, width=3)
            draw.text((31, y+26), author[:1].upper(), "#17171a", bold, anchor="mm")
        if style == "x":
            draw.line((x, y+55, WIDTH-14, y+55), "#64758277")
        draw.text((x, y+1), _fit(author, bold, WIDTH-x-18), tone if style != "kick" else accent, bold)
        _message(draw, image, row, emotes, x, y+26, normal)
    return image


def prepare_replay(folder: Path, spec, entries, width, height, stop, emotes=None):
    """Write only changed overlays, at most five per second, independent of chat traffic."""
    options = spec.chat
    times = [e["time"] for e in entries]
    panel = next((p for p in spec.panels if p.source == "chat"), None)
    h = HEADER + options.count * ROW + 8
    if panel:
        scale = min(panel.w * width / WIDTH, panel.h * height / h)
        x = width * (panel.x + panel.w / 2) - WIDTH * scale / 2
        y = height * (panel.y + panel.h / 2) - h * scale / 2
    else:
        scale = min(1, width * .60 / WIDTH, height * .65 / h)
        x = 22 if options.position.endswith("left") else width - 22 - WIDTH * scale
        y = 22 if options.position.startswith("top") else height - 22 - h * scale
    previous = None
    lines = ["ffconcat version 1.0"]
    for tick in range(int((spec.end - spec.start) * 5) + 1):
        if stop.is_set():
            raise ImportCancelled()
        now = spec.start + tick / 5 - options.offset
        last = bisect_right(times, now + 1e-7)
        first = max(last - options.count, bisect_right(times, now - options.hold + 1e-7))
        if previous == (first, last):
            continue
        if previous is not None:
            lines.append(f"duration {(tick-prev_tick)/5:.3f}")
        previous, prev_tick = (first, last), tick
        name = f"chat{tick}.png"
        draw_replay(options, entries[first:last], emotes).save(folder/name, compress_level=1)
        lines.append(f"file {name}")
    (folder/"chat.ffconcat").write_text("\n".join(lines)+"\n", encoding="ascii")
    return round(x), round(y), max(2, round(WIDTH*scale)), max(2, round(h*scale))
