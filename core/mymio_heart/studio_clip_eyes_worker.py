"""Read sampled frames from a local decoder. Keep only numeric observations."""
from __future__ import annotations

import json
from itertools import chain, pairwise, permutations
import os
import subprocess
import sys

import numpy as np
from scipy import fft, ndimage


def _box(x, y, w, h):
    w, h = min(1., float(w)), min(1., float(h))
    return dict(x=round(max(0., min(float(x), 1-w)), 5), y=round(max(0., min(float(y), 1-h)), 5),
                w=round(w, 5), h=round(h, 5))


def _center(box):
    return box['x'] + box['w']/2, box['y'] + box['h']/2


def _median(boxes):
    return _box(*(np.median([b[k] for b in boxes]) for k in 'xywh'))


def _distance(left, right):
    return max(*(abs(a-b) for a, b in zip(_center(left), _center(right))),
               abs(left['w']-right['w'])/2, abs(left['h']-right['h'])/2)


def _webcam(gray, face):
    """Look for a straight inset border around the face, falling back to a bust crop."""
    height, width = gray.shape
    x, y, w, h = face
    cx, cy = x+w/2, y+h/2
    span = min(width, max(w*2.8, h*2.2))
    tall = min(height, h*2.08)
    approx = _box((cx-span/2)/width, (cy-tall*.43)/height, span/width, tall/height)

    def borders(matrix, center, pad, other, extent):
        stripe = matrix[max(0, int(other-extent*.75)):int(other+extent*.75)]
        if len(stripe) < 6:
            return None
        contrast = np.abs(np.diff(stripe.astype(np.int16), axis=1))
        straight = np.flatnonzero(((contrast > 19).mean(axis=0) > .69) & (contrast.mean(axis=0) > 32)) + 1
        edges = [0, *straight, stripe.shape[1]]
        left = [c for c in edges if .63*pad < center-c < 3*pad]
        right = [c for c in edges if .63*pad < c-center < 3*pad]
        if left and right and (left[-1] or right[0] < stripe.shape[1]):
            return left[-1], right[0]

    horizontal = borders(gray, cx, w, cy, h)
    vertical = borders(gray.T, cy, h, cx, w)
    if horizontal:
        approx.update(x=round(horizontal[0]/width, 5), w=round((horizontal[1]-horizontal[0])/width, 5))
    if vertical:
        approx.update(y=round(vertical[0]/height, 5), h=round((vertical[1]-vertical[0])/height, 5))
    return approx


def _small_faces(detector, frame):
    # Small webcam faces can fall below the detector's 24px minimum. Tile both
    # side margins in one second pass, returning coordinates in the original frame.
    h, w = frame.shape[:2]
    scale = 640/h
    width = int(320/scale)
    y = np.arange(640)*h//640
    x = np.arange(320)*width//320
    sides = frame[y[:, None], np.r_[x, w-width+x]]
    for face, _, score in detector.faces(sides):
        left, top, fw, fh = face
        if score < .78 or left < 320 < left+fw:
            continue
        x0 = left/scale if left < 320 else (left-320)/scale + w-width
        yield (x0, top/scale, fw/scale, fh/scale), score


def _cameras(detector, frame, gray):
    padded = np.zeros((640, 640, 3), np.uint8)
    height, width = frame.shape[:2]
    padded[:height, :width] = frame
    faces = []
    for face, _, score in detector.faces(padded):
        x, y, w, h = face
        if score < .70 or not (0 <= x+w/2 < width and 0 <= y+h/2 < height):
            continue
        faces.append((face, score))
    if len(faces) < 2 and width >= height >= 180:
        for face, score in _small_faces(detector, frame):
            x, y, w, h = face
            if any(abs(x+w/2-a-c/2) < .55*max(w, c) and abs(y+h/2-b-d/2) < .55*max(h, d)
                   for (a, b, c, d), _ in faces):
                continue
            faces.append((face, score))
    # Keep a stable left-to-right assignment even if the larger face changes.
    selected = sorted(faces, key=lambda row: -row[0][2]*row[0][3]*row[1])[:2]
    boxes = sorted((_webcam(gray, face) for face, _ in selected), key=lambda box: _center(box)[0])
    if len(boxes) == 2 and abs(_center(boxes[0])[0] - _center(boxes[1])[0]) < .1:
        boxes.sort(key=lambda box: _center(box)[1])
    return dict(zip(('camera', 'camera2'), boxes))


class _CameraSlots:
    """Keep camera assignments through a brief dropout or a change in left/right order."""

    def __init__(self):
        self.history = {}

    def assign(self, detections, at):
        names = ('camera', 'camera2')
        for name, path in list(self.history.items()):
            if at - path[-1][0] > 1.5:
                del self.history[name]

        def cost(name, box):
            path = self.history.get(name)
            if not path:
                return .22
            t, last = path[-1]
            cx, cy = _center(last)
            if len(path) == 2:
                prev, before = path[0]
                x, y = _center(before)
                dt = min(2., (at-t)/(t-prev))
                cx += max(-.12, min(.12, (cx-x)*dt))
                cy += max(-.12, min(.12, (cy-y)*dt))
            x, y = _center(box)
            return abs(cx-x) + abs(cy-y) + _distance(last, box)*.2

        boxes = list(detections.values())
        if len(boxes) == len(self.history) == 1:
            slots = tuple(self.history)
        else:
            slots = min(permutations(names, len(boxes)),
                        key=lambda order: sum(cost(name, box) for name, box in zip(order, boxes)))
        assigned = dict(zip(slots, boxes))
        for name, box in assigned.items():
            last = self.history.get(name, [])[-1:]
            if last and _distance(last[0][1], box) > .16:
                last = []
            self.history[name] = [*last, (at, box)]
        return assigned


def _camera_path(samples, fallback):
    """Smooth movement but do not zoom or pan after an isolated detection error."""
    if len(samples) < 3:
        return []
    positions = np.asarray([_center(box) for _, box in samples])
    nearby = ndimage.median_filter(positions, size=(3, 1), mode='nearest')
    # Median rejects isolated excursions but leaves a monotone pan unchanged.
    # Endpoints need a separate guard against a last-frame detection glitch.
    for i, j, k in ((0, 1, 2), (-1, -2, -3)):
        if np.max(np.abs(nearby[i]-nearby[j])) > max(.055, 3*np.max(np.abs(nearby[j]-nearby[k]))):
            nearby[i] = nearby[j]
    if np.max(np.ptp(nearby, axis=0)) < .014:
        return []
    if np.max(np.abs(np.diff(nearby, axis=0))) > .16:
        # Too many distinct changes for the scene budget. A fixed region is
        # safer than gliding between unrelated inset locations.
        return []
    centers = ndimage.gaussian_filter1d(nearby, .55, axis=0, mode='nearest')
    points = []
    w, h = fallback['w'], fallback['h']
    for (at, _), (x, y) in zip(samples, centers):
        box = _box(x-w/2, y-h/2, w, h)
        if not points or _distance(points[-1], box) >= .004 or at-points[-1]['time'] >= 1.:
            points.append(dict(time=at, **box))
    return points if len(points) > 1 else []


def _chat(gray):
    """Find stacks of aligned short text rows. Do not assume which side hosts chat."""
    height, width = gray.shape
    high = np.abs(np.diff(gray.astype(np.int16), axis=1)) > 53
    # Join letters into lines but leave the vertical blank space between messages.
    joined = ndimage.maximum_filter1d(high, size=max(5, width//65), axis=1)
    labels, _ = ndimage.label(joined)
    rows = []
    for ys, xs in ndimage.find_objects(labels):
        span, tall = xs.stop-xs.start, ys.stop-ys.start
        if not (.043*width <= span < .48*width and 3 <= tall <= max(12, height*.052)):
            continue
        strokes = high[ys, xs]
        if strokes.sum() < max(11, .11*span*tall) or strokes.sum(axis=0).astype(bool).sum() < .24*span:
            continue
        rows.append((xs.start, ys.start, xs.stop, ys.stop))
    if len(rows) < 5:
        return None
    best, selected = 0, None
    # One left margin, multiple short lines with similar height and line spacing.
    for x in set(r[0] for r in rows):
        aligned = [r for r in rows if abs(r[0]-x) <= max(4, width*.015)]
        if len(aligned) < 5:
            continue
        line = np.median([b-t for _, t, _, b in aligned])
        aligned = sorted((r for r in aligned if .53*line <= r[3]-r[1] <= 1.75*line), key=lambda r: r[1])
        run = []
        for row in aligned:
            if run and row[1]-run[-1][3] > 3*line:
                run = []
            if run and row[1] < run[-1][3]:
                continue
            run.append(row)
            if len(run) < 5 or row[3]-run[0][1] < height*.115:
                continue
            left = min(r[0] for r in run)
            right = max(r[2] for r in run)
            if right-left < width*.078 or left > width*.32 and right < width*.68:
                continue
            score = len(run)*(right-left)
            if score > best:
                best = score
                selected = _box(left/width-.012, run[0][1]/height-.03,
                                (right-left)/width+.052, (row[3]-run[0][1])/height+.06)
    return selected


def _motion(delta, regions, previous):
    """Follow the dominant local change, excluding webcams, chat and full-screen pans."""
    changed = delta > 24
    height, width = changed.shape
    for region in regions.values():
        x, y, w, h = (region[k] for k in 'xywh')
        changed[int(y*height):round((y+h)*height), int(x*width):round((x+w)*width)] = False
    if changed.mean() > .32:
        return None
    labels, count = ndimage.label(ndimage.maximum_filter(changed, size=5))
    if not count:
        return None
    counts = np.bincount(labels[changed], minlength=count+1)
    best, selected = 0, None
    for i, (ys, xs) in enumerate(ndimage.find_objects(labels), 1):
        if counts[i] < 9:
            continue
        w, h = (xs.stop-xs.start)/width, (ys.stop-ys.start)/height
        if w > .6 or h > .68:
            continue
        cx, cy = (xs.start+xs.stop)/(2*width), (ys.start+ys.stop)/(2*height)
        box = _box(cx-w/2, cy-h/2, w, h)
        distance = _distance(previous, box) if previous else abs(cx-.5)+abs(cy-.5)
        score = counts[i] / (1+distance*5)**2
        if score > best:
            best, selected = score, box
    return selected


def _window_sum(a, h, w):
    summed = np.pad(a.cumsum(axis=0, dtype=np.float64).cumsum(axis=1), ((1, 0), (1, 0)))
    return summed[h:, w:] + summed[:-h, :-w] - summed[h:, :-w] - summed[:-h, w:]


def _match(image, template):
    """Zero-mean normalized cross-correlation, without allocating a patch per pixel."""
    h, w = template.shape
    centered = template-template.mean()
    power = np.square(centered).sum()
    if power < template.size*9:
        return None
    shape = tuple(fft.next_fast_len(size) for size in image.shape)
    product = fft.rfft2(image, shape)*fft.rfft2(centered, shape).conj()
    cross = fft.irfft2(product, shape)[:image.shape[0]-h+1, :image.shape[1]-w+1]
    energy = _window_sum(image*image, h, w) - _window_sum(image, h, w)**2 / template.size
    confidence = cross / np.sqrt(np.maximum(energy, template.size*4)*power)
    y, x = np.unravel_index(confidence.argmax(), confidence.shape)
    return int(x), int(y), float(confidence[y, x])


class _Subject:
    """Seed on frame one. Track translation with bounded drift and no jump across cuts."""

    def __init__(self, image, target):
        height, width = image.shape
        self.target = target
        x, y, w, h = (target[k] for k in 'xywh')
        self.left = self.x = max(0, int(x*width)-4)
        self.top = self.y = max(0, int(y*height)-4)
        self.original = image[self.y:round((y+h)*height)+4, self.x:round((x+w)*width)+4].copy()
        self.template = self.original
        self.velocity = (0., 0.)
        self.misses = 0

    def follow(self, image):
        h, w = self.template.shape
        height, width = image.shape
        reach = max(14, width//7, height//7)
        dx, dy = self.velocity
        dt = self.misses + 1
        x = max(0, min(width-w, round(self.x+dx*dt)))
        y = max(0, min(height-h, round(self.y+dy*dt)))
        left, top = max(0, x-reach), max(0, y-reach)
        area = image[top:y+h+reach, left:x+w+reach]
        matched = _match(area, self.template)
        # After losing sight of the subject require a stronger match. Never
        # update the template or commit the predicted position on a miss.
        if not matched or matched[2] < (.68 if self.misses else .56):
            self.misses += 1
            return None
        dx, dy, confidence = matched
        self.velocity = ((left+dx-self.x)/dt, (top+dy-self.y)/dt)
        self.misses = 0
        self.x, self.y = left+dx, top+dy
        if confidence > .76:
            self.template = .72*self.original + .28*area[dy:dy+h, dx:dx+w]
        return _box(self.target['x']+(self.x-self.left)/width, self.target['y']+(self.y-self.top)/height,
                    self.target['w'], self.target['h'])


def _frames(request):
    height, width = request['height'], request['width']
    size = height*width*3
    options = {'creationflags': subprocess.CREATE_NO_WINDOW} if os.name == 'nt' else {}
    with subprocess.Popen(request['decoder'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, **options) as decoder:
        try:
            while pixels := decoder.stdout.read(size):
                if len(pixels) != size:
                    raise ValueError('Incomplete video frame.')
                yield np.frombuffer(pixels, dtype=np.uint8).reshape(height, width, 3)
            if decoder.wait():
                raise ValueError('Video could not be decoded.')
        finally:
            if decoder.poll() is None:
                decoder.kill()


def _different(a, b):
    return a.keys() != b.keys() or any(_distance(box, b[k]) > .16 for k, box in a.items())


def _boundaries(rows, end):
    # Require persistent layout changes, even when there's no hard cut in the game.
    # A single missed face or one-frame flash shouldn't change the crop.
    options = {}
    anchors = [i for i, row in enumerate(rows) if row['regions'] is not None]
    previous = rows[0]['regions']
    for j, index in enumerate(anchors[1:], 1):
        current = rows[index]['regions']
        if not _different(previous, current):
            # Compare neighboring positions, not distance from the beginning
            # of a pan. A moving subject is not a scene transition.
            previous = current
            continue
        if not rows[index]['cut']:
            # A camera can vanish briefly while the streamer turns away.
            # Ignore a dropout for up to a second, including a missed final
            # detection. Actual cuts and changes to chat still stand.
            missing = current.keys() < previous.keys() and ('chat' in previous) == ('chat' in current)
            if missing and j == len(anchors)-1:
                continue
            upcoming = anchors[j+1:j+(3 if missing else 2)]
            if any(rows[k]['time'] - rows[index]['time'] <= 1.01 and not _different(previous, rows[k]['regions'])
                   for k in upcoming):
                continue
        options[index] = 2.
        previous = current
    for i, row in enumerate(rows):
        if row['cut']:
            options[i] = options.get(i, 0) + 1.
        if row['lost']:
            options[i] = 5.
    picks = [0]
    for i in sorted(options, key=lambda index: (-options[index], index)):
        if len(picks) == 32:
            break
        at = rows[i]['time']
        if not rows[i]['lost'] and (at > end-.5 or any(abs(rows[j]['time']-at) < .8 for j in picks)):
            continue
        if i not in picks:
            picks.append(i)
    return sorted(picks) + [len(rows)]


def _scene(rows, end, manual):
    samples = [(r['time'], r['regions']) for r in rows if r['regions'] is not None]
    regions, paths = {}, {}
    for name in ('camera', 'camera2', 'chat'):
        boxes = [(t, r[name]) for t, r in samples if name in r]
        if boxes and len(boxes) >= len(samples)*.45:
            regions[name] = _median([b for _, b in boxes])
            if name != 'chat' and (path := _camera_path(boxes, regions[name])):
                paths[name] = path
    scene = dict(start=rows[0]['time'], end=end, regions=regions)
    # Preserve the second slot even if the first face has left the picture.
    # The scene budget can merge very rapid cuts. Never pan across those.
    if paths and not any(row['cut'] for row in rows[1:]):
        scene['camera_tracks'] = paths
    points = [(row['time'], row['object']) for row in rows if row['object']]
    if not points or not manual and len(points) < max(2, len(rows)*.2):
        return scene
    if not manual:
        # Keep crop size steady even as a moving subject's outline changes.
        area = _median([box for _, box in points])
        w, h = max(.14, area['w']*1.25), max(.19, area['h']*1.25)
        centers = np.array([_center(box) for _, box in points])
        centers = ndimage.gaussian_filter1d(centers, 1.25, axis=0, mode='nearest')
        points = [(time, _box(x-w/2, y-h/2, w, h)) for (time, _), (x, y) in zip(points, centers)]
    regions['object'] = points[0][1]
    # Retain the endpoints and emit sparse keys for a moving subject. Smoothing
    # applies to motion proposals only, never to the user's explicit first crop.
    track = []
    for at, box in points:
        if not track or _distance(track[-1], box) >= .004 or at-track[-1]['time'] >= 1.:
            track.append(dict(time=at, **box))
    if track[-1]['time'] != points[-1][0]:
        track.append(dict(time=points[-1][0], **points[-1][1]))
    if len(track) > 3*(end-rows[0]['time'])+1:
        indices = np.linspace(0, len(track)-1, max(2, int(3*(end-rows[0]['time']))))
        track = [track[round(i)] for i in indices]
    if len(track) > 1:
        scene['track'] = track
    return scene


def _cut(delta):
    return (delta > 60).mean() > .72 and delta.mean() > 80


def _analyze(request, frames, detector, report):
    start, end, fps = request['start'], request['end'], request['fps']
    target = request['target']
    rows = []
    previous = subject = moving = None
    regions = {}
    cameras = _CameraSlots()
    missing = None
    # One frame of lookahead lets us distinguish a flash from an actual cut.
    for i, (frame, following) in enumerate(pairwise(chain(frames, (None,)))):
        at = round(start+i/fps, 6) if i else start
        if at >= end:
            break
        # Sample colors for scene changes so that e.g. red to blue also counts.
        thumb = frame[::4, ::4].astype(np.int16)
        delta = np.abs(thumb-previous).max(axis=2) if i else None
        cut = bool(i and _cut(delta))
        if cut and following is not None:
            rebound = np.abs(following[::4, ::4] - previous).max(axis=2)
            if rebound.mean() < delta.mean() * .28:
                rows.append(dict(time=at, cut=False, lost=False, regions=None, object=moving))
                continue
        previous = thumb
        check = i % fps == 0 or cut
        # Extra samples for active camera paths, keeping the original rate
        # for streams without cameras and for the text detector.
        check_camera = check or (bool(cameras.history) and i % fps == fps//2)
        if check_camera or subject is not None:
            gray = ((frame[:, :, 1].astype(np.uint16)*2 + frame[:, :, 0] + frame[:, :, 2])//4).astype(np.uint8)
        if check_camera:
            if cut:
                cameras = _CameraSlots()
            chat = _chat(gray) if check else regions.get('chat')
            regions = cameras.assign(_cameras(detector, frame, gray), at) if detector else {}
            if chat is not None:
                regions['chat'] = chat
        if target is not None:
            if not i:
                subject = _Subject(gray[::2, ::2].astype(np.float32), target)
                moving = target
            elif subject:
                moving = None if cut else subject.follow(gray[::2, ::2].astype(np.float32))
                if moving is None:
                    if missing is None:
                        missing = len(rows)
                    if cut or subject.misses > fps//2:
                        subject = None
                else:
                    missing = None
        else:
            moving = _motion(delta, regions, moving) if i and not cut else None
        rows.append(dict(time=at, cut=cut, lost=False, regions=regions if check_camera else None, object=moving))
        if check:
            report(min(98, round(2+96*(at-start)/(end-start))))
    if not rows:
        raise ValueError('No video frames found.')
    if missing is not None:
        rows[missing]['lost'] = True
    cuts = _boundaries(rows, end)
    scenes = [_scene(rows[a:b], rows[b]['time'] if b < len(rows) else end, target is not None)
              for a, b in zip(cuts, cuts[1:])]
    warnings = []
    if miss := next((row for row in rows if row['lost']), None):
        warnings.append(f"Studio lost sight of the subject at {miss['time']:.2f} s. "
                        'Check the framing after this point.')
    if len(scenes) == 32:
        warnings.append('This clip has many cuts. Review the framing between scene changes.')
    return dict(scenes=scenes, warnings=warnings, cameras_checked=detector is not None)


def run(request):
    detector = None
    if request['faces']:
        from .revoice_face_worker import Detector
        detector = Detector()

    def report(percent):
        print('MYMIO_PROGRESS ' + json.dumps({'percent': percent}), flush=True)

    return _analyze(request, _frames(request), detector, report)


if __name__ == '__main__':
    print(json.dumps(run(json.loads(sys.argv[1])), allow_nan=False))
