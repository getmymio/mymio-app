"""Executed only in the already installed, isolated faster-whisper runtime."""
import json
import math
import sys
import wave
from array import array
from pathlib import Path


def caption(words):
    return {"start": words[0]["start"], "end": max(w["end"] for w in words),
            "text": "".join(w["text"] for w in words).strip(), "words": words}


def attach_speech_evidence(audio, cues, confidence, offset, model=None, language=None):
    """Keep audio evidence alongside a cue, outside the exported word schema."""
    try:
        with wave.open(str(audio), "rb") as wav:
            if wav.getnchannels() != 1 or wav.getsampwidth() != 2:
                return
            rate = wav.getframerate()
            samples = array('h', wav.readframes(wav.getnframes()))
    except (OSError, EOFError, wave.Error):
        return
    if sys.byteorder != "little":
        samples.byteswap()

    def peak(left, right):
        first, last = int(round((left-offset)*rate)), int(round((right-offset)*rate))
        if first < 0 or last > len(samples) or last <= first:
            return None
        return round(20*math.log10(max(1, max(map(abs, samples[first:last]))) / 32768), 1)

    previous, candidates = None, []
    for cue in cues:
        evidence = []
        for token in cue.get('words', []):
            start, end = token['start'], token['end']
            proof = {'start': start, 'end': end, 'confidence': confidence.get((start, end)),
                     'before': peak(start-.04, start), 'after': peak(end, end+.04)}
            if previous is not None and start-previous >= .6:
                proof.update(gapStart=previous, gapPeak=peak(previous+.14, start-.14))
                if .75 <= start-previous <= 4 and proof['gapPeak'] is not None and proof['gapPeak'] > -32:
                    candidates.append(proof)
            evidence.append(proof)
            previous = end
        if evidence:
            cue['speechEvidence'] = evidence
        else:
            previous = None
    if rate != 16000 or not candidates or model is None:
        return
    # A bounded second listen can identify dialogue skipped by the speech filter.
    # Keep this as review evidence. Never splice guesses into the original transcript.
    try:
        import numpy as np
        pcm = np.frombuffer(samples, dtype=np.int16)
        for gap in sorted(candidates, key=lambda item: item['gapPeak'], reverse=True)[:3]:
            a, b = round((gap['gapStart']+.1-offset)*rate), round((gap['start']-.1-offset)*rate)
            if a < 0 or b > len(samples) or b <= a:
                continue
            segments, _ = model.transcribe(pcm[a:b].astype(np.float32)/32768, language=language,
                beam_size=1, vad_filter=False, condition_on_previous_text=False, word_timestamps=True, temperature=0)
            heard = ''.join(w.word for segment in segments for w in segment.words or []
                            if (getattr(w, 'probability', None) or 0) >= .55).strip()
            if heard:
                gap['possibleSpeech'] = heard[:70]
    except (ImportError, ValueError, RuntimeError, OSError, MemoryError):
        # A failed optional comparison must not discard the main pass.
        return


def segment_cues(segment, offset, duration, singing=False, confidence=None):
    words, lines = [], []
    chars, pending = 0, ""
    for word in segment.words or []:
        if not word.word.strip() or word.start > duration or word.end < 0:
            continue
        start = round(max(0., word.start) + offset, 3)
        end = round(min(duration, word.end) + offset, 3)
        if words:
            start = max(start, words[-1]["end"])
        if end <= start:
            # Whisper sometimes assigns zero samples to a real word, especially
            # short Polish particles. Share the adjacent word's timing.
            if not singing:
                pending += word.word
            continue
        text, pending = pending + word.word, ""
        if words and (chars + len(text) > 80 or end - words[0]["start"] > 6 or start - words[-1]["end"] > .65):
            lines.append(caption(words))
            words, chars = [], 0
        timing = {"start": start, "end": end, "text": text}
        if singing:
            timing["probability"] = word.probability
        elif confidence is not None:
            probability = getattr(word, 'probability', None)
            if probability is not None and 0 <= probability <= 1:
                confidence[(start, end)] = round(float(probability), 3)
        words.append(timing)
        chars += len(text)
    if words:
        words[-1]["text"] += pending
        lines.append(caption(words))
    if not lines and segment.text.strip():
        start = round(max(0., segment.start) + offset, 3)
        end = round(min(duration, segment.end) + offset, 3)
        if end > start:
            timing = {"start": start, "end": end, "text": segment.text.strip()[:500]}
            if singing:
                timing["probability"] = 0
            lines.append(timing)
    return lines


def recover_speech(model, audio, speech, cues, offset, language):
    """Recheck uncovered Silero speech only. Never add text based on loudness alone."""
    rate = 16000
    ranges = []
    cursor = 0
    for line in cues + [{"start": offset + len(audio)/rate, "end": offset + len(audio)/rate}]:
        right = min(len(audio), round((line["start"] - offset) * rate))
        if right - cursor >= rate:
            spans = [(max(cursor, s["start"]), min(right, s["end"])) for s in speech
                     if s["end"] > cursor and s["start"] < right]
            for begin, end in spans:
                if end - begin < .65 * rate:
                    continue
                left, last = max(cursor, begin - 4000), min(right, end + 4000)
                if ranges and ranges[-1][1] >= left and last - ranges[-1][0] <= 26 * rate:
                    ranges[-1] = (ranges[-1][0], last)
                else:
                    ranges.extend((a, min(last, a + 26 * rate)) for a in range(left, last, 26 * rate))
        cursor = max(cursor, round((line["end"] - offset) * rate))

    # Bound retries for noisy streams. Each search uses the loaded model and
    # disables the voice filter that may have dropped the first pass.
    windows = sorted(ranges, key=lambda r: r[1]-r[0], reverse=True)[:max(2, math.ceil(len(audio)/(30*rate)))]
    recovered = []
    for i, (start, end) in enumerate(sorted(windows)):
        print("MYMIO_PROGRESS " + json.dumps({"percent": 90 + 10*i//len(windows), "recovery": True}), flush=True)
        segments, _ = model.transcribe(audio[start:end], language=language, task="transcribe", beam_size=5,
                                       vad_filter=False, condition_on_previous_text=False,
                                       word_timestamps=True, temperature=0)
        for segment in segments:
            if not segment.words or segment.no_speech_prob > .5 or segment.avg_logprob < -.85:
                continue
            if sum(w.probability for w in segment.words) < .55 * len(segment.words):
                continue
            recovered.extend(segment_cues(segment, offset + start/rate, (end-start)/rate))
    return sorted(cues + recovered, key=lambda c: c["start"])


def recognize(model_folder, audio, language, threads, offset, duration, singing=False, measure=False, clip_farm=False):
    from faster_whisper import WhisperModel

    model = WhisperModel(model_folder, device="cpu", compute_type="int8", cpu_threads=threads,
                         num_workers=1, local_files_only=True)
    options = {}
    if clip_farm:
        from faster_whisper.audio import decode_audio
        from faster_whisper.vad import VadOptions, get_speech_timestamps

        audio = decode_audio(audio, sampling_rate=16000)
        options.update(vad_parameters=dict(threshold=.35, speech_pad_ms=500, min_silence_duration_ms=1200),
                       language_detection_segments=3, language_detection_threshold=.85)
    segments, info = model.transcribe(audio, language=language, task="transcribe", beam_size=5 if clip_farm else 3,
                                      vad_filter=not singing, condition_on_previous_text=False,
                                      word_timestamps=True, temperature=0, **options)
    cues, confidence = [], {}
    for segment in segments:
        cues.extend(segment_cues(segment, offset, duration, singing, confidence if measure else None))
        percent = int((90 if clip_farm else 100) * min(duration, segment.end) / duration)
        print("MYMIO_PROGRESS " + json.dumps({"percent": percent}), flush=True)
    if clip_farm:
        try:
            speech = get_speech_timestamps(audio, VadOptions(threshold=.24, speech_pad_ms=0, min_silence_duration_ms=320))
            cues = recover_speech(model, audio, speech, cues, offset, language or info.language)
        except (ValueError, RuntimeError, OSError, MemoryError):
            # Return the first pass, but let a new scan retry this window.
            return {"language": info.language if cues else language, "cues": cues, "gap_check_failed": True}
    if measure and not singing and cues:
        attach_speech_evidence(audio, cues, confidence, offset, model, info.language)
    return {"language": info.language if cues else language, "cues": cues}


if __name__ == "__main__":
    model, wav, output, language, threads, offset, duration, *mode = sys.argv[1:]
    result = recognize(model, wav, language or None, int(threads), float(offset), float(duration),
                       singing=mode == ["singing"], measure=not mode, clip_farm=mode == ["clip-farm"])
    Path(output).write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding="utf-8")
