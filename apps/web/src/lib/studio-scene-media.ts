import type { CanvasSink, Input, WrappedCanvas } from 'mediabunny';
import { mediaUrl } from './api';
import { captureStill, withRecording, seek } from './studio-demo-input';
import { clamp, sceneAt, scenesFor, type Demo, type Footage, type Scene, type Step } from './studio-demo';

export type Picture = ImageBitmap | HTMLCanvasElement | OffscreenCanvas;
export type Frames = Map<Blob, Picture>;
export type Selection = {
  asset: File | string;
  start: number;
  end?: number;
  name: string;
  title?: string;
  gain?: number;
};

function sourceURL(asset: File | string) {
  if (typeof asset !== 'string') return URL.createObjectURL(asset);
  if (!/^\/api\/studio\/video\/(?:sources\/[a-zA-Z0-9_-]+\/media|exports\/[a-f0-9]{32}\/video)$/.test(asset))
    throw Error('Reopen the recording in Studio and add it again.');
  return mediaUrl(asset);
}
export async function withAsset<T>(
  asset: File | string,
  signal: AbortSignal,
  fn: (video: HTMLVideoElement) => Promise<T>
) {
  const url = sourceURL(asset);
  try {
    return await withRecording(url, signal, fn);
  } finally {
    if (typeof asset !== 'string') URL.revokeObjectURL(url);
  }
}

export async function movingStep(item: Selection, signal: AbortSignal): Promise<Step> {
  const { asset, start, name } = item;
  return withAsset(asset, signal, async (v) => {
    const end = item.end ?? Math.min(v.duration, start + 120);
    if (
      !Number.isFinite(start + end + v.duration) ||
      start < 0 ||
      end - start < 0.1 ||
      end > v.duration + 0.05 ||
      end - start > 120.001
    )
      throw Error('Choose a clip between 0.1 and 120 seconds within the recording.');
    await seek(v, start, signal);
    const still = await captureStill(v, item.title ?? '');
    return {
      ...still,
      id: crypto.randomUUID(),
      seconds: Math.round((end - start) * 30) / 30,
      hidden: [],
      marker: false,
      time: start,
      zoom: 1,
      motion: 'static',
      clip: { asset, name, offset: start, duration: v.duration, gain: item.gain ?? 1 },
    };
  });
}

async function openInput(asset: Footage['asset']) {
  const m = await import('mediabunny');
  const source =
    typeof asset === 'string'
      ? new m.UrlSource(sourceURL(asset), { maxCacheSize: 8 * 1024 * 1024 })
      : new m.BlobSource(asset);
  return new m.Input({ formats: m.ALL_FORMATS, source });
}

// Each moving layer owns its own clock, including repeated uses of one recording.
export function layers(step: Step) {
  return step.inset ? [step, step.inset] : [step];
}
export const clipTime = (clip: Footage, local: number) =>
  clamp(clip.offset + local, 0, Math.max(0, clip.duration - 0.001));

type Decoder = { input: Input; iter: AsyncGenerator<WrappedCanvas | null, void, unknown>; last?: Picture };
export class RenderFrames {
  private decoders = new Map<Blob, Decoder>();
  constructor(
    private demo: Demo,
    private scenes: Scene[],
    private images: Frames,
    private signal: AbortSignal
  ) {}
  close() {
    for (const decoder of this.decoders.values()) decoder.input.dispose();
    this.decoders.clear();
  }
  private async decoder(key: Blob, clip: Footage, scene: Scene) {
    const m = await import('mediabunny');
    const input = await openInput(clip.asset);
    try {
      const track = await input.getPrimaryVideoTrack();
      if (!track || !(await track.canDecode())) throw Error('Use an H.264 MP4 or WebM clip in this browser.');
      const origin = await track.getFirstTimestamp();
      const sink: CanvasSink = new m.CanvasSink(track, {
        poolSize: 3,
        width: Math.min(1920, await track.getDisplayWidth()),
      });
      const count = Math.round((scene.end - scene.start) * 30);
      const pts = Array.from({ length: count }, (_, i) => origin + clipTime(clip, i / 30));
      const decoder = { input, iter: sink.canvasesAtTimestamps(pts) };
      this.decoders.set(key, decoder);
      return decoder;
    } catch (e) {
      input.dispose();
      throw e;
    }
  }
  async frame(t: number) {
    const current = sceneAt(this.scenes, t);
    const frames = new Map(this.images);
    const active = new Set<Blob>();
    if (current.kind === 'step') {
      for (const { image, clip } of layers(this.demo.steps[current.index])) {
        if (!clip) continue;
        active.add(image);
        const decoder: Decoder = this.decoders.get(image) ?? (await this.decoder(image, clip, current));
        this.signal.throwIfAborted();
        const result = await decoder.iter.next();
        if (result.value) decoder.last = result.value.canvas;
        if (!decoder.last) throw Error('The selected video frame is unavailable. Check its in point.');
        frames.set(image, decoder.last);
      }
    }
    for (const [key, decoder] of this.decoders) {
      if (active.has(key)) continue;
      if (t - current.start < 1.25 && decoder.last) frames.set(key, decoder.last);
      else {
        decoder.input.dispose();
        this.decoders.delete(key);
      }
    }
    return frames;
  }
}

// Decode only the intervals used by the composition. Align to the video PTS and
// resample onto one 48 kHz output clock. Identical stems are never mixed implicitly.
export async function sceneSound(demo: Demo, signal: AbortSignal) {
  if (!demo.steps.some((s) => layers(s).some((l) => l.clip?.gain))) return null;
  const m = await import('mediabunny');
  const scenes = scenesFor(demo),
    rate = 48000,
    length = Math.round(scenes.at(-1)!.end * rate);
  let mix: AudioBuffer | null = null;
  for (const scene of scenes) {
    if (scene.kind !== 'step') continue;
    for (const { clip } of layers(demo.steps[scene.index])) {
      if (!clip?.gain) continue;
      signal.throwIfAborted();
      const input = await openInput(clip.asset);
      const stop = () => input.dispose();
      signal.addEventListener('abort', stop, { once: true });
      try {
        const track = await input.getPrimaryAudioTrack();
        if (!track) continue;
        if (!(await track.canDecode()))
          throw Error('This browser cannot read the clip audio. Mute the clip or convert it to AAC.');
        const video = await input.getPrimaryVideoTrack();
        const begin = ((await video?.getFirstTimestamp()) ?? 0) + clip.offset;
        const count = Math.round((scene.end - scene.start) * rate),
          base = Math.round(scene.start * rate);
        for await (const { buffer, timestamp } of new m.AudioBufferSink(track).buffers(
          begin,
          begin + count / rate
        )) {
          signal.throwIfAborted();
          mix ??= new AudioBuffer({ length, numberOfChannels: 2, sampleRate: rate });
          const offset = Math.round((timestamp - begin) * rate);
          const until = Math.min(count, offset + Math.round(buffer.duration * rate));
          for (let ch = 0; ch < 2; ch++) {
            const dest = mix.getChannelData(ch),
              src = buffer.getChannelData(Math.min(ch, buffer.numberOfChannels - 1));
            for (let i = Math.max(0, offset); i < until; i++) {
              const pos = ((i - offset) * buffer.sampleRate) / rate,
                k = Math.min(src.length - 1, Math.floor(pos));
              const value = src[k] + ((src[k + 1] ?? src[k]) - src[k]) * (pos - k);
              dest[base + i] += value * clip.gain * Math.min(1, i / 144, (count - 1 - i) / 144);
            }
          }
        }
      } finally {
        signal.removeEventListener('abort', stop);
        input.dispose();
      }
    }
  }
  return mix;
}

// Retain only the current and outgoing decoders. Preview uses native playback,
// export uses bounded sample iterators above to avoid seeking for each frame.
export class PreviewFrames {
  private items = new Map<Blob, { video: HTMLVideoElement; url: string; canvas: HTMLCanvasElement }>();
  constructor(
    private repaint: () => void,
    private fail: (s: string) => void
  ) {}
  private remove(key: Blob) {
    const item = this.items.get(key);
    if (!item) return;
    this.items.delete(key);
    const v = item.video;
    v.onseeked = v.onloadeddata = v.onerror = null;
    v.pause();
    v.removeAttribute('src');
    v.load();
    if (item.url.startsWith('blob:')) URL.revokeObjectURL(item.url);
  }
  close() {
    for (const k of this.items.keys()) this.remove(k);
  }
  at(demo: Demo, scenes: Scene[], images: Frames, t: number, play: boolean) {
    const current = sceneAt(scenes, t),
      result = new Map(images),
      used = new Set<Blob>();
    const before = scenes[scenes.indexOf(current) - 1];
    for (const s of [current, before]) {
      if (!s || s.kind !== 'step' || (s !== current && t - s.end > 1.25)) continue;
      for (const { clip, image } of layers(demo.steps[s.index])) {
        if (!clip || used.has(image)) continue;
        used.add(image);
        let item = this.items.get(image);
        if (!item) {
          const video = document.createElement('video'),
            canvas = document.createElement('canvas');
          const url = sourceURL(clip.asset);
          video.crossOrigin = 'anonymous';
          video.playsInline = true;
          video.preload = 'auto';
          video.onloadeddata = video.onseeked = this.repaint;
          video.onerror = () =>
            this.fail('A recording is missing or unreadable. Replace this scene before export.');
          video.src = url;
          item = { video, url, canvas };
          this.items.set(image, item);
        }
        const { video, canvas } = item,
          local = Math.min(s.end - s.start - 1 / 30, Math.max(0, t - s.start));
        const when = clipTime(clip, local),
          playing = play && s === current && when < clip.duration - 0.005;
        video.volume = clip.gain;
        video.muted = !clip.gain || !playing;
        if (!playing) video.pause();
        if (video.readyState >= 2 && !video.seeking) {
          if (Math.abs(video.currentTime - when) > (playing ? 0.14 : 0.012)) video.currentTime = when;
          else {
            if (playing && video.paused) void video.play().catch(() => {});
            const scale = Math.min(1, 1600 / video.videoWidth);
            if (canvas.width !== Math.round(video.videoWidth * scale)) {
              canvas.width = Math.round(video.videoWidth * scale);
              canvas.height = Math.round(video.videoHeight * scale);
            }
            canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height);
            canvas.dataset.ready = 'yes';
            canvas.dataset.sourceTime = String(video.currentTime);
          }
        }
        if (canvas.dataset.ready) result.set(image, canvas);
      }
    }
    for (const k of this.items.keys()) if (!used.has(k)) this.remove(k);
    return result;
  }
}
