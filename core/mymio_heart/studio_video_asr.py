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


def recognize(model_folder, audio, language, threads, offset, duration, singing=False, measure=False):
    from faster_whisper import WhisperModel

    model = WhisperModel(model_folder, device="cpu", compute_type="int8", cpu_threads=threads,
                         num_workers=1, local_files_only=True)
    segments, info = model.transcribe(audio, language=language, task="transcribe", beam_size=3,
                                      vad_filter=not singing, condition_on_previous_text=False,
                                      word_timestamps=True, temperature=0)
    cues, confidence = [], {}
    for segment in segments:
        before = len(cues)
        words = []
        chars = 0
        for word in segment.words or []:
            start = round(max(0., word.start) + offset, 3)
            end = round(min(duration, word.end) + offset, 3)
            if end <= start or not word.word.strip():
                continue
            if words and (chars + len(word.word) > 80 or end - words[0]["start"] > 6 or start - words[-1]["end"] > .65):
                cues.append(caption(words))
                words, chars = [], 0
            timing = {"start": start, "end": end, "text": word.word}
            if singing:
                timing["probability"] = word.probability
            elif measure:
                probability = getattr(word, 'probability', None)
                if probability is not None and 0 <= probability <= 1:
                    confidence[(start, end)] = round(float(probability), 3)
            words.append(timing)
            chars += len(word.word)
        if words:
            cues.append(caption(words))
        if len(cues) == before and segment.text.strip():
            start = round(max(0., segment.start) + offset, 3)
            end = round(min(duration, segment.end) + offset, 3)
            if end > start:
                timing = {"start": start, "end": end, "text": segment.text.strip()[:500]}
                if singing:
                    timing["probability"] = 0
                cues.append(timing)
        print("MYMIO_PROGRESS " + json.dumps({"percent": int(100 * min(duration, segment.end) / duration)}), flush=True)
    if measure and not singing and cues:
        attach_speech_evidence(audio, cues, confidence, offset, model, info.language)
    return {"language": info.language if cues else language, "cues": cues}


if __name__ == "__main__":
    model, wav, output, language, threads, offset, duration, *mode = sys.argv[1:]
    result = recognize(model, wav, language or None, int(threads), float(offset), float(duration),
                       singing=mode == ["singing"], measure=not mode)
    Path(output).write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding="utf-8")
