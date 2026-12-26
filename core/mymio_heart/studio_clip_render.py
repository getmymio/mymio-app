"""Compose approved Clip Farm layouts from a single seek into a local recording."""
from __future__ import annotations

import math
from bisect import bisect_right
from pathlib import Path
import tempfile
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .studio_video_media import LOCAL_INPUT, clip_audio_args
from .studio_clip_overlay import Replay, prepare_replay
from .studio_clip_effects import ClipEffects, camera_move, grade
from .studio_clip_audio import ClipAudio, audio_filters
from .studio_clip_screens import ClipScreen, screen_png
from .studio_clip_subtitles import Subtitles, write_ass
from .voice_import_source import ImportCancelled, MediaToolError, ffmpeg_tool, run_process


Source = Literal["screen", "camera", "camera2", "chat", "object"]
DIMENSIONS = {"vertical": (720, 1280), "landscape": (1280, 720), "square": (720, 720)}
FPS = 30
TIME_TOLERANCE = 0.010


class ClipError(ValueError):
    public_clip_error = True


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
    # Keep unedited saved layouts compact. Absent controls follow the source
    # at its native zoom, with a centered crop.
    follow: bool | None = None
    zoom: float | None = Field(default=None, ge=1, le=3)
    focus_x: float | None = Field(default=None, ge=0, le=1)
    focus_y: float | None = Field(default=None, ge=0, le=1)


class Keyframe(Box):
    time: float = Field(ge=0)


Track = Annotated[list[Keyframe], Field(max_length=1200)]


class Scene(_Input):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    regions: dict[Source, Box] = Field(default_factory=dict)
    track: Track = Field(default_factory=list)
    camera_tracks: dict[Literal["camera", "camera2"], Track] | None = None

    def path(self, source: Source):
        return self.track if source == "object" else (self.camera_tracks or {}).get(source, [])

    @model_validator(mode="after")
    def valid_track(self):
        if self.end <= self.start:
            raise ValueError("Every scene needs a positive length.")
        for name in ("object", "camera", "camera2"):
            points = self.path(name)
            if not points:
                continue
            if points[0].time < self.start - TIME_TOLERANCE or points[-1].time > self.end + TIME_TOLERANCE:
                raise ValueError(f"Keep {name} tracking points within the scene.")
            if any(a.time >= b.time for a, b in zip(points, points[1:])):
                raise ValueError(f"{name.capitalize()} tracking points must be in time order.")
        return self


class ClipRender(_Input):
    effects: ClipEffects | None = None
    audio: ClipAudio | None = None
    chat: Replay | None = None
    subtitles: Subtitles | None = None
    intro: ClipScreen | None = None
    outro: ClipScreen | None = None
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    format: Literal["vertical", "landscape", "square"] = "vertical"
    audio_track: int = Field(default=0, ge=0)
    panels: list[Panel] = Field(min_length=1, max_length=6)
    scenes: list[Scene] = Field(min_length=1, max_length=48)

    @property
    def intro_duration(self) -> float:
        return self.intro.duration if self.intro and self.intro.enabled else 0.

    @property
    def outro_duration(self) -> float:
        return self.outro.duration if self.outro and self.outro.enabled else 0.

    @property
    def total_duration(self) -> float:
        return self.intro_duration + (self.end - self.start) + self.outro_duration

    @model_validator(mode="after")
    def continuous(self):
        if not 0.499999 <= self.end - self.start <= 300.000001:
            raise ValueError("Choose a clip between half a second and five minutes.")
        for name in ("object", "camera", "camera2"):
            if sum(len(scene.path(name)) for scene in self.scenes) > 1200:
                raise ValueError(f"Keep up to 1,200 {name} tracking points per clip.")
        previous = self.start
        for scene in self.scenes:
            if abs(scene.start - previous) > TIME_TOLERANCE or scene.end <= previous:
                raise ValueError("Fit the scenes together without gaps or overlaps.")
            previous = scene.end
        if abs(previous - self.end) > TIME_TOLERANCE:
            raise ValueError("The last scene must finish at the end of the clip.")
        return self


_FULL = Box(x=0, y=0, w=1, h=1)


def _poses(spec, source, *, follow=True, animated=False):
    """Yield a new crop at each change. Track time is absolute, output time starts at zero."""
    for index, scene in enumerate(spec.scenes):
        start = 0 if not index else math.ceil((scene.start - spec.start) * FPS - 1e-6)
        points = scene.path(source)
        if not follow or not points:
            stop = math.ceil((scene.end - spec.start) * FPS - 1e-6) if animated else start + 1
            for frame in range(start, stop):
                yield frame, scene.regions.get(source, _FULL)
            continue
        times = [p.time for p in points]
        end = min(scene.end, spec.end)
        for frame in range(start, math.ceil((end - spec.start) * FPS - 1e-6)):
            at = spec.start + frame / FPS
            after = bisect_right(times, at)
            if not after:
                yield frame, points[0]
            elif after == len(points):
                yield frame, points[-1]
                if not animated:
                    break
            else:
                a, b = points[after - 1], points[after]
                t = (at - a.time) / (b.time - a.time)
                yield frame, Box(x=a.x + t * (b.x - a.x), y=a.y + t * (b.y - a.y),
                                 w=a.w + t * (b.w - a.w), h=a.h + t * (b.h - a.h))


def _commands(spec, panel, width, height, name):
    """Emit only changed parameters. All expressions come from numeric validated geometry."""
    previous = {}
    base = (panel.zoom or 1, .5 if panel.focus_x is None else panel.focus_x,
            .5 if panel.focus_y is None else panel.focus_y)
    effect = spec.effects
    animate = bool(effect and effect.motion != "none" and effect.amount and panel.source != "chat"
                   and effect.target in ("all", panel.source))
    for frame, box in _poses(spec, panel.source, follow=panel.follow is not False, animated=animate):
        zoom, fx, fy = camera_move(spec, spec.start+frame/FPS, *base) if animate else base
        w, h = f"iw*{box.w/zoom:.8f}", f"ih*{box.h/zoom:.8f}"
        if panel.fit == "cover":
            # Crop in display coordinates before scaling to avoid large intermediate frames.
            w, h = f"min({w},{h}*{width}/{height}/sar)", f"min({h},{w}*sar*{height}/{width})"
        fields = {
            "w": f"min(iw,max(2,{w}))",
            "h": f"min(ih,max(2,{h}))",
            # Zoom and cover use the same anchor, so the two translations
            # collapse to one: (original extent - final extent) * focus.
            "x": f"iw*{box.x + box.w * fx:.8f}-ow*{fx:.8f}",
            "y": f"ih*{box.y + box.h * fy:.8f}-oh*{fy:.8f}",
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


def _graph(spec, folder, replay=None):
    width, height = DIMENSIONS[spec.format]
    count = len(spec.panels)
    inputs = "".join(f"[input{i}]" for i in range(count))
    graph = [f"[0:V:0]fps={FPS}:start_time=0,split={count}{inputs}"]
    # An explicit chat panel participates in the stack. Floating chat stays on top.
    chat_layer = next((i for i, p in enumerate(spec.panels) if p.source == "chat"), count-1)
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
        if panel.source != "chat":
            layout += grade(spec.effects)
        if spec.chat and panel.source == "chat":
            # An imported chat owns this panel. Never show a duplicate source
            # picture (or the old, unredacted chat) while waiting for messages.
            layout += ",drawbox=c=black:t=fill"
        label = "underchat" if replay and i == chat_layer else f"layer{i}"
        if i == 0:
            graph.append(f"{layout},pad={width}:{height}:{x}:{y}[{label}]")
        else:
            graph.append(f"{layout}[panel{i}]")
            graph.append(f"[layer{i - 1}][panel{i}]overlay={x}:{y}:shortest=1[{label}]")
        if replay and i == chat_layer:
            cx, cy, cw, ch = replay
            graph.append(f"[1:v:0]format=rgba,scale={cw}:{ch},setsar=1[chat]")
            graph.append(f"[underchat][chat]overlay={cx}:{cy}:eof_action=repeat[layer{i}]")
    return ";".join(graph)


def _screens(source, folder, spec, body, stop):
    """Join silent screens after composing the clip on its own time base."""
    inputs = []
    graph = []
    intro = spec.intro.join_seconds if spec.intro else 0.
    outro = spec.outro.join_seconds if spec.outro else 0.
    # Hold the already composed boundary frames underneath the transition.
    # Overlap is taken entirely from those holds, so the cut and audio never move.
    frames = math.ceil((spec.end - spec.start) * FPS - 1e-6)
    clip = f"[{body}]format=yuv420p,tpad=stop_mode=clone:stop={frames},trim=end_frame={frames}"
    if intro or outro:
        clip += (f",tpad=start_mode=clone:start={round(intro*FPS)}:stop_mode=clone:stop={round(outro*FPS)},"
                 f"settb=1/{FPS},setpts=N,fps={FPS}")
    graph.append(f"{clip}[cut]")
    parts = ["[cut]"]
    join_at = frames / FPS
    index = 2 if spec.chat else 1
    for name, card in (("intro", spec.intro), ("outro", spec.outro)):
        if not card or not card.enabled:
            continue
        if stop.is_set():
            raise ImportCancelled()
        try:
            png = screen_png(source.parent, card, *DIMENSIONS[spec.format])
        except ValueError as error:
            raise ClipError(str(error)) from error
        (folder / f"{name}.png").write_bytes(png)
        inputs += ["-protocol_whitelist", "file", "-framerate", str(FPS), "-i", f"{name}.png"]
        # Decode each still once. Screen lengths are multiples of three frames.
        frames = round(card.duration * FPS)
        filters = f"[{index}:v:0]format=yuv420p,setsar=1,tpad=stop_mode=clone:stop={frames-1},setpts=N"
        if card.transition == "fade":
            edge = min(.25, card.duration / 3)
            filters += f",fade=in:d={edge:.6f},fade=out:st={(frames-1)/FPS-edge:.6f}:d={edge:.6f}"
        elif card.join_seconds:
            filters += f",fps={FPS}"
        graph.append(f"{filters}[{name}]")
        first = name == "intro"
        if card.join_seconds:
            offset = card.duration - card.join_seconds if first else join_at
            images = f"[intro]{parts[-1]}" if first else f"{parts[-1]}[outro]"
            graph.append(f"{images}xfade=transition={card.join_filter(first)}:"
                         f"duration={card.join_seconds:.6f}:offset={offset:.6f}[joined_{name}]")
            parts[-1] = f"[joined_{name}]"
            join_at += card.duration
        else:
            parts.insert(0 if first else len(parts), f"[{name}]")
        index += 1
    graph.append(f"{''.join(parts)}concat=n={len(parts)}:v=1:a=0[finished]")
    return inputs, ";".join(graph)


def render_clip(source: Path, meta: dict, destination: Path, spec: ClipRender, threads: int, stop, report) -> float:
    """One decode and one audio encode for all scenes. Publish only a completed export."""
    if stop.is_set():
        raise ImportCancelled()
    if spec.end > meta["duration"] + TIME_TOLERANCE:
        raise ValueError("Keep the end of the clip inside the recording.")
    audio = meta["has_audio"]
    if spec.audio_track and (not audio or spec.audio_track >= len(meta.get("audio_tracks", []))):
        raise ValueError("Choose an available audio track from this recording.")
    body = spec.end - spec.start
    duration = spec.total_duration
    workers = str(max(1, threads))
    report(1, "Preparing the approved clip layout.")
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix="clip-") as work:
        folder = Path(work)
        replay = None
        final = f"layer{len(spec.panels) - 1}"
        overlay_input = []
        if spec.chat:
            from .studio_clip_chat import read_chat
            from .studio_clip_emotes import thumbnails
            report(2, "Preparing the timed chat overlay.")
            snapshot = read_chat(source.parent, spec.chat.version)
            replay = prepare_replay(folder, spec, snapshot["entries"], *DIMENSIONS[spec.format], stop,
                                    thumbnails(snapshot.get("emotes")))
            overlay_input = ["-protocol_whitelist", "file", "-f", "concat", "-safe", "1", "-i", "chat.ffconcat"]
        graph = _graph(spec, folder, replay)
        if spec.effects and spec.effects.transition != "cut" and len(spec.scenes) > 1:
            from .studio_clip_transitions import scene_transition_graph
            transition_graph, final = scene_transition_graph(spec, folder, final)
            graph += transition_graph
        captioned = write_ass(folder / "captions.ass", spec, *DIMENSIONS[spec.format], stop)
        if captioned:
            report(3, "Applying timed subtitles to the finished layout.")
            graph += f";[{final}]ass=filename=captions.ass[captioned]"
            final = "captioned"
        if spec.intro_duration or spec.outro_duration:
            report(3, "Preparing the clip screens.")
            inputs, screens = _screens(source, folder, spec, final, stop)
            overlay_input += inputs
            graph += ";" + screens
            final = "finished"
        command = [
            ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostdin",
            "-abort_on", "empty_output_stream", "-filter_complex_threads", workers,
            *LOCAL_INPUT, "-threads", workers, "-ss", f"{spec.start:.6f}", "-t", f"{body:.6f}",
            "-i", source.resolve(), *overlay_input, "-filter_complex", graph, "-map", f"[{final}]",
            "-threads:v", workers, "-c:v", "libx264", "-crf", "19", "-preset", "veryfast", "-pix_fmt", "yuv420p",
        ]
        if audio:
            command += clip_audio_args(spec.audio_track, "192k", intro_seconds=spec.intro_duration,
                                       body_seconds=body if spec.outro_duration else None, effects=audio_filters(spec))
        command += ["-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart",
                    "-stats_period", "1", "-progress", "pipe:1", "-t", f"{duration:.6f}", "clip.mp4"]

        def progress(elapsed):
            report(3 + 95 * min(1, elapsed / duration), "Rendering the approved clip.")

        try:
            run_process(command, cwd=folder, cancel=stop, timeout=max(120, duration * 10), ffmpeg_elapsed=progress)
        except MediaToolError as error:
            if "no such filter: 'ass'" in error.diagnostic_tail.lower():
                raise ClipError("This FFmpeg needs libass for scene transitions and subtitles. Choose Cut, "
                                "disable subtitles in the video and download the SRT separately, or install "
                                "an FFmpeg build with libass.") from error
            raise
        if stop.is_set():
            raise ImportCancelled()
        report(99, "Saving the finished MP4.")
        (folder / "clip.mp4").replace(destination)
    return duration
