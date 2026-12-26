"""Scene handoffs on the existing clip clock, before captions and title cards."""
from __future__ import annotations

import math
from pathlib import Path

from .studio_clip_subtitles import _clock


def _iris(w, h, amount):
    """An inverse circular clip with four cubic arcs in screen coordinates."""
    x, y = w / 2, h / 2
    r = math.hypot(x, y) * (1 - amount)
    d = r * .55228475
    return (rf"\iclip(m {x+r:.2f} {y:.2f} b "
            f"{x+r:.2f} {y+d:.2f} {x+d:.2f} {y+r:.2f} {x:.2f} {y+r:.2f} "
            f"{x-d:.2f} {y+r:.2f} {x-r:.2f} {y+d:.2f} {x-r:.2f} {y:.2f} "
            f"{x-r:.2f} {y-d:.2f} {x-d:.2f} {y-r:.2f} {x:.2f} {y-r:.2f} "
            f"{x+d:.2f} {y-r:.2f} {x+r:.2f} {y-d:.2f} {x+r:.2f} {y:.2f})")


def _mask(kind, amount, incoming, w, h):
    if amount >= 1:
        return ""
    if kind == "iris":
        return _iris(w, h, amount)
    if kind == "shutter":
        edge = round(h * amount / 2)
        return rf"\iclip(0,{edge},{w},{h-edge})"
    if kind in ("wipe_left", "wipe_right"):
        span = round(w * amount)
        x = 0 if (kind == "wipe_left") == incoming else w - span
        return rf"\clip({x},0,{x+span},{h})"
    return rf"\1a&H{round(255 * (1 - amount)):02X}&"


def scene_transition_graph(spec, folder: Path, label: str) -> tuple[str, str]:
    """Draw only the frames around cuts. A single vector track keeps the graph
    bounded even at 48 scenes, with no new stream inputs, seeks or time shifts.
    """
    kind = spec.effects.transition if spec.effects else None
    if not kind or kind == "cut" or len(spec.scenes) < 2:
        return "", label
    from .studio_clip_render import DIMENSIONS, FPS

    width, height = DIMENSIONS[spec.format]
    # Match _poses and paintSceneTransition on the first frame of the incoming scene.
    frames = [math.ceil((s.start-spec.start)*FPS-1e-6) for s in spec.scenes]
    frames.append(math.ceil((spec.end-spec.start)*FPS-1e-6))
    half = math.floor((spec.effects.transition_seconds or .4) * FPS / 2 + .5)
    color = "FFFFFF" if kind == "white" else "000000"
    rect = f"m 0 0 l {width} 0 {width} {height} 0 {height}"
    events = []
    for previous, cut, following in zip(frames, frames[1:], frames[2:]):
        before, after = min(half, (cut-previous)//2), min(half, (following-cut)//2)
        if min(before, after) < 2:
            continue  # Avoid a one-frame flash on sub-four-frame detections.
        for frame in range(cut-before+1, cut+after):
            incoming = frame >= cut
            t = 1 - abs(frame-cut) / (after if incoming else before)
            mask = _mask(kind, t*t*(3-2*t), incoming, width, height)
            # Place boundaries halfway between frames, clear of ASS centisecond rounding.
            start, end = (_clock(round((frame+d)*100/FPS)) for d in (-.5, .5))
            events.append(f"Dialogue: 0,{start},{end},Mask,,0,0,0,,"
                          rf"{{\an7\pos(0,0)\p1{mask}}}{rect}")
    if not events:
        return "", label
    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Mask,Arial,16,&H00{color},&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    (folder / "handoffs.ass").write_text(header + "\n".join(events) + "\n", encoding="ascii")
    return f";[{label}]ass=filename=handoffs.ass[handoffs]", "handoffs"
