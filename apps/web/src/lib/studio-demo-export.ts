import type { Demo } from './studio-demo';
import { clickChunk, clickClips, CLICK_RATE, type ClickClip } from './studio-demo-click-audio';

type DemoRenderOptions = {
  width: number;
  height: number;
  duration: number;
  audio: File | null;
  volume: number;
  signal: AbortSignal;
  progress: (fraction: number) => void;
  draw: (ctx: CanvasRenderingContext2D, time: number) => void | Promise<void>;
  dialogue?: AudioBuffer | null;
  duck?: boolean;
  demo?: Demo;
};

type Encoder = typeof import('mediabunny');
const FPS = 30;
const SAMPLE_RATE = CLICK_RATE;
const AUDIO_FRAMES = 15;
const MAX_AUDIO_SECONDS = 300;
const MAX_AUDIO_BYTES = 64 * 1024 ** 2;

class DemoExportError extends Error {}

// Web Audio decodes the entire file. Inspect the compressed input before allocating PCM.
async function decodeSound(m: Encoder, file: File, signal: AbortSignal) {
  if (!file.size || file.size > MAX_AUDIO_BYTES) {
    throw new DemoExportError('Choose a non-empty audio track up to 64 MB.');
  }
  const input = new m.Input({ formats: m.ALL_FORMATS, source: new m.BlobSource(file) });
  const stop = () => input.dispose();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new DemoExportError('This file has no audio. Choose a music or narration track.');
    const seconds = (await track.computeDuration()) - (await track.getFirstTimestamp());
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_AUDIO_SECONDS + 0.1) {
      throw new DemoExportError('Choose a playable audio track up to five minutes long.');
    }
    if ((await track.getNumberOfChannels()) > 2) {
      throw new DemoExportError('Use a mono or stereo audio track for this presentation.');
    }
    signal.throwIfAborted();
    const bytes = await file.arrayBuffer();
    signal.throwIfAborted();
    const sound = await new OfflineAudioContext(2, 1, SAMPLE_RATE).decodeAudioData(bytes);
    if (!sound.length || sound.numberOfChannels > 2 || sound.duration > MAX_AUDIO_SECONDS + 0.1) {
      throw new DemoExportError('Use a mono or stereo track up to five minutes long.');
    }
    return sound;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DemoExportError) throw error;
    throw new DemoExportError('This browser could not read the soundtrack. Try a WAV or MP3 file.');
  } finally {
    signal.removeEventListener('abort', stop);
    input.dispose();
  }
}

// Feed half a second at a time. Each 30 fps video frame spans exactly 1,600 audio samples.
function audioChunk(
  sound: AudioBuffer | null,
  frame: number,
  frames: number,
  volume: number,
  dialogue?: AudioBuffer | null,
  duck = false,
  clicks: ClickClip[] = []
) {
  const start = frame * (SAMPLE_RATE / FPS);
  const end = Math.min(frames, frame + AUDIO_FRAMES) * (SAMPLE_RATE / FPS);
  const total = frames * (SAMPLE_RATE / FPS);
  const fade = sound && sound.length > total ? Math.min(total, SAMPLE_RATE * 0.35) : 0;
  const chunk = new AudioBuffer({
    numberOfChannels: dialogue?.numberOfChannels ?? sound?.numberOfChannels ?? 1,
    length: end - start,
    sampleRate: SAMPLE_RATE,
  });
  const speech = dialogue?.getChannelData(0);
  // A click is a foreground sound. It must never duck the music or depend on its volume slider.
  const mouse = clickChunk(clicks, start, end);
  const envelope = new Float32Array(end - start);
  if (duck && speech && sound) {
    let level = 0;
    for (let i = Math.max(0, start - 24000); i < end; i++) {
      const x = Math.abs(speech[i]);
      level += (x - level) * (x > level ? 0.008 : 0.00012);
      if (i >= start) envelope[i - start] = Math.min(0.72, level * 18);
    }
  }
  for (let c = 0; c < chunk.numberOfChannels; c++) {
    const source = sound?.getChannelData(Math.min(c, sound.numberOfChannels - 1));
    const voice = dialogue?.getChannelData(c);
    const dest = chunk.getChannelData(c);
    for (let i = start; i < end; i++) {
      const gain = i < total - fade ? volume : (volume * (total - 1 - i)) / fade;
      const sample =
        (source?.[i] ?? 0) * gain * (1 - envelope[i - start]) + (voice?.[i] ?? 0) + (mouse?.[i - start] ?? 0);
      dest[i - start] =
        Math.abs(sample) < 0.86
          ? sample
          : Math.sign(sample) * (0.86 + 0.12 * Math.tanh((Math.abs(sample) - 0.86) / 0.12));
    }
    // The rest of a short track remains zero-filled.
  }
  return chunk;
}

async function selectEncoding(
  m: Encoder,
  width: number,
  height: number,
  channels: number,
  signal: AbortSignal
) {
  const videoQuality = new m.Quality({
    bitrate: Math.min(12_000_000, Math.max(3_000_000, width * height * 5)),
  });
  const audioQuality = new m.Quality({ bitrate: channels === 1 ? 96_000 : 160_000 });
  for (const codec of ['avc', 'vp9', 'vp8'] as const) {
    signal.throwIfAborted();
    const soundCodec = codec === 'avc' ? 'aac' : 'opus';
    const video = { codec, quality: videoQuality };
    const audio = { codec: soundCodec, quality: audioQuality } as const;
    const supported = await m
      .canEncodeVideo(codec, {
        width,
        height,
        frameRate: FPS,
        quality: videoQuality,
      })
      .catch(() => false);
    if (!supported) continue;
    if (
      channels &&
      !(await m
        .canEncodeAudio(soundCodec, {
          sampleRate: SAMPLE_RATE,
          numberOfChannels: channels,
          quality: audioQuality,
        })
        .catch(() => false))
    )
      continue;
    return { video, audio, format: codec === 'avc' ? new m.Mp4OutputFormat() : new m.WebMOutputFormat() };
  }
  throw new DemoExportError(
    channels
      ? 'This browser cannot export video with the selected sound. Try an up-to-date Chrome or Edge browser.'
      : 'This browser cannot export the presentation. Try an up-to-date Chrome or Edge browser.'
  );
}

/** Render against a fixed clock so a slow computer cannot drop slides or desynchronize the soundtrack. */
export async function renderDemo(options: DemoRenderOptions): Promise<File> {
  const { width, height, duration, audio, volume, draw, progress, signal } = options;
  signal.throwIfAborted();
  if (!Number.isFinite(duration) || duration <= 0 || duration > 120) {
    throw new DemoExportError('Choose a presentation length of up to two minutes.');
  }
  if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 4096 && n % 2 === 0)) {
    throw new DemoExportError('Choose a standard video size and try again.');
  }
  if (audio && (!Number.isFinite(volume) || volume < 0 || volume > 1)) {
    throw new DemoExportError('Set the soundtrack volume between 0% and 100%.');
  }
  progress(0);
  const m = await import('mediabunny').catch(() => {
    throw new DemoExportError('The video exporter could not load. Reload Studio and try again.');
  });
  signal.throwIfAborted();
  const sound = audio ? await decodeSound(m, audio, signal) : null;
  const clicks = options.demo ? clickClips(options.demo, 0, duration) : [];
  const channels = options.dialogue?.numberOfChannels ?? sound?.numberOfChannels ?? (clicks.length ? 1 : 0);
  const encoding = await selectEncoding(m, width, height, channels, signal);
  signal.throwIfAborted();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new DemoExportError('Could not open the drawing surface. Close unused tabs and try again.');
  const output = new m.Output({ format: encoding.format, target: new m.BufferTarget() });
  const cancel = () => {
    void output.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const video = new m.CanvasSource(canvas, encoding.video);
    const soundtrack = channels ? new m.AudioBufferSource(encoding.audio) : null;
    output.addVideoTrack(video, { frameRate: FPS });
    if (soundtrack) output.addAudioTrack(soundtrack);
    await output.start();
    const frames = Math.max(1, Math.round(duration * FPS));
    for (let frame = 0; frame < frames; frame++) {
      signal.throwIfAborted();
      if (soundtrack && frame % AUDIO_FRAMES === 0) {
        await soundtrack.add(
          audioChunk(sound, frame, frames, volume, options.dialogue, options.duck, clicks)
        );
      }
      ctx.save();
      await draw(ctx, frame / FPS);
      ctx.restore();
      await video.add(frame / FPS, 1 / FPS);
      if (frame % 6 === 0 || frame === frames - 1) {
        progress((0.97 * (frame + 1)) / frames);
        // Let the UI paint and process cancellation even with a very fast encoder.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    signal.throwIfAborted();
    await output.finalize();
    signal.throwIfAborted();
    const buffer = output.target.buffer;
    if (!buffer?.byteLength) throw new DemoExportError('No frames were saved. Try exporting again.');
    const file = new File([buffer], 'product-demo' + output.format.fileExtension, {
      type: output.format.mimeType,
    });
    progress(1);
    return file;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DemoExportError) throw error;
    throw new DemoExportError(
      'The browser could not finish this video. Try a smaller size or close other video apps.'
    );
  } finally {
    signal.removeEventListener('abort', cancel);
    if (output.state !== 'finalized') await output.cancel().catch(() => {});
    canvas.width = canvas.height = 0;
  }
}
