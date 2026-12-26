"""Clip Farm audio envelopes, applied on the trimmed source clock."""

from __future__ import annotations

from typing import TYPE_CHECKING

from pydantic import BaseModel, ConfigDict, Field

if TYPE_CHECKING:
    from .studio_clip_render import ClipRender


class ClipAudio(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    volume: float = Field(default=1, ge=0, le=1)
    fade_in: float = Field(default=0, ge=0, le=3)
    fade_out: float = Field(default=0, ge=0, le=3)


def audio_filters(spec: ClipRender) -> list[str]:
    """Run after timestamp correction and trim, before any intro padding."""
    audio = spec.audio
    if audio is None:
        return []
    filters = []
    if audio.volume != 1:
        filters.append(f"volume={audio.volume:.8f}")
    if not audio.volume:
        return filters

    duration = spec.end - spec.start
    fade_in = min(audio.fade_in, duration / 2)
    fade_out = min(audio.fade_out, duration / 2)
    if fade_in:
        filters.append(f"afade=t=in:st=0:d={fade_in:.6f}:curve=tri")
    if fade_out:
        filters.append(f"afade=t=out:st={duration-fade_out:.6f}:d={fade_out:.6f}:curve=tri")
    return filters
