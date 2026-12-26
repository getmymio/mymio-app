"""Optional CPU speech-expression pass. Only the isolated worker loads native models."""
import json
import math
from pathlib import Path
from statistics import median
import sys
import wave


RATE = 16000
VOICE_CATEGORIES = {"Happy voice": "happiness", "Excited voice": "excitement",
                    "Angry voice": "anger", "Sad voice": "sadness"}


def predict(session, block):
    """The pinned ONNX model takes peak-normalized mono audio, returning two scalars."""
    import numpy as np
    peak = float(np.max(np.abs(block)))
    inputs = {"audio": (block / max(peak, 1e-6)).astype(np.float32, copy=False)[None, :]}
    activation, valence = session.run(["arousal", "valence"], inputs)
    scores = float(activation.item()), float(valence.item())
    if not all(-1 <= value <= 1 for value in scores):
        raise ValueError("Invalid voice expression model output.")
    return scores


def vocal_cues(activation, valence, gain_db):
    """Editorial indicators, not calibrated probabilities of a person's feelings.

    Positive valence can indicate happiness at ordinary volume. Excitement
    also needs high activation and a lift over this recording's speech level.
    Negative, energetic speech is ambiguous, so require a marked rise for anger.
    """
    if not all(math.isfinite(n) for n in (activation, valence, gain_db)):
        raise ValueError("Invalid voice expression score.")
    cues = {}
    if valence >= .40 and activation >= .10:
        cues["Happy voice"] = min(1., valence / .75)
    if valence >= .30 and activation >= .55 and (gain_db >= 1.5 or activation >= .78):
        cues["Excited voice"] = min(1., .7*activation + .45*valence + .01*max(0, gain_db))
    if valence <= -.55 and activation >= .70 and gain_db >= 6:
        cues["Angry voice"] = min(1., (activation - valence) / 1.6)
    if activation <= -.30 and valence <= -.30:
        cues["Sad voice"] = min(1., -activation - valence)
    return cues


def _windows(intervals):
    """Join short pauses and score up to three seconds at a time with context."""
    phrases = []
    for left, right in intervals:
        if phrases and left - phrases[-1][1] <= .30:
            phrases[-1][1] = right
        else:
            phrases.append([left, right])
    for left, right in phrases:
        if right - left < .72:
            continue
        count = 1 + math.ceil(max(0., right - left - 3) / 2.25)
        for index in range(count):
            start = left + index * max(0., right - left - 3) / max(1, count - 1)
            yield round(start * RATE), round(min(right, start + 3) * RATE)


def estimate(pcm, intervals, session, report=None):
    import numpy as np
    windows = []
    for start, end in _windows(intervals):
        block = pcm[start:end]
        if not block.size:
            continue
        level = 10 * math.log10(max(1e-12, float(np.mean(block ** 2))))
        if level >= -60:
            windows.append((start, end, level))
    if not windows:
        return []
    baseline = median(level for _, _, level in windows)
    selected = []
    previous = {}
    for i, (start, end, level) in enumerate(windows):
        activation, valence = predict(session, pcm[start:end])
        for label, strength in vocal_cues(activation, valence, level - baseline).items():
            marker = dict(start=round(start / RATE, 3), end=round(end / RATE, 3),
                          label=label, strength=round(strength, 3))
            # Avoid multiple picks for a single reaction across overlapping windows.
            prior = previous.get(label)
            if prior and marker["start"] < prior["end"]:
                if marker["strength"] > prior["strength"]:
                    prior.update(marker)
            else:
                previous[label] = marker
                selected.append(marker)
        if report and (i % 5 == 0 or i + 1 == len(windows)):
            report("emotion", {"completed": i + 1, "total": len(windows)})
    return selected


def main(root, wav, output):
    import numpy as np
    from .voice_import_analysis import AcousticModels
    from .voice_import_models import asset_paths
    from .voice_import_worker import background_progress

    report = background_progress({})
    with wave.open(wav) as stream:
        if (stream.getnchannels(), stream.getframerate(), stream.getsampwidth()) != (1, RATE, 2):
            raise ValueError("Voice analysis requires mono 16 kHz PCM.")
        pcm = np.frombuffer(stream.readframes(stream.getnframes()), dtype="<i2").astype(np.float32) / 32768
    models = AcousticModels(root, {"cpu_threads": 2}, progress=report)
    intervals = models.speech(pcm)["intervals"]
    markers = []
    if intervals:
        session = models.session(asset_paths(root, "distilhubert-ser")["distilhubert_ser_int8.onnx"])
        markers = estimate(pcm, intervals, session, report)
    Path(output).write_text(json.dumps(markers, allow_nan=False), encoding="utf-8")


if __name__ == "__main__":
    main(*sys.argv[1:])
