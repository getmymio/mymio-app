// A classic worker is needed by this local version of the WASM loader,
// which uses importScripts. Only normalized controls are returned to Studio.
'use strict';

let detector;
let segmenter;
let target;
let lost = 0;
let previous;
let template;
let surface;

async function openModel(kind) {
  const {FaceLandmarker, FilesetResolver, ImageSegmenter} = await import('./vision_bundle.mjs');
  const files = await FilesetResolver.forVisionTasks(new URL('.', self.location.href).href.slice(0, -1));
  if (kind === 'matte') {
    // Independent frames make a seek and a sequential render agree.
    segmenter = await ImageSegmenter.createFromOptions(files, {
      baseOptions: {modelAssetPath: new URL('selfie_segmenter.tflite', self.location.href).href, delegate: 'CPU'},
      runningMode: 'IMAGE', outputConfidenceMasks: true, outputCategoryMask: false,
    });
    return;
  }
  detector = await FaceLandmarker.createFromOptions(files, {
    baseOptions: {modelAssetPath: new URL('face_landmarker.task', self.location.href).href, delegate: 'CPU'},
    runningMode: 'VIDEO',
    numFaces: 4,
    minFaceDetectionConfidence: .6,
    minFacePresenceConfidence: .6,
    minTrackingConfidence: .65,
    outputFaceBlendshapes: true,
  });
}

function matte(bitmap) {
  // Copy the confidence values inside the callback. The model releases its
  // backing memory as soon as the callback returns.
  let mask;
  segmenter.segment(bitmap, result => {
    const person = result.confidenceMasks?.at(-1);
    if (!person) return;
    const {width, height} = person;
    if (!surface) surface = new OffscreenCanvas(width, height).getContext('2d');
    if (surface.canvas.width !== width) surface.canvas.width = width;
    if (surface.canvas.height !== height) surface.canvas.height = height;
    const raw = person.getAsFloat32Array();
    const pixels = surface.createImageData(width, height);
    for (let i = 0; i < raw.length; i++) {
      const c = unit((raw[i] - .32) / .44);
      pixels.data[i * 4 + 3] = 255 * c * c * (3 - 2 * c);
    }
    surface.putImageData(pixels, 0, 0);
    mask = surface.canvas.transferToImageBitmap();
  });
  if (!mask) throw Error('missing mask');
  return mask;
}

const unit = v => Math.max(0, Math.min(1, v));

function landmarks(mesh, scores) {
  let minX = 1, minY = 1, maxX = 0, maxY = 0;
  for (const {x, y} of mesh) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const mid = (a, b) => [unit((mesh[a].x + mesh[b].x) / 2), unit((mesh[a].y + mesh[b].y) / 2)];
  const score = name => unit(scores?.categories.find(s => s.categoryName === name)?.score ?? 0);
  // Left and right are screen positions, not the subject's own left and right.
  return {
    x: unit((minX + maxX) / 2), y: unit((minY + maxY) / 2),
    width: unit(maxX - minX), height: unit(maxY - minY),
    leftEye: mid(33, 133), rightEye: mid(362, 263), mouth: mid(13, 14),
    leftIris: mid(468, 468), rightIris: mid(473, 473),
    leftBrow: mid(105, 107), rightBrow: mid(334, 336),
    leftBlink: score('eyeBlinkRight'), rightBlink: score('eyeBlinkLeft'), open: score('jawOpen'),
  };
}

function locateFace(bitmap, time) {
  const faces = detector.detectForVideo(bitmap, Math.round(time * 1000));
  const initial = !target.width;
  const candidates = [];
  for (let i = 0; i < faces.faceLandmarks.length; ++i) {
    const face = landmarks(faces.faceLandmarks[i], faces.faceBlendshapes?.[i]);
    if (!(face.width * bitmap.width > 34 && face.height * bitmap.height > 34)) continue;
    const dx = (face.x - target.x) / (target.width || face.width);
    const dy = (face.y - target.y) / (target.height || face.height);
    const size = initial ? 0 : Math.abs(Math.log(face.width / target.width));
    const cost = Math.hypot(dx, dy) + size * .65;
    if (initial || cost < .85) candidates.push({face, cost});
  }
  candidates.sort((a, b) => a.cost - b.cost);
  if (!candidates.length || (candidates[1] && candidates[1].cost - candidates[0].cost < .18)) return null;
  const {face, cost} = candidates[0];
  if (initial && faces.faceLandmarks.length > 1 && cost > 1) return null;
  // Smooth frame jitter, but leave eyelids, irises and mouth articulation intact.
  if (!initial && !lost) {
    const follow = Math.min(.96, .5 + cost * 1.6);
    for (const key of ['x', 'y', 'width', 'height']) face[key] = target[key] + follow * (face[key] - target[key]);
  }
  // This is a geometric match score, not a probability of the speaker's identity.
  return {...face, confidence: initial ? 1 : unit(1 - .65 * cost)};
}

function luminance(bitmap) {
  if (!surface) {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    surface = canvas.getContext('2d', {willReadFrequently: true});
    if (!surface) throw Error('no frame reader');
  }
  const {width, height} = bitmap;
  surface.drawImage(bitmap, 0, 0);
  const rgba = surface.getImageData(0, 0, width, height).data;
  const grey = new Uint8Array(width * height);
  for (let p = 0; p < grey.length; p++) {
    const i = p * 4;
    grey[p] = (rgba[i] * 77 + rgba[i + 1] * 150 + rgba[i + 2] * 29) >> 8;
  }
  return grey;
}

function cutDetected(frame) {
  let diff = 0;
  let count = 0;
  if (previous) {
    for (let i = 0; i < frame.length; i += 97) {
      diff += Math.abs(previous[i] - frame[i]);
      count++;
    }
  }
  previous = frame;
  return count > 0 && diff / count > 70;
}

// Choose the smallest textured patch around the requested point, preserving
// the offset for off-center clicks on buttons or near the edge of the frame.
function pointTemplate(frame, width, height, x, y) {
  for (const r of [9, 16, 27]) {
    const left = Math.min(r, x), top = Math.min(r, y);
    const right = Math.min(r, width - 1 - x), bottom = Math.min(r, height - 1 - y);
    const stride = Math.max(1, Math.round(r / 8));
    const indices = [];
    let total = 0;
    const center = y * width + x;
    for (let dy = -top; dy <= bottom; dy += stride) {
      for (let dx = -left; dx <= right; dx += stride) {
        const p = dy * width + dx;
        indices.push(p);
        total += frame[center + p];
      }
    }
    const mean = total / indices.length;
    const weights = indices.map(i => frame[center + i] - mean);
    const energy = weights.reduce((sum, c) => sum + c * c, 0);
    if (energy < 64 * indices.length) continue;
    return {
      offsets: new Int32Array(indices),
      weights: new Float32Array(weights),
      energy, left, top, right, bottom, x, y, dx: 0, dy: 0,
    };
  }
  return null;
}

// Zero-mean normalized cross correlation tolerates brightness changes. Always
// compare to the original anchor to avoid walking onto a nearby moving edge.
function matchPatch(frame, center, pattern) {
  let total = 0, squares = 0, product = 0;
  const {offsets, weights, energy} = pattern;
  for (let i = 0; i < offsets.length; i++) {
    const p = frame[center + offsets[i]];
    total += p;
    squares += p * p;
    product += weights[i] * p;
  }
  const variance = squares - total * total / offsets.length;
  return variance < offsets.length * 9 ? 0 : product / Math.sqrt(variance * energy);
}

function locatePoint(frame, width, height) {
  if (!template) {
    template = pointTemplate(frame, width, height, Math.round(target.x * (width - 1)), Math.round(target.y * (height - 1)));
    if (!template) return null;
    return {...target, confidence: 1};
  }
  const {left, top, right, bottom} = template;
  const predictX = Math.round(template.x + template.dx * (lost + 1));
  const predictY = Math.round(template.y + template.dy * (lost + 1));
  const radius = Math.min(46, Math.round(Math.max(width, height) * .08));
  let best = -Infinity, hitX = 0, hitY = 0, confidence = 0;
  function scan(cx, cy, range, stride) {
    const xStart = Math.max(left, cx - range), xEnd = Math.min(width - 1 - right, cx + range);
    const yStart = Math.max(top, cy - range), yEnd = Math.min(height - 1 - bottom, cy + range);
    for (let y = yStart; y <= yEnd; y += stride) {
      for (let x = xStart; x <= xEnd; x += stride) {
        const match = matchPatch(frame, y * width + x, template);
        const score = match - .002 * (Math.abs(x - predictX) + Math.abs(y - predictY));
        if (score > best) {
          best = score;
          hitX = x;
          hitY = y;
          confidence = unit(match);
        }
      }
    }
  }
  scan(predictX, predictY, 3, 1);
  if (best < .92) {
    scan(predictX, predictY, radius, 2);
    scan(hitX, hitY, 2, 1);
  }
  if (confidence < (lost ? .82 : .66)) return null;
  template.dx = (hitX - template.x) / (lost + 1);
  template.dy = (hitY - template.y) / (lost + 1);
  template.x = hitX;
  template.y = hitY;
  return {x: hitX / (width - 1), y: hitY / (height - 1), confidence};
}

function analyze(bitmap, time) {
  const frame = luminance(bitmap);
  // Never silently follow a new subject through a scene boundary or long occlusion.
  if (cutDetected(frame)) lost = Infinity;
  const match = lost > 3 ? null : detector ? locateFace(bitmap, time) : locatePoint(frame, bitmap.width, bitmap.height);
  if (!match) {
    lost++;
    return {time, confidence: 0, x: target.x, y: target.y};
  }
  target = match;
  lost = 0;
  return {time, ...match};
}

self.onmessage = async ({data}) => {
  try {
    if (data.kind) {
      target = {x: data.x, y: data.y};
      if (data.kind !== 'point') await openModel(data.kind);
      self.postMessage({ready: true});
    } else if (segmenter) {
      const mask = matte(data.bitmap);
      self.postMessage({mask}, [mask]);
    } else {
      self.postMessage({point: analyze(data.bitmap, data.time)});
    }
  } catch (error) {
    self.postMessage({error: true});
  } finally {
    data.bitmap?.close();
  }
};
