"""Compose approved Clip Farm layouts from a single seek into a local recording."""
from __future__ import annotations

import math
from bisect import bisect_right
from pathlib import Path
import tempfile
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .studio_video_media import LOCAL_INPUT
from .voice_import_source import ImportCancelled, ffmpeg_tool, run_process


Source = Literal["screen", "camera", "camera2", "chat", "object"]
DIMENSIONS = {"vertical": (720, 1280), "landscape": (1280, 720), "square": (720, 720)}
FPS = 30
TIME_TOLERANCE = 0.010


class _Input(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)


class Box(_Input):
    x: float = Field(ge=0, lt=1)
    y: float = Field(ge=0, lt=1)
    w: float = Field(gt=0, le=1)
    h: float = Field(gt=0, le=1)

    @model_validator(mode="after")
    def inside(self):
        if self.x + self.w > 1.0001 or self.y + self.h > 1.0001:
            raise ValueError("Keep the whole rectangle inside the picture.")
        return self


class Panel(Box):
    source: Source
    fit: Literal["cover", "contain", "stretch"] = "cover"


class Keyframe(Box):
    time: float = Field(ge=0)


class Scene(_Input):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    regions: dict[Source, Box] = Field(default_factory=dict)
    track: list[Keyframe] = Field(default_factory=list, max_length=1200)

    @model_validator(mode="after")
    def valid_track(self):
        if self.end <= self.start:
            raise ValueError("Every scene needs a positive length.")
        if self.track:
            if self.track[0].time < self.start - TIME_TOLERANCE or self.track[-1].time > self.end + TIME_TOLERANCE:
                raise ValueError("Keep object tracking points within the scene.")
            if any(a.time >= b.time for a, b in zip(self.track, self.track[1:])):
                raise ValueError("Object tracking points must be in time order.")
        return self


class ClipRender(_Input):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    format: Literal["vertical", "landscape", "square"] = "vertical"
    audio_track: int = Field(default=0, ge=0)
    panels: list[Panel] = Field(min_length=1, max_length=6)
    scenes: list[Scene] = Field(min_length=1, max_length=48)

    @model_validator(mode="after")
    def continuous(self):
        if not 0.499999 <= self.end - self.start <= 300.000001:
            raise ValueError("Choose a clip between half a second and five minutes.")
        if sum(len(scene.track) for scene in self.scenes) > 1200:
            raise ValueError("Keep up to 1,200 object tracking points per clip.")
        previous = self.start
        for scene in self.scenes:
            if abs(scene.start - previous) > TIME_TOLERANCE or scene.end <= previous:
                raise ValueError("Fit the scenes together without gaps or overlaps.")
            previous = scene.end
        if abs(previous - self.end) > TIME_TOLERANCE:
            raise ValueError("The last scene must finish at the end of the clip.")
        return self


_FULL = Box(x=0, y=0, w=1, h=1)


def _poses(spec, source):
    """Yield a new crop at each change. Track time is absolute, output time starts at zero."""
    for index, scene in enumerate(spec.scenes):
        start = 0 if not index else math.ceil((scene.start - spec.start) * FPS - 1e-6)
        if source != "object" or not scene.track:
            yield start, scene.regions.get(source, _FULL)
            continue
        points = scene.track
        times = [p.time for p in points]
        end = min(scene.end, spec.end)
        for frame in range(start, math.ceil((end - spec.start) * FPS - 1e-6)):
            at = spec.start + frame / FPS
            after = bisect_right(times, at)
            if not after:
                yield frame, points[0]
            elif after == len(points):
                yield frame, points[-1]
                break
            else:
                a, b = points[after - 1], points[after]
                t = (at - a.time) / (b.time - a.time)
                yield frame, Box(x=a.x + t * (b.x - a.x), y=a.y + t * (b.y - a.y),
                                 w=a.w + t * (b.w - a.w), h=a.h + t * (b.h - a.h))


def _commands(spec, panel, width, height, name):
    """Emit only changed parameters. All expressions come from numeric validated geometry."""
    previous = {}
    for frame, box in _poses(spec, panel.source):
        w, h = f"iw*{box.w:.8f}", f"ih*{box.h:.8f}"
        if panel.fit == "cover":
            # Crop in display coordinates before scaling to avoid large intermediate frames.
            w, h = f"min({w},{h}*{width}/{height}/sar)", f"min({h},{w}*sar*{height}/{width})"
        fields = {
            "w": f"min(iw,max(2,{w}))",
            "h": f"min(ih,max(2,{h}))",
            "x": f"iw*{box.x + box.w / 2:.8f}-ow/2",
            "y": f"ih*{box.y + box.h / 2:.8f}-oh/2",
        }
        changed = [f"{name} {key} '{value}'" for key, value in fields.items() if previous.get(key) != value]
        if changed:
            # Straddle a single frame to tolerate timestamp rounding without
            # keeping thousands of old commands active during a long pan.
            interval = f"{max(0, frame - 0.1) / FPS:.6f}-{(frame + 0.5) / FPS:.6f}"
            yield f"{interval} " + ", ".join(changed) + ";\n"
        previous = fields


def _span(position, length, extent):
    # Adjacent panel edges round to the same even pixel on a YUV 4:2:0 grid.
    start = min(extent - 2, 2 * round(position * extent / 2))
    end = min(extent, 2 * round((position + length) * extent / 2))
    return start, max(2, end - start)


def _graph(spec, folder):
    width, height = DIMENSIONS[spec.format]
    count = len(spec.panels)
    inputs = "".join(f"[input{i}]" for i in range(count))
    graph = [f"[0:V:0]fps={FPS}:start_time=0,split={count}{inputs}"]
    for i, panel in enumerate(spec.panels):
        x, w = _span(panel.x, panel.w, width)
        y, h = _span(panel.y, panel.h, height)
        crop = f"crop@panel{i}"
        script = f"panel{i}.txt"
        # A private command file avoids the Windows command-line limit on long tracks.
        with (folder / script).open("w", encoding="ascii") as commands:
            commands.writelines(_commands(spec, panel, w, h, crop))
        # Isolate the scale filter's input link. FFmpeg 7.1 otherwise sees a
        # reconfigured crop size before the frame arrives and can truncate at a cut.
        layout = f"[input{i}]sendcmd=f={script},{crop}=iw:ih:0:0:exact=1,null,"
        if panel.fit == "contain":
            wider = f"gt(dar,{w}/{h})"
            layout += (f"scale=w='if({wider},{w},max(2,trunc({h}*dar/2)*2))':"
                       f"h='if({wider},max(2,trunc({w}/dar/2)*2),{h})':eval=frame,setsar=1,"
                       f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:eval=frame")
        else:
            layout += f"scale={w}:{h}:eval=frame,setsar=1"
        if i == 0:
            graph.append(f"{layout},pad={width}:{height}:{x}:{y}[layer0]")
        else:
            graph.append(f"{layout}[panel{i}]")
            graph.append(f"[layer{i - 1}][panel{i}]overlay={x}:{y}:shortest=1[layer{i}]")
    return ";".join(graph)


def render_clip(source: Path, meta: dict, destination: Path, spec: ClipRender, threads: int, stop, report) -> float:
    """One decode and one audio encode for all scenes. Publish only a completed export."""
    if stop.is_set():
        raise ImportCancelled()
    if spec.end > meta["duration"] + TIME_TOLERANCE:
        raise ValueError("Keep the end of the clip inside the recording.")
    audio = meta["has_audio"]
    if spec.audio_track and (not audio or spec.audio_track >= len(meta.get("audio_tracks", []))):
        raise ValueError("Choose an available audio track from this recording.")
    duration = spec.end - spec.start
    seconds = f"{duration:.6f}"
    workers = str(max(1, threads))
    report(1, "Preparing the approved clip layout.")
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix="clip-") as work:
        folder = Path(work)
        graph = _graph(spec, folder)
        command = [
            ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostdin",
            "-abort_on", "empty_output_stream", "-filter_complex_threads", workers,
            *LOCAL_INPUT, "-threads", workers, "-ss", f"{spec.start:.6f}", "-t", seconds,
            "-i", source.resolve(), "-filter_complex", graph, "-map", f"[layer{len(spec.panels) - 1}]",
            "-threads:v", workers, "-c:v", "libx264", "-crf", "19", "-preset", "veryfast", "-pix_fmt", "yuv420p",
        ]
        if audio:
            command += ["-map", f"0:a:{spec.audio_track}", "-af", "aresample=async=1:first_pts=0,apad",
                        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]
        command += ["-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart",
                    "-stats_period", "1", "-progress", "pipe:1", "-t", seconds, "clip.mp4"]

        def progress(elapsed):
            report(3 + 95 * min(1, elapsed / duration), "Rendering the approved clip.")

        run_process(command, cwd=folder, cancel=stop, timeout=max(120, duration * 10), ffmpeg_elapsed=progress)
        if stop.is_set():
            raise ImportCancelled()
        report(99, "Saving the finished MP4.")
        (folder / "clip.mp4").replace(destination)
    return duration
