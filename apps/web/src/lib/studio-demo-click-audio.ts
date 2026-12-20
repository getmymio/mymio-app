import { clamp, scenesFor, type Demo } from './studio-demo';
import { mouseEvents, mouseFor } from './studio-demo-mouse';

export const CLICK_RATE = 48_000;
type Material = 'mouse' | 'tap';
type Hit = { at: number; sound: Material; release: boolean; volume: number };
export type ClickClip = { start: number; samples: Float32Array };

// Keep the audio on the very same clock as the cursor, including the title card,
// a held button and a second press. Never sonify intro/outro reuse of the last shot.
function* hits(demo: Demo): Generator<Hit> {
  if (demo.still) return;
  for (const scene of scenesFor(demo)) {
    if (scene.kind !== 'step') continue;
    const mouse = mouseFor(demo.steps[scene.index]);
    if (!mouse || (mouse.sound !== 'mouse' && mouse.sound !== 'tap')) continue;
    const volume = clamp(mouse.volume ?? 0.35);
    if (!volume) continue;
    for (const { down, up } of mouseEvents(mouse, scene.end - scene.start)) {
      for (const release of [false, true]) {
        const at = scene.start + (release ? up : down);
        if (at >= scene.start && at < scene.end) yield { at, sound: mouse.sound, release, volume };
      }
    }
  }
}

export function hasClickAudio(demo: Demo) {
  return !hits(demo).next().done;
}

// A short contact transient excites the case. A soft tap has a lower, more
// damped sound. The switch spring returns at a higher pitch and lower level.
const cache = new Map<string, Float32Array>();
function contact(sound: Material, release: boolean) {
  const key = sound + (release ? '-up' : '-down');
  const saved = cache.get(key);
  if (saved) return saved;
  const tap = sound === 'tap';
  const samples = new Float32Array(Math.round(CLICK_RATE * 0.05));
  let seed = release ? 191 : 73;
  let low = 0,
    high = 0,
    peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const t = i / CLICK_RATE;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const noise = seed / 2147483648 - 1;
    high += (noise - high) * (tap ? 0.14 : 0.62);
    low += (high - low) * (tap ? 0.04 : 0.19);
    const phase = 2 * Math.PI * (tap ? 470 : 1290) * (release ? 1.31 : 1) * t;
    const body = (Math.sin(phase) + 0.55 * Math.sin(phase * 2.17)) * Math.exp(-t * (tap ? 215 : 370));
    const transient = (high - low) * Math.exp(-t * (tap ? 250 : 590));
    const attack = 1 - Math.exp(-t * (tap ? 2100 : 7800));
    const value = attack * (body * 0.19 + transient);
    samples[i] = value;
    peak = Math.max(peak, Math.abs(value));
  }
  const gain = ((tap ? 0.21 : 0.3) * (release ? (tap ? 0.34 : 0.63) : 1)) / peak;
  for (let i = 0; i < samples.length; i++) samples[i] *= gain;
  cache.set(key, samples);
  return samples;
}

/** Keep at most 50 ms of mono PCM per contact, even on a two-minute timeline. */
export function clickClips(demo: Demo, from = 0, until = Infinity): ClickClip[] {
  const clips: ClickClip[] = [];
  const end = Math.round(Math.min(until, scenesFor(demo).at(-1)?.end ?? 0) * CLICK_RATE);
  for (const hit of hits(demo)) {
    const start = Math.round(hit.at * CLICK_RATE);
    if (start < Math.round(from * CLICK_RATE) || start >= end) continue;
    const samples = contact(hit.sound, hit.release).slice(0, end - start);
    for (let i = 0; i < samples.length; i++) {
      samples[i] *= hit.volume * Math.min(1, (samples.length - i - 1) / 96);
    }
    clips.push({ start, samples });
  }
  return clips;
}

export function clickChunk(clips: ClickClip[], start: number, end: number) {
  let pcm: Float32Array | undefined;
  for (const clip of clips) {
    const first = Math.max(clip.start, start);
    const last = Math.min(clip.start + clip.samples.length, end);
    if (last <= first) continue;
    pcm ??= new Float32Array(end - start);
    for (let i = first; i < last; i++) pcm[i - start] += clip.samples[i - clip.start];
  }
  return pcm;
}

/** Schedule once on Play. Closing the context also cancels every future hit on seek or pause. */
export function previewClickAudio(demo: Demo, from: number, until?: number): () => void {
  const clips = clickClips(demo, from, until);
  if (!clips.length || typeof AudioContext === 'undefined') return () => {};
  let audio: AudioContext | undefined;
  const close = () => {
    if (audio && audio.state !== 'closed') void audio.close().catch(() => {});
    audio = undefined;
  };
  try {
    audio = new AudioContext({ latencyHint: 'interactive' });
    const origin = audio.currentTime - from;
    for (const clip of clips) {
      const buffer = audio.createBuffer(1, clip.samples.length, CLICK_RATE);
      buffer.getChannelData(0).set(clip.samples);
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(audio.destination);
      source.start(Math.max(0, origin + clip.start / CLICK_RATE));
    }
    if (audio.state === 'suspended') void audio.resume().catch(close);
  } catch {
    // A missing output device should not prevent silent playback or offline export.
    close();
  }
  return close;
}
