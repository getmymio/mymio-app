"""Executed only in the already installed, isolated faster-whisper runtime."""
import json
import sys
from pathlib import Path


def caption(words):
    return {"start": words[0]["start"], "end": max(w["end"] for w in words),
            "text": "".join(w["text"] for w in words).strip(), "words": words}


def recognize(model_folder, audio, language, threads, offset, duration, singing=False):
    from faster_whisper import WhisperModel

    model = WhisperModel(model_folder, device="cpu", compute_type="int8", cpu_threads=threads,
                         num_workers=1, local_files_only=True)
    segments, info = model.transcribe(audio, language=language, task="transcribe", beam_size=3,
                                      vad_filter=not singing, condition_on_previous_text=False,
                                      word_timestamps=True, temperature=0)
    cues = []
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
    return {"language": info.language if cues else language, "cues": cues}


if __name__ == "__main__":
    model, wav, output, language, threads, offset, duration, *mode = sys.argv[1:]
    result = recognize(model, wav, language or None, int(threads), float(offset), float(duration),
                       singing=mode == ["singing"])
    Path(output).write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding="utf-8")
