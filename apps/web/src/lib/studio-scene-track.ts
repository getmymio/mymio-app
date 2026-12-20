/** Motion data lives in source coordinates and source seconds, before crop,
 * stabilization, mirroring or layout. Left and right refer to screen sides. */
type XY = [number, number];
export type SceneTrackPoint = {
  time: number;
  x: number;
  y: number;
  confidence: number;
  width?: number;
  height?: number;
  leftEye?: XY;
  rightEye?: XY;
  leftIris?: XY;
  rightIris?: XY;
  leftBrow?: XY;
  rightBrow?: XY;
  mouth?: XY;
  leftBlink?: number;
  rightBlink?: number;
  open?: number;
  anchor?: boolean;
};

export type SceneTrackOptions = {
  start: number;
  end: number;
  kind: 'face' | 'point';
  x: number;
  y: number;
  /** To correct a track, start a new solve here and retain earlier samples. */
  anchorTime?: number;
  prior?: readonly SceneTrackPoint[];
  signal: AbortSignal;
  progress: (fraction: number) => void;
};

/** An absent or interrupted track cannot be used to position an effect. */
export function sampleSceneTrack(points: readonly SceneTrackPoint[], time: number): SceneTrackPoint | null {
  if (!points.length || !Number.isFinite(time) || time < points[0].time || time > points[points.length - 1].time) {
    return null;
  }
  let start = 0,
    end = points.length - 1;
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (points[mid].time < time) start = mid + 1;
    else end = mid;
  }
  const b = points[end];
  if (!(b.confidence > 0)) return null;
  if (time === b.time) return b;
  const a = points[end - 1];
  if (!a || !(a.confidence > 0) || b.time - a.time > 0.2) return null;
  if (b.anchor) return { ...a, time }; // Do not animate a jump to a corrected anchor.
  const t = (time - a.time) / (b.time - a.time);
  const mix = (x: number, y: number) => x + t * (y - x);
  const point: SceneTrackPoint = {
    time,
    x: mix(a.x, b.x),
    y: mix(a.y, b.y),
    confidence: Math.min(a.confidence, b.confidence),
  };
  for (const key of ['width', 'height', 'open', 'leftBlink', 'rightBlink'] as const) {
    if (a[key] != null && b[key] != null) point[key] = mix(a[key], b[key]);
  }
  for (const key of ['leftEye', 'rightEye', 'leftIris', 'rightIris', 'leftBrow', 'rightBrow', 'mouth'] as const) {
    const p = a[key],
      q = b[key];
    if (p && q) point[key] = [mix(p[0], q[0]), mix(p[1], q[1])];
  }
  return point;
}

const readError = 'Yap! could not read these frames. Try a local MP4 or set the position by hand.';

/** Walk a sorted series of timestamps through one decoder. A seek per frame
 * would repeatedly decode the same keyframe interval on long camera takes.
 * Unsupported codecs can still fall back to the ordinary HTML video decoder. */
async function* decodeSamples(
  video: HTMLVideoElement,
  times: number[],
  width: number,
  height: number,
  signal: AbortSignal
) {
  let next = 0;
  if (typeof VideoDecoder !== 'undefined') {
    const m = await import('mediabunny');
    signal.throwIfAborted();
    const input = new m.Input({
      formats: [m.MP4, m.WEBM, m.MATROSKA, m.QTFF],
      source: new m.UrlSource(video.currentSrc, { maxCacheSize: 8 * 1024 * 1024, getRetryDelay: () => null }),
    });
    const close = () => input.dispose();
    signal.addEventListener('abort', close, { once: true });
    // A stalled read must not block the job once the fallback can play it.
    let timer = setTimeout(close, 15000);
    try {
      const track = await input.getPrimaryVideoTrack();
      if (track && (await track.canDecode())) {
        const origin = await track.getFirstTimestamp();
        const sink = new m.CanvasSink(track, { poolSize: 2, width, height, fit: 'fill' });
        for await (const sample of sink.canvasesAtTimestamps(times.map((t) => t + origin))) {
          clearTimeout(timer);
          if (!sample) break;
          const bitmap = await createImageBitmap(sample.canvas);
          yield { bitmap, time: times[next++] };
          timer = setTimeout(close, 15000);
        }
      }
    } catch {
      signal.throwIfAborted();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', close);
      close();
    }
  }
  for (; next < times.length; next++) {
    signal.throwIfAborted();
    const time = times[next];
    if (Math.abs(video.currentTime - time) > 0.00001) {
      await waitForFrame(
        video,
        signal,
        () => {
          video.currentTime = time;
        },
        'seeked'
      );
    }
    const bitmap = await createImageBitmap(video, {
      resizeWidth: width,
      resizeHeight: height,
      resizeQuality: 'low',
    });
    yield { bitmap, time };
  }
}

function waitForFrame(
  video: HTMLVideoElement,
  signal: AbortSignal,
  action: () => void,
  event: 'loadeddata' | 'seeked'
) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', fail);
      signal.removeEventListener('abort', stop);
    };
    const ready = () => {
      cleanup();
      resolve();
    };
    const fail = () => {
      cleanup();
      reject(Error(readError));
    };
    const stop = () => {
      cleanup();
      reject(signal.reason);
    };
    const timer = setTimeout(fail, 15000);
    video.addEventListener(event, ready, { once: true });
    video.addEventListener('error', fail, { once: true });
    signal.addEventListener('abort', stop, { once: true });
    try {
      action();
    } catch {
      fail();
    }
  });
}

type TrackReply = { ready?: boolean; point?: SceneTrackPoint; mask?: ImageBitmap; error?: boolean };
type TrackRequest =
  | Pick<SceneTrackOptions, 'kind' | 'x' | 'y'>
  | { kind: 'matte' }
  | { time?: number; bitmap: ImageBitmap };
type WorkerOptions = { signal: AbortSignal; kind: SceneTrackOptions['kind'] | 'matte' };
const workerPath = '/studio/scene-track/track-worker.js';
const matteError = 'The local background cutout is unavailable. Try a current desktop browser or turn off Cutout.';

// Single frame in flight. Closing the editor or cancelling stops a pending
// seek or inference immediately, including during the initial model load.
function workerStep(worker: Worker, data: TrackRequest, options: WorkerOptions) {
  const { signal, kind } = options;
  return new Promise<TrackReply>((resolve, reject) => {
    const clear = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
    };
    const stop = () => {
      clear();
      reject(signal.reason);
    };
    const fail = () => {
      clear();
      reject(
        Error(
          kind === 'matte'
            ? matteError
            : kind === 'face'
              ? 'Face tracking could not run locally. Reopen Studio in a current desktop browser or try Follow point.'
              : 'Point tracking could not run. Try a current desktop browser or position the effect by hand.'
        )
      );
    };
    const timer = setTimeout(fail, 'kind' in data ? 30000 : 12000);
    signal.addEventListener('abort', stop, { once: true });
    worker.onerror = worker.onmessageerror = fail;
    worker.onmessage = ({ data: result }: MessageEvent<TrackReply>) => {
      if (result.error || ('kind' in data ? !result.ready : kind === 'matte' ? !result.mask : !result.point))
        return fail();
      clear();
      resolve(result);
    };
    if (signal.aborted) return stop();
    try {
      worker.postMessage(data, 'bitmap' in data ? [data.bitmap] : []);
    } catch {
      fail();
    }
  });
}

/** Analyze a bounded scene without changing the editor's playback position.
 * The first frame supplies the point or selects the face nearest that point.
 * Lost targets have confidence zero. A long loss ends the usable range. */
export async function trackScene(
  source: HTMLVideoElement,
  options: SceneTrackOptions
): Promise<SceneTrackPoint[]> {
  const { start, end, kind, x, y, signal, progress } = options;
  signal.throwIfAborted();
  if (![start, end, x, y].every(Number.isFinite) || start < 0 || end <= start || end - start > 120.001) {
    throw Error('Select a scene of up to two minutes for tracking.');
  }
  if (x < 0 || x > 1 || y < 0 || y > 1) throw Error('Choose a point inside the picture.');
  const from = options.anchorTime ?? start;
  if (!Number.isFinite(from) || from < start || from >= end)
    throw Error('Choose a correction time inside the scene.');
  const url = source.currentSrc || source.src;
  if (!url || source.srcObject) throw Error('Choose a recorded video to follow movement.');
  if (
    typeof Worker === 'undefined' ||
    typeof createImageBitmap !== 'function' ||
    typeof OffscreenCanvas === 'undefined'
  ) {
    throw Error(
      'This browser cannot follow movement. Try a current desktop browser or position the effect by hand.'
    );
  }
  const video = document.createElement('video');
  video.muted = video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = source.crossOrigin || 'anonymous';
  const worker = new Worker(workerPath);
  try {
    progress(0);
    await waitForFrame(
      video,
      signal,
      () => {
        video.src = url;
      },
      'loadeddata'
    );
    if (
      !Number.isFinite(video.duration) ||
      start >= video.duration ||
      end > video.duration + 0.025 ||
      Math.min(video.videoWidth, video.videoHeight) < 24
    )
      throw Error(readError);
    await workerStep(worker, { kind, x, y }, options);
    const scale = Math.min(1, (kind === 'face' ? 800 : 480) / Math.max(video.videoWidth, video.videoHeight));
    const resizeWidth = Math.round(video.videoWidth * scale);
    const resizeHeight = Math.round(video.videoHeight * scale);
    const count = Math.max(1, Math.ceil((end - from) * (kind === 'face' ? 15 : 12)));
    const times = Array.from({ length: count }, (_, i) => from + ((end - from) * i) / count);
    const points = options.prior?.filter((p) => p.time >= start && p.time < from) ?? [];
    let done = 0;
    let misses = 0;
    for await (const { bitmap, time } of decodeSamples(video, times, resizeWidth, resizeHeight, signal)) {
      let result: TrackReply;
      try {
        result = await workerStep(worker, { bitmap, time }, options);
      } finally {
        bitmap.close();
      }
      const point = result.point;
      if (!point) throw Error(readError);
      if (!done && !point.confidence) {
        throw Error(
          kind === 'face'
            ? 'Choose a clear face at the start of tracking. For a group, click the person to follow.'
            : 'Select a visible detail at the start of tracking, such as the corner of a button or a logo.'
        );
      }
      if (!done) point.anchor = true;
      done++;
      points.push(point);
      misses = point.confidence ? 0 : misses + 1;
      if (misses >= 4) break;
      progress(done / count);
    }
    signal.throwIfAborted();
    // Hold the last observation only to the end of this half-open sample.
    points.push({ ...points[points.length - 1], time: end });
    if (misses >= 4) progress(1);
    return points;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException) throw Error(readError);
    throw error;
  } finally {
    worker.terminate();
    video.removeAttribute('src');
    video.load();
  }
}

/** One session per simultaneously visible presenter. A session reuses its
 * output canvas and expects calls in order, including when rendering a seek.
 * The caller owns the source image and must close the session when finished.
 * A foreground estimate is a creative effect, never a privacy guarantee. */
export function createPresenterMatte() {
  const surface = document.createElement('canvas');
  const context = surface.getContext('2d');
  const lifetime = new AbortController();
  let worker: Worker | null = null;
  let busy = false;

  function close() {
    lifetime.abort();
    worker?.terminate();
    worker = null;
    surface.width = surface.height = 0;
  }

  async function cutout(source: CanvasImageSource, width: number, height: number, signal?: AbortSignal) {
    lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (
      !context ||
      typeof Worker === 'undefined' ||
      typeof OffscreenCanvas === 'undefined' ||
      typeof createImageBitmap !== 'function'
    )
      throw Error(matteError);
    if (busy) throw Error('Finish the current cutout before preparing another frame.');
    if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 8192) || width * height > 16777216) {
      throw Error('Choose a smaller picture for background removal.');
    }
    busy = true;
    const cancel = new AbortController();
    const stop = () => cancel.abort(signal?.aborted ? signal.reason : lifetime.signal.reason);
    signal?.addEventListener('abort', stop, { once: true });
    lifetime.signal.addEventListener('abort', stop, { once: true });
    const options: WorkerOptions = { kind: 'matte', signal: cancel.signal };
    try {
      // Snapshot before awaiting the worker. Input can be a moving video or
      // a decoder-owned canvas that will be reused for the next frame.
      if (surface.width !== width) surface.width = width;
      if (surface.height !== height) surface.height = height;
      context.clearRect(0, 0, width, height);
      context.drawImage(source, 0, 0, width, height);
      if (!worker) {
        worker = new Worker(workerPath);
        await workerStep(worker, { kind: 'matte' }, options);
      }
      const scale = Math.min(1, 512 / Math.max(width, height));
      const bitmap = await createImageBitmap(surface, {
        resizeWidth: Math.max(1, Math.round(width * scale)),
        resizeHeight: Math.max(1, Math.round(height * scale)),
        resizeQuality: 'low',
      });
      let result: TrackReply;
      try {
        cancel.signal.throwIfAborted();
        result = await workerStep(worker, { bitmap }, options);
      } finally {
        bitmap.close();
      }
      const { mask } = result;
      if (!mask) throw Error(matteError);
      context.save();
      try {
        cancel.signal.throwIfAborted();
        context.globalCompositeOperation = 'destination-in';
        context.drawImage(mask, 0, 0, width, height);
      } finally {
        mask.close();
        context.restore();
      }
      return surface;
    } catch {
      context.clearRect(0, 0, width, height);
      worker?.terminate();
      worker = null;
      cancel.signal.throwIfAborted();
      throw Error(matteError);
    } finally {
      signal?.removeEventListener('abort', stop);
      lifetime.signal.removeEventListener('abort', stop);
      busy = false;
    }
  }
  return { cutout, close };
}
