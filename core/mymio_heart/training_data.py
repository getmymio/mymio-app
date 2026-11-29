"""Transcribed training clips and explicit, lossless long-recording slicing.

Long recordings require user-supplied JSON/SRT boundaries. Text is never spread
across time using guessed word durations, and speech is never cut arbitrarily.
The optional training worker performs mono/24 kHz bandlimited resampling later.
"""
from __future__ import annotations

import array
import asyncio
from datetime import datetime, timezone
import json
import hashlib
import math
from pathlib import Path
import re
import shutil
import sys
from typing import Annotated
import wave

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.routing import APIRoute

from .storage import Store, new_id, safe_id
from .request_receipts import RequestReceipt, fingerprint, owned_thread, upload_digest
from .training_checks import training_language

MAX_TRAINING_UPLOAD = 256 * 1024 * 1024
MAX_MANIFEST_UPLOAD = 2 * 1024 * 1024
MAX_SOURCE_SECONDS = 30 * 60
MAX_CLIPS = 1000


class TrainingUploadRoute(APIRoute):
    def get_route_handler(self):
        original = super().get_route_handler()

        async def bounded_upload(request: Request):
            # Browser FormData includes Content-Length. Reject an oversized
            # upload before FastAPI spools its multipart body to temporary disk.
            if request.method == "POST" and request.headers.get("content-length"):
                try:
                    length = int(request.headers["content-length"])
                except ValueError as error:
                    raise HTTPException(400, "The upload has an invalid Content-Length.") from error
                if length > MAX_TRAINING_UPLOAD + MAX_MANIFEST_UPLOAD + 65536:
                    raise HTTPException(413, "A training recording can be at most 256 MB, with a transcript manifest up to 2 MB.")
            return await original(request)
        return bounded_upload


router = APIRouter(prefix="/api/training/datasets", tags=["Training datasets"], route_class=TrainingUploadRoute)


def inspect_wav(path: Path, *, include_quality: bool = False) -> dict:
    """Check decoded PCM bytes as well as RIFF declarations, without huge reads."""
    try:
        with wave.open(str(path), "rb") as source:
            channels, width, rate, frames = source.getnchannels(), source.getsampwidth(), source.getframerate(), source.getnframes()
            if channels not in (1, 2) or width not in (1, 2, 3, 4) or not 8000 <= rate <= 192000:
                raise ValueError("Use mono or stereo PCM WAV audio at 8–192 kHz, with 8-, 16-, 24-, or 32-bit integer samples.")
            duration = frames / rate
            if not 0.3 <= duration <= MAX_SOURCE_SECONDS:
                raise ValueError("Training recordings must be between 0.3 seconds and 30 minutes long.")
            expected = frames * channels * width
            if expected > path.stat().st_size:
                raise ValueError("This WAV file is truncated. Export it again before importing it.")
            actual = 0
            quality = PCMQuality(width) if include_quality else None
            while packet := source.readframes(32768):
                actual += len(packet)
                if quality is not None:
                    quality.add(packet)
            if actual != expected:
                raise ValueError("This WAV file is truncated. Export it again before importing it.")
            return {"duration": duration, "sample_rate": rate, "channels": channels, "sample_width": width, "frames": frames,
                    **({"quality": quality.result()} if quality is not None else {})}
    except (wave.Error, EOFError) as error:
        raise ValueError("Export this training recording as an uncompressed integer PCM WAV file.") from error


def training_mono(path):
    """Use the same signal and channel decision for readiness and actual training."""
    import numpy as np
    import soundfile as sf
    from .voice_import_analysis import mono_audio

    with sf.SoundFile(path) as recording:
        if recording.channels not in (1, 2) or not .3 <= len(recording) / recording.samplerate <= 30:
            raise ValueError("Choose a 0.3–30 second mono or stereo training clip.")
        signal = recording.read(dtype='float32', always_2d=True)
        rate = recording.samplerate
    if not np.isfinite(signal).all():
        raise ValueError("A training recording contains invalid audio samples. Export the WAV again.")
    mono, channel = mono_audio(signal)
    if not np.any(mono):
        raise ValueError("The prepared training clip contains only silence. Listen to the source and select a speaking passage.")
    return mono, rate, channel


def original_quality(path):
    """Retain distortion evidence from the unconverted reference, including float WAV."""
    try:
        return inspect_wav(path, include_quality=True)['quality']
    except ValueError as integer_error:
        import numpy as np
        import soundfile as sf
        from .voice_import_analysis import quality

        try:
            info = sf.info(path)
        except sf.LibsndfileError:
            raise integer_error
        if info.format not in ('WAV', 'WAVEX') or info.subtype not in ('FLOAT', 'DOUBLE') or not .3 <= info.duration <= 30 or info.channels not in (1, 2):
            raise
        signal, _ = sf.read(path, dtype='float32', always_2d=True)
        if not np.isfinite(signal).all() or not np.any(signal):
            raise ValueError("The original reference contains silence or invalid samples.")
        result = quality(signal)
        return {**result, 'peak_dbfs': round(20 * math.log10(result['peak']), 2)}


def _srt_seconds(value: str) -> float:
    match = re.fullmatch(r"(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})", value.strip())
    if not match:
        raise ValueError("SRT timestamps must use HH:MM:SS,mmm.")
    hours, minutes, seconds, millis = map(int, match.groups())
    if minutes > 59 or seconds > 59:
        raise ValueError("An SRT timestamp has invalid minutes or seconds.")
    return hours * 3600 + minutes * 60 + seconds + millis / 1000


def parse_manifest(content: bytes, extension: str, source_duration: float) -> list[dict]:
    if len(content) > MAX_MANIFEST_UPLOAD:
        raise ValueError("A training transcript manifest can be at most 2 MB.")
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise ValueError("Save the training transcript manifest as UTF-8 text.") from error
    if extension.lower() == ".json":
        try:
            document = json.loads(text)
        except json.JSONDecodeError as error:
            raise ValueError("The training manifest is not valid JSON.") from error
        segments = document.get("segments") if isinstance(document, dict) else document
        if not isinstance(segments, list):
            raise ValueError("JSON manifests need a segments array of {start, end, text} objects.")
    elif extension.lower() == ".srt":
        segments = []
        for cue in re.split(r"\n\s*\n", text.replace("\r\n", "\n").strip()):
            lines = cue.splitlines()
            if lines and lines[0].strip().isdigit():
                lines = lines[1:]
            if len(lines) < 2 or " --> " not in lines[0]:
                raise ValueError("Each SRT cue needs a timing line and its exact spoken transcript.")
            start, end = lines[0].split(" --> ", 1)
            segments.append({"start": _srt_seconds(start), "end": _srt_seconds(end), "text": "\n".join(lines[1:])})
    else:
        raise ValueError("Use a .json or .srt transcript manifest for a long recording.")
    if not 1 <= len(segments) <= MAX_CLIPS:
        raise ValueError("A training dataset needs between 1 and 1,000 transcribed segments.")
    validated = []
    previous_end = 0.0
    for index, segment in enumerate(segments, 1):
        if not isinstance(segment, dict):
            raise ValueError(f"Segment {index} must contain start, end, and text.")
        start, end, transcript = segment.get("start"), segment.get("end"), segment.get("text")
        if any(isinstance(number, bool) or not isinstance(number, (int, float)) or not math.isfinite(number) for number in (start, end)):
            raise ValueError(f"Segment {index} needs finite start and end times in seconds.")
        if not isinstance(transcript, str) or not 1 <= len(transcript.strip()) <= 5000:
            raise ValueError(f"Segment {index} needs an exact transcript of 1–5,000 characters.")
        if start < 0 or end > source_duration + 1e-7 or not 0.3 - 1e-7 <= end - start <= 30 + 1e-7:
            raise ValueError(f"Segment {index} must be 0.3–30 seconds long and stay inside the recording.")
        if start < previous_end - 1e-7:
            raise ValueError(f"Segment {index} overlaps another segment or is out of order. Use ordered, non-overlapping speech clips.")
        language_id = training_language(segment.get("language_id"))
        validated.append({"start": float(start), "end": float(end), "text": transcript.strip(),
                          **({"language_id": language_id} if language_id else {})})
        previous_end = end
    return validated


class PCMQuality:
    def __init__(self, width: int):
        self.width = width
        self.scale = float(1 << (width * 8 - 1))
        self.count = 0
        self.sum = 0
        self.squares = 0
        self.peak = 0
        self.clipped = 0

    def add(self, data: bytes) -> None:
        try:
            import numpy as np
        except ImportError:
            pass
        else:
            if self.width == 3:
                octets = np.frombuffer(data,dtype=np.uint8).reshape(-1,3).astype(np.int32)
                values = (octets[:,0] | (octets[:,1] << 8) | (octets[:,2] << 16)) << 8 >> 8
            elif self.width == 1:
                values = np.frombuffer(data,dtype=np.uint8).astype(np.int16) - 128
            else:
                values = np.frombuffer(data,dtype='<i'+str(self.width))
            numeric = values.astype(np.float64)
            if numeric.size:
                absolute = np.abs(numeric)
                self.count += len(numeric)
                self.sum += float(numeric.sum())
                self.squares += float(np.einsum('i,i->', numeric, numeric))
                self.peak = max(self.peak, float(absolute.max()))
                self.clipped += int(np.count_nonzero(absolute >= self.scale-1))
            return
        if self.width in (2, 4):
            values = array.array("h" if self.width == 2 else "i")
            values.frombytes(data)
            if sys.byteorder != "little":
                values.byteswap()
        elif self.width == 1:
            values = (value - 128 for value in data)
        else:
            values = (int.from_bytes(data[index:index + 3], "little", signed=True) for index in range(0, len(data), 3))
        for value in values:
            self.count += 1
            self.sum += value
            self.squares += value * value
            self.peak = max(self.peak, abs(value))
            self.clipped += abs(value) >= self.scale - 1

    def result(self) -> dict:
        if not self.count or self.peak == 0:
            raise ValueError("One training segment contains only silence. Check its boundaries or record it again.")
        rms = math.sqrt(self.squares / self.count) / self.scale
        clipping = self.clipped / self.count
        warnings = []
        if 20 * math.log10(rms) < -55:
            warnings.append("Very quiet audio. Review this clip and consider a clearer recording.")
        if clipping >= 0.005:
            warnings.append("Many full-scale samples were detected, which can indicate clipping. Review the recording level.")
        if abs(self.sum / self.count) / self.scale > 0.1:
            warnings.append("A large DC offset was detected. Review the recording before training.")
        return {"rms_dbfs": round(20 * math.log10(rms), 2), "peak_dbfs": round(20 * math.log10(self.peak / self.scale), 2), "clipped_fraction": round(clipping, 6), "warnings": warnings}


def prepare_dataset(source_path: Path, folder: Path, name: str, identifier: str, transcript: str, manifest: bytes | None = None, manifest_extension: str = "", language_id: str | None = None) -> dict:
    language_id = training_language(language_id)
    metadata = inspect_wav(source_path)
    if manifest is not None:
        segments = parse_manifest(manifest, manifest_extension, metadata["duration"])
        alignment = manifest_extension.lstrip(".").lower()
    else:
        if metadata["duration"] > 30:
            raise ValueError("Long recordings need an aligned .srt or .json manifest. Mymio does not guess where transcript words were spoken.")
        if not 1 <= len(transcript.strip()) <= 5000:
            raise ValueError("Add the exact spoken transcript for this training clip.")
        segments = [{"start": 0.0, "end": metadata["duration"], "text": transcript.strip()}]
        alignment = "clip-transcript"
    clips = []
    with wave.open(str(source_path), "rb") as source:
        for index, segment in enumerate(segments, 1):
            start_frame = round(segment["start"] * metadata["sample_rate"])
            end_frame = min(metadata["frames"], round(segment["end"] * metadata["sample_rate"]))
            if not 0.3 <= (end_frame - start_frame) / metadata["sample_rate"] <= 30:
                raise ValueError("A segment is too short or too long after converting its boundaries to audio frames.")
            clip_id = f"{identifier}-{index:04d}"
            destination = folder / f"{clip_id}.wav"
            quality = PCMQuality(metadata["sample_width"])
            source.setpos(start_frame)
            remaining = end_frame - start_frame
            with wave.open(str(destination), "wb") as output:
                output.setnchannels(metadata["channels"])
                output.setsampwidth(metadata["sample_width"])
                output.setframerate(metadata["sample_rate"])
                while remaining:
                    frames = min(32768, remaining)
                    packet = source.readframes(frames)
                    if len(packet) != frames * metadata["channels"] * metadata["sample_width"]:
                        raise ValueError("This WAV file is truncated. Export it again before importing it.")
                    quality.add(packet)
                    output.writeframesraw(packet)
                    remaining -= frames
            clips.append({"id": clip_id, "name": f"{name} / {index}", "path": str(destination.resolve()), "transcript": segment["text"], "duration": (end_frame - start_frame) / metadata["sample_rate"], "source_start": start_frame / metadata["sample_rate"], "source_end": end_frame / metadata["sample_rate"], "quality": quality.result(), "url": f"/api/training/datasets/{identifier}/clips/{clip_id}/audio", **({"language_id": segment.get("language_id") or language_id} if segment.get("language_id") or language_id else {})})
    return {"id": identifier, "name": name, "clip_count": len(clips), "duration": sum(clip["duration"] for clip in clips), "source_duration": metadata["duration"], "sample_rate": metadata["sample_rate"], "channels": metadata["channels"], "alignment": alignment, "created_at": datetime.now(timezone.utc).isoformat(), "clips": clips, **({"language_id": language_id} if language_id else {})}


def public_dataset(dataset: dict) -> dict:
    return {**dataset, "clips": [{key: value for key, value in clip.items() if key != "path"} for clip in dataset["clips"]]}


def get_training_samples(store: Store, dataset_ids: list[str]) -> list[dict]:
    samples = []
    for identifier in dict.fromkeys(dataset_ids):
        safe_id(identifier)
        dataset = next((item for item in store.data.get("training_datasets", []) if item["id"] == identifier), None)
        if not dataset:
            raise ValueError("One of the selected training datasets no longer exists.")
        for sample in dataset["clips"]:
            path = Path(sample["path"]).resolve()
            if not path.is_relative_to(store.root.resolve()) or not path.is_file():
                raise ValueError("A training sample is missing from this workspace. Import the dataset again.")
            samples.append(sample)
    return samples


@router.get("")
async def list_datasets(request: Request):
    return [public_dataset(item) for item in request.app.state.store.data.get("training_datasets", [])]


@router.post("", status_code=201)
async def upload_dataset(request: Request, file: Annotated[UploadFile, File()], name: Annotated[str, Form()] = "My training recording", transcript: Annotated[str, Form()] = "", manifest: Annotated[UploadFile | None, File()] = None, request_id: Annotated[str | None, Form(pattern=r"^[a-f0-9]{32}$")] = None, language_id: Annotated[str | None, Form()] = None):
    store = request.app.state.store
    raw_id = request_id if request_id is not None else (await request.form()).get('request_id')
    try:
        with RequestReceipt(store, 'training-dataset', raw_id) as receipt:
            return await import_dataset(store, file, name, transcript, manifest, receipt, language_id)
    finally:
        await file.close()
        if manifest:
            await manifest.close()


async def import_dataset(store, file, name, transcript, manifest, receipt, language_id=None):
    language_id = training_language(language_id)
    identifier = new_id()
    folder = store.root / "training" / "datasets" / identifier
    if not 1 <= len(name.strip()) <= 80:
        raise ValueError("Name this training recording using 1–80 characters.")
    content = await manifest.read(MAX_MANIFEST_UPLOAD + 1) if manifest else None
    extension = Path(manifest.filename or "").suffix if manifest else ""
    content_fingerprint = None
    if receipt.request_id is not None:
        content_fingerprint = fingerprint({'name': name, 'transcript': transcript,
            'file': await upload_digest(file, MAX_TRAINING_UPLOAD, 'Training audio'),
            'manifest': hashlib.sha256(content).hexdigest() if content is not None else None,
            'manifest_extension': extension, **({'language_id': language_id} if language_id else {})})
        previous = receipt.replay(content_fingerprint)
        if previous is not None:
            return public_dataset(previous)
    if shutil.disk_usage(store.root).free < MAX_TRAINING_UPLOAD * 2 + 64 * 1024 * 1024:
        raise HTTPException(507, "Free at least 600 MB on the workspace drive before importing training audio.")
    folder.mkdir(parents=True)
    source = folder / "source.wav"
    try:
        total = 0
        with source.open("wb") as output:
            while packet := await file.read(1024 * 1024):
                total += len(packet)
                if total > MAX_TRAINING_UPLOAD:
                    raise HTTPException(413, "A training recording can be at most 256 MB.")
                output.write(packet)
        dataset = await owned_thread(prepare_dataset, source, folder, name.strip(), identifier, transcript, content, extension, language_id)
        source.unlink()
        dataset = receipt.append('training_datasets', dataset, content_fingerprint, 'The dataset could not be saved. Your earlier datasets and recordings are kept; check free space and retry.', translate_errors=receipt.request_id is not None)
        return public_dataset(dataset)
    except BaseException:
        resolved = folder.resolve()
        expected_root = (store.root / "training" / "datasets").resolve()
        if resolved != expected_root and resolved.is_relative_to(expected_root):
            shutil.rmtree(resolved)
        raise


@router.get("/{dataset_id}")
async def dataset_detail(request: Request, dataset_id: str):
    safe_id(dataset_id)
    dataset = next((item for item in request.app.state.store.data.get("training_datasets", []) if item["id"] == dataset_id), None)
    if not dataset:
        raise HTTPException(404, "Training dataset not found.")
    return public_dataset(dataset)


@router.get("/{dataset_id}/clips/{clip_id}/audio")
async def dataset_audio(request: Request, dataset_id: str, clip_id: str):
    samples = get_training_samples(request.app.state.store, [dataset_id])
    safe_id(clip_id)
    sample = next((item for item in samples if item["id"] == clip_id), None)
    if not sample:
        raise HTTPException(404, "Training clip not found.")
    return FileResponse(sample["path"], media_type="audio/wav")
