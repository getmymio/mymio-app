import { videoTime } from './studio-video';

export type DemoStill = {
  image: Blob;
  title: string;
  focus?: { x: number; y: number };
  time?: number;
};

const maxEdge = 1920;
const width = 320,
  height = 180;
const unreadable = 'Studio could not read a picture from this recording. Try an MP4 or add screenshots instead.';

async function still(
  source: ImageBitmap | HTMLVideoElement,
  w: number,
  h: number,
  title: string
): Promise<DemoStill> {
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser could not prepare a screenshot.');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.97));
  if (!image) throw new Error('Studio could not save this frame. Try another picture.');
  return { image, title };
}

export async function readScreenshot(file: File): Promise<DemoStill> {
  if (file.size > 25 * 1024 * 1024) throw new Error('Choose a screenshot smaller than 25 MB.');
  // Inspect the actual file signature. Neither extensions nor clipboard MIME types are reliable.
  const header = String.fromCharCode(...new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  if (
    !(
      header.startsWith('\x89PNG\r\n\x1a\n') ||
      header.startsWith('\xff\xd8\xff') ||
      (header.startsWith('RIFF') && header.slice(8) === 'WEBP')
    )
  ) {
    throw new Error('Choose a PNG, JPEG or WebP screenshot.');
  }
  const image = await createImageBitmap(file).catch(() => {
    throw new Error('This screenshot could not be opened. Try saving it again as a PNG.');
  });
  try {
    const title = file.name
      .replace(/\.[^.]*$/, '')
      .trim()
      .slice(0, 100);
    return await still(image, image.width, image.height, title);
  } finally {
    image.close();
  }
}

export async function captureStill(video: HTMLVideoElement, title: string): Promise<DemoStill> {
  if (video.readyState < 2 || video.seeking || !video.videoWidth || !video.videoHeight) {
    throw new Error('Wait until the picture appears, then capture this step again.');
  }
  return still(video, video.videoWidth, video.videoHeight, title);
}

function waitFor(
  video: HTMLVideoElement,
  event: 'loadeddata' | 'seeked',
  signal: AbortSignal,
  action: () => void
) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', failed);
      signal.removeEventListener('abort', stop);
    };
    const ready = () => {
      clean();
      resolve();
    };
    const failed = () => {
      clean();
      reject(new Error(unreadable));
    };
    const stop = () => {
      clean();
      reject(signal.reason);
    };
    const timer = setTimeout(failed, 15000);
    signal.addEventListener('abort', stop, { once: true });
    video.addEventListener(event, ready, { once: true });
    video.addEventListener('error', failed, { once: true });
    try {
      action();
    } catch {
      failed();
    }
  });
}

// Use a dedicated decoder so analysis cannot move the editor playhead or change playback.
export async function withRecording<T>(
  url: string,
  signal: AbortSignal,
  read: (video: HTMLVideoElement) => Promise<T>
) {
  signal.throwIfAborted();
  const video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  try {
    await waitFor(video, 'loadeddata', signal, () => {
      video.src = url;
    });
    if (!video.videoWidth || !video.videoHeight) throw new Error(unreadable);
    return await read(video);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException) throw new Error(unreadable);
    throw error;
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}

export async function seek(video: HTMLVideoElement, time: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!Number.isFinite(time) || time < 0 || time > video.duration + 0.05) {
    throw new Error('Choose a time within this recording.');
  }
  const point = Math.min(time, Math.max(0, video.duration - 0.001));
  if (Math.abs(video.currentTime - point) > 0.0001) {
    await waitFor(video, 'seeked', signal, () => {
      video.currentTime = point;
    });
  }
  signal.throwIfAborted();
  if (video.readyState < 2 || video.seeking) throw new Error(unreadable);
}

async function recordingStill(video: HTMLVideoElement, time: number, signal: AbortSignal) {
  await seek(video, time, signal);
  const position = video.currentTime;
  const result = await captureStill(video, videoTime(position, true));
  signal.throwIfAborted();
  return { ...result, time: position };
}

export function frameAt(url: string, time: number, signal: AbortSignal): Promise<DemoStill> {
  return withRecording(url, signal, (video) => recordingStill(video, time, signal));
}

type Sample = { time: number; pixels: Uint8ClampedArray };

// Measure RGB changes so that a status changing color can register even at constant luma.
// An isolated pointer or blinking caret is usually too small to fill a change tile.
function change(a: Sample, b: Sample) {
  const tiles = new Uint16Array(20 * 12);
  let count = 0,
    peak = 0,
    sumX = 0,
    sumY = 0;
  for (let p = 0; p < width * height; p++) {
    const i = 4 * p;
    if (
      Math.abs(a.pixels[i] - b.pixels[i]) < 28 &&
      Math.abs(a.pixels[i + 1] - b.pixels[i + 1]) < 28 &&
      Math.abs(a.pixels[i + 2] - b.pixels[i + 2]) < 28
    )
      continue;
    const x = p % width,
      y = Math.floor(p / width);
    peak = Math.max(peak, ++tiles[Math.floor(y / 15) * 20 + Math.floor(x / 16)]);
    sumX += x + 0.5;
    sumY += y + 0.5;
    count++;
  }
  if (count < 40 || (peak < 20 && count < 150)) return { count: 0 };
  const x = sumX / count / width,
    y = sumY / count / height;
  // A page-wide transition has no single trustworthy focus point.
  const focus = count < width * height * 0.22 ? { x, y } : undefined;
  return { count, focus };
}

/** Keep just the stable states of a user-approved tab. Do not persist a raw recording. */
export async function watchScreens(
  video: HTMLVideoElement,
  limit: number,
  finish: AbortSignal,
  cancel: AbortSignal,
  report: (count: number) => void
) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const c = canvas.getContext('2d', { willReadFrequently: true });
  if (!c) throw Error('Automatic capture is unavailable. Use Capture step instead.');
  const states: Sample[] = [],
    screens: DemoStill[] = [];
  const start = performance.now();
  let previous: Sample | undefined;
  while (!finish.aborted && performance.now() - start < 120000 && screens.length < Math.min(12, limit)) {
    cancel.throwIfAborted();
    if (video.readyState >= 2 && video.videoWidth) {
      c.drawImage(video, 0, 0, width, height);
      const now = { time: performance.now(), pixels: c.getImageData(0, 0, width, height).data };
      if (previous && change(previous, now).count <= 80 && states.every((s) => change(s, now).count > 0)) {
        const focus = states.length ? change(states[states.length - 1], now).focus : undefined;
        const picture = await captureStill(video, '');
        cancel.throwIfAborted();
        states.push(now);
        screens.push({ ...picture, focus });
        report(screens.length);
      }
      previous = now;
    }
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  cancel.throwIfAborted();
  return screens;
}

/** Score the onset of a change against the following frame. Prefer settled UI states. */
export function chooseDemoSteps(samples: Sample[], limit: number) {
  if (!samples.length || limit < 1) return [];
  const changes = samples.slice(1).map((frame, i) => change(samples[i], frame).count);
  // Allow for persistent motion such as a small presenter inset in a screen recording.
  const floor = [...changes].sort((a, b) => a - b)[Math.floor(changes.length / 4)] ?? 0;
  const settle = Math.max(100, floor * 2);
  const candidates = [];
  let previous = samples[0];
  for (let i = 1; i < samples.length - 1; i++) {
    if (changes[i - 1] <= floor || changes[i] > settle) continue;
    // Compare against the previous settled screen, skipping intermediate animation frames.
    const entry = change(previous, samples[i]);
    if (!entry.count || (changes[i] && !change(previous, samples[i + 1]).count)) continue;
    previous = samples[i];
    const score = Math.log1p(entry.count) / (1 + changes[i] / settle);
    candidates.push({ sample: samples[i], focus: entry.focus, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  const selected: { sample: Sample; focus?: DemoStill['focus'] }[] = [{ sample: samples[0] }];
  for (const candidate of candidates) {
    if (selected.length >= limit) break;
    if (selected.every((other) => change(other.sample, candidate.sample).count)) selected.push(candidate);
  }
  return selected
    .sort((a, b) => a.sample.time - b.sample.time)
    .map(({ sample, focus }) => ({ time: sample.time, focus }));
}

export async function findSteps(
  url: string,
  start: number,
  end: number,
  limit: number,
  signal: AbortSignal,
  progress: (fraction: number) => void
): Promise<DemoStill[]> {
  signal.throwIfAborted();
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > 120.0001) {
    throw new Error('Mark up to two minutes of your recording to find steps.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 24) {
    throw new Error('Choose between 1 and 24 steps.');
  }
  return withRecording(url, signal, async (video) => {
    if (end > video.duration + 0.05) throw new Error('Keep both markers inside this recording.');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('This browser could not inspect the recording. Add screenshots instead.');
    // Hold only small proxies (at most 21.1 MiB), then decode selected stills at full detail.
    const samples: Sample[] = [];
    const count = Math.min(96, Math.max(6, Math.ceil((end - start) * 4)));
    for (let i = 0; i < count; i++) {
      const time = start + ((end - start) * (i + 0.5)) / count;
      await seek(video, time, signal);
      ctx.drawImage(video, 0, 0, width, height);
      samples.push({ time, pixels: ctx.getImageData(0, 0, width, height).data });
      progress((0.8 * (i + 1)) / count);
    }
    signal.throwIfAborted();
    const steps = chooseDemoSteps(samples, limit);
    samples.length = 0;
    const results: DemoStill[] = [];
    for (const { time, focus } of steps) {
      results.push({ ...(await recordingStill(video, time, signal)), focus });
      progress(0.8 + (0.2 * results.length) / steps.length);
    }
    return results;
  });
}
