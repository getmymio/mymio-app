"""Local media operations for Studio. All paths are service-owned; ranges are source seconds."""
import json
import math
import re

from .engine import subtitle_timestamp
from .studio_room_tone import PCM_INPUT, prepare_tone
from .voice_import_source import ffmpeg_tool, run_process


CONTAINERS = {".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime",
              ".mkv": "video/x-matroska", ".webm": "video/webm"}
LOCAL_INPUT = ["-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,matroska,webm"]


def inspect_source(source):
    # Windows bootstrap includes FFmpeg alone. Probe the actual container, never the client MIME.
    probe = ffmpeg_tool("ffprobe", required=False)
    if probe:
        report = json.loads(run_process([probe, "-v", "error", *LOCAL_INPUT, "-show_entries",
            "format=duration:stream=index,codec_type,width,height,avg_frame_rate:stream_disposition=attached_pic:stream_tags=title,handler_name,language",
            "-of", "json", source], timeout=25))
        streams = report.get("streams", [])
        video = next((s for s in streams if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")), {})
        width, height = int(video.get("width", 0)), int(video.get("height", 0))
        frame_rate = video.get("avg_frame_rate", "")
        try:
            duration = float(report.get("format", {}).get("duration", 0))
        except (ValueError, TypeError):
            duration = 0
        tracks = []
        for stream in streams:
            if stream.get("codec_type") == "audio":
                tags = stream.get("tags", {})
                tracks.append(audio_track_info(len(tracks), tags.get("title") or tags.get("handler_name"), tags.get("language")))
    else:
        header = run_process([ffmpeg_tool("ffmpeg"), "-hide_banner", "-nostdin", *LOCAL_INPUT, "-i", source],
                             timeout=25, capture_stderr=True, accept_codes=(0, 1))
        stamp = re.search(r"^\s*Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", header, re.M)
        duration = int(stamp[1])*3600 + int(stamp[2])*60 + float(stamp[3]) if stamp else 0
        video = next((line for line in header.splitlines() if re.match(r"^\s*Stream #0:\d+.*?: Video:", line)
                      and "(attached pic)" not in line), "")
        size = re.search(r"[, ](\d{1,5})x(\d{1,5})(?:\s|,|$)", video)
        width, height = map(int, size.groups()) if size else (0, 0)
        fps = re.search(r"(?:^|,\s*)(\d+(?:\.\d+)?)\s+fps(?:,|\s|$)", video)
        frame_rate = fps[1] if fps else ""
        tracks = []
        for block in re.split(r"^\s*Stream #0:", header, flags=re.M)[1:]:
            first = block.splitlines()[0]
            audio = re.match(r"\d+(?:\[[^\]]*\])?(?:\(([^)]+)\))?: Audio:", first)
            if audio:
                title = re.search(r"^\s*(?:title|handler_name)\s*:\s*(.+)$", block, re.M | re.I)
                tracks.append(audio_track_info(len(tracks), title[1] if title else None, audio[1]))
    if not width or not height or not math.isfinite(duration) or duration <= 0:
        raise ValueError("Choose a readable MP4, MOV, MKV or WebM with a video track and a known duration.")
    if duration > 14400 or width * height > 8192 * 4320:
        raise ValueError("Choose a recording up to four hours and 8K resolution, or export a shorter excerpt.")
    return {"duration": duration, "width": width, "height": height, "frame_rate": frame_rate,
            "has_audio": bool(tracks), "audio_tracks": tracks}


def audio_track_info(index, title, language):
    # Index is the audio ordinal for FFmpeg's 0:a:N selector, irrespective of other stream types.
    name = " ".join(str(title or "").split())[:80]
    if name.lower() in {"soundhandler", "sound handler"}:
        name = ""
    language = str(language or "").lower()
    return {"index": index, "title": name, "language": language if language != "und" and re.fullmatch(r"[a-z]{2,3}", language) else ""}


def make_srt(ranges, cues, room_tone=()):
    output = []
    offset = 0.
    ordered = sorted(cues, key=lambda c: (c.start, c.end))
    for index, clip in enumerate(ranges):
        patches = [p for p in room_tone if p.cut == index]
        for cue in ordered:
            if cue.start >= clip.end:
                break
            start, end = max(cue.start, clip.start), min(cue.end, clip.end)
            if end - start < .001:
                continue
            text = cue.text
            masked = any(p.start < end and p.end > start for p in patches)
            if start > cue.start or end < cue.end or masked:
                if cue.words:
                    # A cut inside one word assigns its caption to the half containing
                    # the midpoint. Adjacent cuts then display that word just once.
                    kept = [w for w in cue.words if start <= (w.start + w.end) / 2 < end
                            and not any(p.start <= (w.start+w.end)/2 < p.end for p in patches)]
                    if not kept:
                        continue
                    text = "".join(w.text for w in kept)
                    start, end = max(start, kept[0].start), min(end, max(w.end for w in kept))
                elif cue.whole_line_only or any(p.start <= start and p.end >= end for p in patches):
                    continue
            left = subtitle_timestamp(offset + start - clip.start)
            right = subtitle_timestamp(offset + end - clip.start)
            text = " ".join(text.split())
            if text:
                output.append(f"{len(output)+1}\n{left} --> {right}\n{text}\n")
        offset += clip.end - clip.start
    return "\n".join(output)


def suggestions(cues):
    """Rank short, uninterrupted passages. The title quotes actual transcript evidence."""
    if not cues:
        return []
    spans = []
    for i, first in enumerate(cues):
        words, end = [], first["start"]
        for cue in cues[i:i + 18]:
            if cue["start"] - end > 2.0 or (words and cue["end"] - first["start"] > 35):
                break
            words.append(cue["text"])
            end = cue["end"]
            duration = end - first["start"]
            if duration >= 9 and cue["text"].rstrip().endswith((".", "?", "!", "。", "？", "！")):
                break
        text = " ".join(words)
        if not text or end <= first["start"]:
            continue
        duration = end - first["start"]
        score = min(duration, 12) - abs(duration - 18) / 15 + (2 if "?" in text or "!" in text else 0)
        if i == 0 or first["start"] - cues[i-1]["end"] > .6:
            score += 1.5
        spans.append((score, first["start"], end, text))
    chosen = []
    for _, start, end, text in sorted(spans, key=lambda v: -v[0]):
        if any(start < s["end"] and end > s["start"] for s in chosen):
            continue
        chosen.append({"start": start, "end": end, "title": text if len(text) <= 66 else text[:63].rsplit(" ", 1)[0] + "…",
                       "reason": "An uninterrupted spoken passage from the local transcript."})
        if len(chosen) == 5:
            break
    return sorted(chosen, key=lambda s: s["start"])


def frame_filter(format_name, framing, focus):
    if format_name == "source":
        return "pad=ceil(iw/2)*2:ceil(ih/2)*2"
    width, height = {"vertical": (720, 1280), "landscape": (1280, 720), "square": (720, 720)}[format_name]
    target = f"{width}/{height}"
    wider = f"gt(dar,{target})"
    if framing == "fill":
        # Crop *before* scaling. A panorama does not need an enormous intermediate
        # frame. Ratios use display-space geometry, including anamorphic pixel widths.
        w = f"if({wider},max(2,trunc(iw*({target})/dar/2)*2),iw)"
        h = f"if({wider},ih,max(2,trunc(ih*dar/({target})/2)*2))"
        x = {"left":"0", "right":"iw-ow"}.get(focus,"(iw-ow)/2")
        y = {"top":"0", "bottom":"ih-oh"}.get(focus,"(ih-oh)/2")
        return f"crop=w='{w}':h='{h}':x='{x}':y='{y}',scale={width}:{height},setsar=1"
    return (f"scale=w='if({wider},{width},max(2,trunc({height}*dar/2)*2))'"
            f":h='if({wider},max(2,trunc({width}/dar/2)*2),{height})',setsar=1,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2")


def render(source, meta, folder, payload, threads, cancel, report):
    # Independently seek to the retained intervals. This avoids decoding the discarded VOD
    # and keeps concurrently open decoders bounded, even for an out-of-order 32-cut edit.
    ffmpeg = ffmpeg_tool("ffmpeg")
    ranges = payload.ranges
    seconds = sum(r.end - r.start for r in ranges)
    base = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-filter_threads", str(threads)]
    pair = payload.format == "channel_pair"
    if pair:
        # Both encoders receive the same decoded frames. The landscape copy keeps the
        # whole image while the vertical copy uses the crop the streamer previewed.
        wide = frame_filter("landscape", "fit", "center")
        short = frame_filter("vertical", payload.framing, payload.focus)
        video_maps = ["-filter_complex_threads", str(threads), "-filter_complex",
                      f"[0:V:0]split=2[w][s];[w]{wide}[wide];[s]{short}[short]",
                      "-map", "[wide]", "-map", "[short]"]
    else:
        video_maps = ["-map", "0:V:0", "-vf", frame_filter(payload.format, payload.framing, payload.focus)]
    done = 0.
    parts = []
    for i, clip in enumerate(ranges):
        length = clip.end - clip.start
        part = f"part-{i:02}.mkv"
        parts.append(part)
        message = (f"Framing cut {i+1} of {len(ranges)} for both channels." if pair
                   else f"Encoding cut {i+1} of {len(ranges)}.")
        def encoded(elapsed):
            report(5 + 85 * (done + min(elapsed, length)) / seconds, message)
        encoded(0)
        audio_map = f"0:a:{getattr(payload, 'audio_track', 0)}"
        tone_input = []
        pcm = folder / "room-tone.pcm"
        spans = sorted((s for s in getattr(payload, 'room_tone', []) if s.cut == i), key=lambda s: s.start)
        if spans:
            report(5 + 85 * done / seconds, f"Replacing speech with room tone in cut {i+1}.")
            offset = prepare_tone(source, LOCAL_INPUT, payload.audio_track, clip.start, clip.end,
                                  meta['duration'], spans, pcm, cancel)
            tone_input = [*PCM_INPUT, "-ss", f"{offset:.6f}", "-i", pcm]
            audio_map = "1:a:0"
        command = [*base, *LOCAL_INPUT, "-threads", str(threads), "-ss", str(clip.start), "-i", source, *tone_input,
                   *video_maps, "-c:v", "libx264", "-threads:v", str(max(1,threads // 2) if pair else threads),
                   "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-map_metadata", "-1", "-map_chapters", "-1"]
        if meta["has_audio"]:
            # Encode AAC only once, after the join, to avoid a fresh encoder delay on every cut.
            command += ["-map", audio_map, "-af", "aresample=async=1:first_pts=0,apad", "-c:a", "flac", "-ar", "48000", "-ac", "2"]
            # Match FLAC headers even if the untouched cuts came from a 24-bit source.
            if getattr(payload, 'room_tone', None):
                command += ["-sample_fmt:a", "s32"]
        run_process([*command, "-stats_period", "2", "-progress", "pipe:1", "-t", f"{length:.6f}", part],
                    cwd=folder, timeout=max(120, length * 8), cancel=cancel, ffmpeg_elapsed=encoded)
        if spans:
            pcm.unlink(missing_ok=True)
        done += length
    return join_video_parts(base, folder, parts, ranges, meta["has_audio"], pair, cancel, report)


def join_video_parts(base, folder, parts, ranges, has_audio, pair, cancel, report):
    seconds = sum(r.end - r.start for r in ranges)
    playlist = folder / "parts.txt"
    playlist.write_text("".join(f"file '{name}'\nduration {r.end-r.start:.6f}\n" for name, r in zip(parts, ranges)), encoding="ascii")
    report(92, "Joining the cuts and preparing the MP4.")
    joined = [*base, "-protocol_whitelist", "file,pipe", "-f", "concat", "-safe", "1", "-i", playlist]
    mux = [*joined, "-map", "0:v:0", "-c:v", "copy"]
    if has_audio:
        mux += ["-map", "0:a:0", "-c:a", "aac", "-b:a", "192k"]
    run_process([*mux, "-movflags", "+faststart", "-t", f"{seconds:.6f}", "edit.mp4"], cwd=folder,
                timeout=max(120, seconds), cancel=cancel)
    if pair:
        report(97, "Finishing the vertical video with the same audio and timing.")
        second = list(joined)
        if has_audio:
            second += [*LOCAL_INPUT, "-i", "edit.mp4", "-map", "0:v:1", "-map", "1:a:0"]
        else:
            second += ["-map", "0:v:1"]
        run_process([*second, "-c", "copy", "-movflags", "+faststart", "-t", f"{seconds:.6f}", "vertical.mp4"],
                    cwd=folder, timeout=max(120, seconds), cancel=cancel)
    return seconds
