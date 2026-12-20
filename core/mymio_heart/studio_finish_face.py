"""Small CPU worker for optional eye-line framing. Only positions leave this process."""
from __future__ import annotations

import json
import sys

import numpy as np

from .revoice_face_worker import Detector, SIDE, _ffmpeg


def sample(tool, path, at, detector):
    raw = _ffmpeg(tool, "-ss", f"{at:.6f}", "-protocol_whitelist", "file,pipe", "-i", path,
                  "-map", "0:V:0", "-an", "-frames:v", "1", "-filter_threads", "1",
                  "-vf", f"scale={SIDE}:{SIDE}:force_original_aspect_ratio=decrease",
                  "-c:v", "ppm", "-f", "image2pipe", "pipe:1")
    if not raw.startswith(b"P6\n"):
        return None
    _, dims, _, pixels = raw.split(b"\n", 3)
    w, h = map(int, dims.split())
    frame = np.zeros((SIDE, SIDE, 3), dtype=np.uint8)
    frame[:h, :w] = np.frombuffer(pixels, dtype=np.uint8).reshape(h, w, 3)[:, :, ::-1]
    faces = detector.faces(frame)
    if len(faces) != 1:
        return None
    box, points, confidence = faces[0]
    distance = np.linalg.norm(points[0]-points[1])
    if confidence < .8 or min(box[2:]) < 54 or distance < 15:
        return None
    center = points[:2].mean(axis=0)
    # This is head orientation evidence. Iris direction cannot be inferred from five landmarks.
    shift = abs(np.dot(points[2]-center, points[1]-points[0])) / (distance**2)
    return float(center[0]/w), float(center[1]/h), float(shift), at


def inspect(tool, source, start, end):
    detector = Detector()
    samples = [sample(tool, source, float(t), detector) for t in np.linspace(start, end, 7)[1:-1]]
    if not all(samples):
        return {"issue": "Use one clearly visible speaker throughout the selection, or place the eye line manually."}
    points = np.array(samples)
    x, y = np.median(points[:, :2], axis=0)
    if np.ptp(points[:, :2], axis=0).max() > .12 or not 0 < x < 1 or not 0 < y < 1:
        return {"issue": "The speaker moves across the frame. Choose a shorter shot or frame it manually."}
    return {"x": round(float(x), 5), "y": round(float(y), 5),
            "turns": [round(t, 3) for _, _, displacement, t in samples if displacement > .30]}


if __name__ == "__main__":
    print(json.dumps(inspect(sys.argv[1], sys.argv[2], float(sys.argv[3]), float(sys.argv[4])), allow_nan=False))
