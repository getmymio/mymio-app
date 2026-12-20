"""Bounded CPU-only face and mouth-motion checks for automatic Revoice masks."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

import numpy as np
from scipy.fft import dct
from scipy.ndimage import map_coordinates


SIDE = 640
SAMPLE_FPS = 25
AUDIO_RATE = 16000
STRIDES = (8, 16, 32)
OUTPUTS = [f'{kind}_{stride}' for kind in ('cls', 'obj', 'bbox', 'kps') for stride in STRIDES]
INPUT = Path(__file__).with_name('assets') / 'revoice-yunet.onnx'
ACTIVE_INPUT = INPUT.with_name('revoice-light-asd.onnx')


def _cpu_session(path):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    return ort.InferenceSession(str(path), options, providers=['CPUExecutionProvider'])


def iou(left, right):
    start = np.maximum(left[:2], right[:2])
    end = np.minimum(left[:2] + left[2:], right[:2] + right[2:])
    common = np.maximum(0, end - start).prod()
    union = left[2:].prod() + right[2:].prod() - common
    return float(common / union) if union > 0 else 0.


class Detector:
    def __init__(self):
        self.session = _cpu_session(INPUT)
        self.active_session = _cpu_session(ACTIVE_INPUT)
        self.origins = {stride: np.indices((SIDE // stride, SIDE // stride))[::-1].reshape(2, -1).T
                        for stride in STRIDES}

    def faces(self, frame):
        values = self.session.run(OUTPUTS, {'input': frame.transpose(2, 0, 1)[None].astype(np.float32)})
        groups = {}
        for name, value in zip(OUTPUTS, values):
            groups[name] = value[0]
        faces = []
        for stride in STRIDES:
            scores = np.sqrt(np.clip(groups[f'cls_{stride}'][:, 0], 0, 1) *
                             np.clip(groups[f'obj_{stride}'][:, 0], 0, 1))
            indices = np.flatnonzero(scores >= .58)
            roots = self.origins[stride][indices]
            data = groups[f'bbox_{stride}'][indices]
            size = np.exp(np.clip(data[:, 2:], -8, 8)) * stride
            position = (roots + data[:, :2]) * stride - size / 2
            keypoints = (groups[f'kps_{stride}'][indices].reshape(-1, 5, 2) + roots[:, None]) * stride
            for box, points, score in zip(np.column_stack((position, size)), keypoints, scores[indices]):
                if min(box[2:]) >= 24 and np.isfinite(box).all() and np.isfinite(points).all():
                    faces.append((box, points, score))
        kept = []
        for face in sorted(faces, key=lambda row: row[2], reverse=True):
            if not any(iou(face[0], other[0]) > .28 for other in kept):
                kept.append(face)
        return kept

    def active_scores(self, samples, crops):
        audio = mfcc(samples, len(crops) * 4)
        visual = np.asarray(crops, dtype=np.float32)
        score = self.active_session.run(['score'], {'audio': audio[None], 'visual': visual[None]})[0]
        return score[:, 1]


def _mel_filters():
    mel_top = 2595 * np.log10(1 + (AUDIO_RATE / 2) / 700)
    hz = 700 * (10 ** (np.linspace(0, mel_top, 28) / 2595) - 1)
    bins = np.floor(513 * hz / AUDIO_RATE).astype(int)
    grid = np.arange(257)
    return np.vstack([np.maximum(0., np.minimum((grid - left) / (middle - left), (right - grid) / (right - middle)))
                      for left, middle, right in zip(bins, bins[1:], bins[2:])])


MEL_FILTERS = _mel_filters()
SAMPLE_GRID = (np.arange(112) + .5) / 112


def mfcc(samples, frames):
    """Match the Light-ASD 25 ms, 10 ms, 26-filter, 13-cepstrum audio frontend."""
    samples = np.asarray(samples, dtype=np.float32)
    emphasized = np.r_[samples[:1], samples[1:] - .97 * samples[:-1]]
    needed = 400 + 160 * (frames - 1)
    padded = np.pad(emphasized[:needed], (0, max(0, needed - len(emphasized))))
    windows = np.lib.stride_tricks.sliding_window_view(padded, 400)[::160]
    power = np.abs(np.fft.rfft(windows, 512)) ** 2 / 512
    energy = np.maximum(power.sum(axis=1), np.finfo(float).eps)
    bands = np.maximum(power @ MEL_FILTERS.T, np.finfo(float).eps)
    cepstra = dct(np.log(bands), axis=1, norm='ortho')[:, :13]
    cepstra *= 1 + 11 * np.sin(np.pi * np.arange(13) / 22)
    cepstra[:, 0] = np.log(energy)
    return cepstra.astype(np.float32)


def face_crop(frame, box):
    center_x, center_y = box[:2] + box[2:] / 2
    half = max(box[2:]) / 2
    # This is the central 112px of the 224px context crop used to train Light-ASD.
    columns, rows = np.meshgrid(center_x + (SAMPLE_GRID * 1.4 - .7) * half,
                                center_y + (SAMPLE_GRID * 1.4 - .3) * half)
    return sum(weight * map_coordinates(frame[:, :, channel], (rows, columns), order=1,
                                        mode='constant', cval=110, output=np.float32)
               for channel, weight in enumerate((.114, .587, .299)))


def confidently_speaking(scores):
    return (len(scores) >= 12 and np.isfinite(scores).all() and
            float(np.median(scores)) >= .82 and float(np.quantile(scores, .20)) >= .75)


def _ffmpeg(executable, *args):
    result = subprocess.run([executable, '-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1',
                             *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            timeout=25, check=False,
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    return result.stdout if result.returncode == 0 else b''


def _window(request, detector, cue):
    start, end = cue['start'], cue['end']
    duration = end - start
    media = ['-ss', f'{start:.6f}', '-protocol_whitelist', 'file,pipe', '-i']
    ffmpeg = request['ffmpeg']
    audio = _ffmpeg(ffmpeg, *media, request['audio'], '-t', f'{duration:.6f}', '-map', '0:a:0',
                    '-vn', '-ar', str(AUDIO_RATE), '-ac', '1', '-f', 's16le', 'pipe:1')
    if not audio:
        return None
    samples = np.frombuffer(audio, dtype='<i2')
    if np.max(np.abs(samples.astype(np.int32))) < 100:
        return None
    width, height = request['width'], request['height']
    scale = SIDE / max(width, height)
    scaled_width, scaled_height = round(width * scale), round(height * scale)
    filters = f'fps={SAMPLE_FPS},scale={scaled_width}:{scaled_height},pad={SIDE}:{SIDE}:0:0'
    video_input = [*media[:-1], '-noautorotate', media[-1], request['video']]
    video = _ffmpeg(ffmpeg, *video_input, '-t', f'{duration:.6f}', '-filter_threads', '1',
                    '-vf', filters, '-map', '0:v:0', '-an', '-pix_fmt', 'bgr24', '-f', 'rawvideo', 'pipe:1')
    frame_size = SIDE * SIDE * 3
    if len(video) < frame_size * 12 or len(video) % frame_size:
        return None
    frames = np.frombuffer(video, dtype=np.uint8).reshape(-1, SIDE, SIDE, 3)
    samples_per_frame = AUDIO_RATE // SAMPLE_FPS
    for first, boxes in sorted(_stable_runs(frames, detector), key=lambda item: -len(item[1])):
        last = first + len(boxes)
        if len(boxes) < 12 or iou(boxes[0], boxes[-1]) < .50:
            continue
        audio = samples[first * samples_per_frame:last * samples_per_frame]
        if len(audio) < len(boxes) * samples_per_frame * .9:
            continue
        crops = [face_crop(frame, box) for frame, box in zip(frames[first:last], boxes)]
        if not confidently_speaking(detector.active_scores(audio, crops)):
            continue
        if crop := crop_box(boxes, scale, width, height):
            return {**crop, 'start': start + first / SAMPLE_FPS, 'end': min(end, start + last / SAMPLE_FPS)}
    return None


def _stable_runs(frames, detector):
    first, boxes = 0, []
    previous_frame = None
    for index, frame in enumerate(frames):
        thumbnail = frame[::16, ::16].mean(axis=2, dtype=np.float32)
        scene_cut = previous_frame is not None and float(np.abs(thumbnail - previous_frame).mean()) > 25
        previous_frame = thumbnail
        faces = detector.faces(frame)
        box = None
        if len(faces) == 1:
            candidate, landmarks, confidence = faces[0]
            if confidence >= .78 and min(candidate[2:]) >= 54 and np.linalg.norm(landmarks[1] - landmarks[0]) >= 15:
                box = candidate
        if boxes and (scene_cut or box is None or iou(boxes[-1], box) < .60):
            yield first, boxes
            boxes = []
        if box is not None:
            if not boxes:
                first = index
            boxes.append(box)
    if boxes:
        yield first, boxes


def crop_box(boxes, scale, frame_width, frame_height):
    all_boxes = np.asarray(boxes)
    low = all_boxes[:, :2].min(axis=0)
    high = (all_boxes[:, :2] + all_boxes[:, 2:]).max(axis=0)
    spread = high - low
    x1, y1 = np.maximum(0, (low - spread * (.30, .27)) / scale)
    x2, y2 = np.minimum((frame_width, frame_height), (high + spread * (.30, .29)) / scale)
    if min(x2 - x1, y2 - y1) < 164 or (x2 - x1) * (y2 - y1) > 1_650_000:
        return None
    x, y = float(x1 / frame_width), float(y1 / frame_height)
    return dict(x=x, y=y, width=min(1 - x, float((x2 - x1) / frame_width)),
                height=min(1 - y, float((y2 - y1) / frame_height)))


def main():
    request = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
    detector = Detector()
    masks, reviewed = [], 0
    for cue in request['windows']:
        if any(cue['start'] < mask['end'] and mask['start'] < cue['end'] for mask in masks):
            continue
        reviewed += 1
        if crop := _window(request, detector, cue):
            masks.append(crop)
            if len(masks) >= request['max_masks']:
                break
    print(json.dumps({'masks': masks, 'reviewed_windows': reviewed}, allow_nan=False))


if __name__ == '__main__':
    main()
