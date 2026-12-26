"""Create the same still frames for Clip Farm previews and finished videos."""
from __future__ import annotations

from functools import lru_cache
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal

import regex
from PIL import Image, ImageDraw, ImageEnhance, ImageFont, ImageOps
from pydantic import BaseModel, ConfigDict, Field

from .studio_clip_subtitles import Color

MAX_IMAGE_BYTES = 8 * 1024 * 1024
_UNAVAILABLE = "This screen image is missing or unreadable. Upload it again or remove it."
_INVALID = "Choose a still PNG, JPEG or WebP image up to 16 megapixels and 8 MiB."


class ClipScreen(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)

    enabled: bool = True
    duration: float = Field(default=2., ge=.5, le=10, multiple_of=.1)
    transition: Literal[
        "cut", "fade", "crossfade", "wipeleft", "wiperight", "wipeup", "wipedown",
        "slideleft", "slideright", "slideup", "slidedown", "iris", "diagonal", "blinds",
    ] = "fade"
    transition_seconds: float | None = Field(default=None, ge=.1, le=1., multiple_of=.1)
    title: str = Field(default="", max_length=100)
    subtitle: str = Field(default="", max_length=180)
    background: Color = "#111827"
    color: Color = "#FFFFFF"
    position: Literal["top", "center", "bottom"] = "center"
    image: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    fit: Literal["contain", "cover"] = "cover"
    shade: int = Field(default=30, ge=0, le=90)

    @property
    def join_seconds(self) -> float:
        """Only use the inner edge of a screen, leaving at least half of it still."""
        if not self.enabled or self.transition in ("cut", "fade"):
            return 0.
        return min(self.transition_seconds or .4, int(round(self.duration * 10)) // 2 / 10)

    def join_filter(self, intro: bool) -> str:
        """Reveal the held clip under an intro or cover it with an outro."""
        transition = self.transition
        if transition.startswith("slide"):
            transition = ("reveal" if intro else "cover") + transition[5:]
        if transition == "crossfade":
            transition = "fade"
        # P is the outgoing fraction. X and Y are normalized independently of the layout.
        masks = {
            "iris": "hypot((X-W/2),(Y-H/2))/hypot(W/2,H/2)",
            "diagonal": "(X/W+Y/H)/2",
            "blinds": "mod(X*8/W,1)",
        }
        if transition in masks:
            return f"custom:expr='if(lt({masks[transition]},1-P),B,A)'"
        return transition


def _image_path(folder: Path, digest: str) -> Path:
    root = folder.resolve() / "clip-screens"
    path = root / f"{digest}.png"
    if path.is_symlink() or path.resolve().parent != root:
        raise ValueError(_UNAVAILABLE)
    return path


def check_image(folder: Path, card: ClipScreen | None) -> None:
    if card and card.enabled and card.image and not _image_path(folder, card.image).is_file():
        raise ValueError(_UNAVAILABLE)


def save_image(folder: Path, data: bytes) -> str:
    if not 0 < len(data) <= MAX_IMAGE_BYTES:
        raise ValueError(_INVALID)
    try:
        with Image.open(BytesIO(data), formats=("PNG", "JPEG", "WEBP")) as original:
            if (original.width * original.height > 16_000_000 or max(original.size) > 8192
                    or getattr(original, "n_frames", 1) != 1):
                raise ValueError(_INVALID)
            ImageOps.exif_transpose(original, in_place=True)
            # Keep a normalized still large enough for all Clip Farm output ratios.
            image = original.convert("RGBA")
            image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
            image.info.clear()
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
        raise ValueError(_INVALID) from error

    digest = sha256(data).hexdigest()
    path = _image_path(folder, digest)
    pending = None
    try:
        path.parent.mkdir(exist_ok=True)
        with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            pending = Path(stream.name)
            image.save(stream, "PNG")
        pending.replace(path)
    except OSError as error:
        raise ValueError("Cannot save the screen image. Check free disk space and try again.") from error
    finally:
        if pending:
            pending.unlink(missing_ok=True)
    return digest


@lru_cache(maxsize=32)
def _font(size: int, bold: bool):
    names = (("segoeuib.ttf", "arialbd.ttf", "DejaVuSans-Bold.ttf", "Arial Bold.ttf") if bold else
             ("segoeui.ttf", "arial.ttf", "DejaVuSans.ttf", "Arial.ttf"))
    for name in names:
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default(size)


def _wrap(text, font, width):
    lines = []
    for paragraph in text.splitlines():
        line = ""
        for word in paragraph.split():
            if line and font.getlength(line + " " + word) > width:
                lines.append(line)
                line = ""
            if font.getlength(word) <= width:
                line = f"{line} {word}".strip()
                continue
            # Even a long handle or URL must fit a portrait frame.
            for cluster in regex.findall(r"\X", word):
                if line and font.getlength(line + cluster) > width:
                    lines.append(line)
                    line = ""
                line += cluster
        if line:
            lines.append(line)
    return "\n".join(lines)


def _paint_text(frame, card):
    width, height = frame.size
    draw = ImageDraw.Draw(frame)
    size = round(min(width, height) * .095)
    while size > 0:
        blocks = []
        for text, bold in ((card.title, True), (card.subtitle, False)):
            if not text.strip():
                continue
            font = _font(size if bold else max(1, round(size * .54)), bold)
            wrapped = _wrap(text, font, width * .85)
            style = dict(font=font, spacing=round(size * .14), align="center")
            x0, y0, x1, y1 = draw.multiline_textbbox((0, 0), wrapped, **style)
            blocks.append((wrapped, style, (x0 + x1) / 2, y0, y1 - y0))
        gap = round(size * .4)
        total = sum(block[-1] for block in blocks) + (gap if len(blocks) > 1 else 0)
        if total <= height * .8:
            break
        size = int(size * .88)
    else:
        raise ValueError("Use fewer line breaks to fit the text on the screen.")
    margin = round(height * .1)
    y = {"top": margin, "center": (height - total) // 2, "bottom": height - total - margin}[card.position]
    for wrapped, style, mid, top, line_height in blocks:
        x = round(width / 2 - mid)
        if card.image:
            draw.multiline_text((x, y - top + 2), wrapped, fill="black", **style)
        draw.multiline_text((x, y - top), wrapped, fill=card.color, **style)
        y += line_height + gap


def screen_png(folder: Path, card: ClipScreen, width: int, height: int) -> bytes:
    frame = Image.new("RGB", (width, height), card.background)
    if card.image:
        try:
            with Image.open(_image_path(folder, card.image), formats=("PNG",)) as source:
                if max(source.size) > 2048 or source.mode != "RGBA":
                    raise ValueError(_UNAVAILABLE)
                if card.fit == "cover":
                    photo = ImageOps.fit(source, frame.size, method=Image.Resampling.LANCZOS)
                else:
                    scale = min(width / source.width, height / source.height)
                    size = tuple(max(1, round(edge * scale)) for edge in source.size)
                    photo = source.resize(size, Image.Resampling.LANCZOS)
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
            raise ValueError(_UNAVAILABLE) from error
        if card.shade:
            photo = ImageEnhance.Brightness(photo).enhance(1 - card.shade / 100)
        frame.paste(photo, ((width - photo.width) // 2, (height - photo.height) // 2), photo)
    if card.title.strip() or card.subtitle.strip():
        _paint_text(frame, card)
    buffer = BytesIO()
    frame.save(buffer, "PNG", compress_level=2)
    return buffer.getvalue()
