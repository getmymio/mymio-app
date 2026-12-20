import type { VideoRange, VideoCue } from './studio-video';
import { parseVideoTime } from './studio-video';

export const labels = {
  joke: 'Jokes',
  fun: 'Funny moments',
  excitement: 'Excitement',
  reaction: 'Reactions',
  laughter: 'Laughter',
  scream: 'Screams',
  anger: 'Anger',
  sadness: 'Sadness',
  wholesome: 'Wholesome',
  ragequit: 'Rage quits',
  bait: 'Bait & trolling',
  jumpscare: 'Jump scares',
  clutch: 'Clutch plays',
  fail: 'Fails',
  hot_take: 'Hot takes',
  tip: 'Tips',
  story: 'Stories',
  trigger: 'Trigger phrases',
};
export const categories = Object.keys(labels) as (keyof typeof labels)[];
export type Config = {
  format: Ratio;
  layout: Layout | 'auto';
  categories: (keyof typeof labels)[];
  triggers: string[];
  min_seconds: number;
  max_seconds: number;
  threshold: number;
  limit: number;
  audio_track: number;
  language: string;
  use_ai: boolean;
  reactions: boolean;
  detect_regions: boolean;
  transcribe: boolean;
};
export function startConfig(duration: number, track: number): Config {
  return {
    format: 'vertical',
    layout: 'auto',
    categories: [...categories],
    triggers: ['hey chat', 'listen', 'ej czat', 'słuchajcie'],
    audio_track: track,
    language: 'auto',
    min_seconds: Math.max(1, Math.min(15, Math.floor(duration / 3))),
    max_seconds: Math.max(1, Math.min(45, Math.floor(duration))),
    threshold: 65,
    limit: 12,
    use_ai: true,
    reactions: true,
    detect_regions: true,
    transcribe: true,
  };
}
export const channels = {
  screen: 'Screen',
  camera: 'Camera 1',
  camera2: 'Camera 2',
  chat: 'Chat',
  object: 'Follow object',
};
export type Channel = keyof typeof channels;
export type Box = { x: number; y: number; w: number; h: number };
export type Panel = Box & { source: Channel; fit: 'cover' | 'contain' | 'stretch' };
export type Scene = VideoRange & {
  regions: Partial<Record<Channel, Box>>;
  track?: (Box & { time: number })[];
};
export const sizes = { vertical: [720, 1280], landscape: [1280, 720], square: [720, 720] } as const;
export type Ratio = keyof typeof sizes;
export type Spec = VideoRange & { scenes: Scene[]; panels: Panel[]; format: Ratio; audio_track: number };
export type Verdict = 'accepted' | 'rejected' | 'pending';
export type Candidate = VideoRange & {
  id: string;
  title: string;
  score: number;
  reason: string;
  category: keyof typeof labels;
  peak: number;
  ai: boolean;
  signals: string[];
  scenes: Scene[];
  warnings: string[];
  spec: Spec | null;
  status: Verdict;
  revision: number;
  files: { job: string; srt: boolean } | null;
};
export type Batch = {
  id: string;
  clips: Candidate[];
  settings: Config;
  methods: string[];
  cue_count: number;
  cues?: VideoCue[];
  warnings: string[];
  language: string;
  total_windows: number;
  cached_windows?: number;
  ai_windows: number;
  created_at: string;
};
export const full = { x: 0, y: 0, w: 1, h: 1 };
export const clamp = (n: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, n));
export const layouts = {
  center: 'Center crop',
  fit: 'Whole screen',
  duo: 'Screen + cam',
  guests: 'Two cameras',
  play: 'Game + two cams',
  read: 'Action + chat',
  side: 'Chat sidebar',
  pip: 'Floating cam',
  trio: 'Cam + chat + game',
  follow: 'Follow action',
};
export type Layout = keyof typeof layouts;
export function panel(source: Channel, x = 0, y = 0, w = 1, h = 1, fit: Panel['fit'] = 'cover'): Panel {
  return { source, x, y, w, h, fit };
}
export function layout(key: Layout, format: Ratio): Panel[] {
  const wide = format === 'landscape';
  switch (key) {
    case 'center':
      return [panel('screen')];
    case 'fit':
      return [panel('screen', 0, 0, 1, 1, 'contain')];
    case 'duo':
      return wide
        ? [panel('screen', 0, 0, 0.69, 1), panel('camera', 0.69, 0, 0.31, 1)]
        : [panel('camera', 0, 0, 1, 0.32), panel('screen', 0, 0.32, 1, 0.68)];
    case 'guests':
      return wide
        ? [panel('camera', 0, 0, 0.5, 1), panel('camera2', 0.5, 0, 0.5, 1)]
        : [panel('camera', 0, 0, 1, 0.5), panel('camera2', 0, 0.5, 1, 0.5)];
    case 'play':
      return [
        panel('camera', 0, 0, 0.5, 0.35),
        panel('camera2', 0.5, 0, 0.5, 0.35),
        panel('screen', 0, 0.35, 1, 0.65),
      ];
    case 'read':
      return wide
        ? [panel('object', 0, 0, 0.5, 1), panel('chat', 0.5, 0, 0.5, 1, 'contain')]
        : [panel('object', 0, 0, 1, 0.5), panel('chat', 0, 0.5, 1, 0.5, 'contain')];
    case 'side':
      return [panel('screen', 0, 0, 0.68, 1), panel('chat', 0.68, 0, 0.32, 1, 'contain')];
    case 'pip':
      return [panel('screen'), panel('camera', 0.6, 0.04, 0.36, wide ? 0.36 : 0.21)];
    case 'trio':
      return [
        panel('screen', 0, 0, 1, 0.62),
        panel('camera', 0, 0.62, 0.52, 0.38),
        panel('chat', 0.52, 0.62, 0.48, 0.38, 'contain'),
      ];
    case 'follow':
      return [panel('object')];
  }
}
export function initialSpec(clip: Candidate, settings: Config, format: Ratio, key: Layout | 'auto'): Spec {
  const chosen =
    key === 'auto'
      ? format !== 'landscape' && clip.scenes.every((s) => s.regions.camera)
        ? 'duo'
        : 'center'
      : key;
  return {
    format,
    start: clip.start,
    end: clip.end,
    scenes: clip.scenes,
    panels: layout(chosen, format),
    audio_track: settings.audio_track,
  };
}
export function region(s: Scene, channel: Channel, t: number): Box | undefined {
  const points = s.track;
  if (channel !== 'object' || !points?.length)
    return s.regions[channel] ?? (channel === 'screen' ? full : undefined);
  const index = points.findIndex((k) => k.time >= t);
  const a = points[index < 0 ? points.length - 1 : Math.max(0, index - 1)],
    b = points[index] ?? a;
  const f = a === b ? 0 : clamp((t - a.time) / (b.time - a.time));
  return {
    x: a.x + (b.x - a.x) * f,
    y: a.y + (b.y - a.y) * f,
    w: a.w + (b.w - a.w) * f,
    h: a.h + (b.h - a.h) * f,
  };
}
export function atScene(scenes: Scene[], t: number) {
  const index = scenes.findIndex((s) => t < s.end);
  return index < 0 ? scenes.length - 1 : index;
}
export function cropScene(scene: Scene, start: number, end: number): Scene {
  const track = scene.track?.filter((k) => k.time >= start && k.time <= end) ?? [];
  if (scene.track?.length) {
    if (!track.length || track[0].time > start)
      track.unshift({ ...region(scene, 'object', start)!, time: start });
    if (track.at(-1)!.time < end) track.push({ ...region(scene, 'object', end)!, time: end });
  }
  return { ...scene, start, end, track };
}
export function trim(spec: Spec, start: number, end: number) {
  const list = spec.scenes.filter((s) => s.start < end && s.end > start);
  const scenes = list.map((s, i) =>
    cropScene(s, i === 0 ? start : s.start, i === list.length - 1 ? end : s.end)
  );
  return { ...spec, start, end, scenes };
}
function plainCaption(text: string) {
  const special: Record<string, string> = { amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'" };
  return text
    .replace(/<\/?(?:b|i|u|s|c|v|ruby|rt|lang|font)(?:\.[\w-]+)*(?:\s+[^>]*)?>|<\d[\d:.]*>/gi, '')
    .replace(/&(amp|lt|gt|nbsp|quot|apos);/g, (_, name: string) => special[name])
    .replace(/\s+/g, ' ')
    .trim();
}
export function parseCaptions(text: string): VideoCue[] {
  const result: VideoCue[] = [];
  for (const block of text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)) {
    const lines = block.trim().split('\n');
    const idx = lines.findIndex((l) => l.includes('-->'));
    if (idx < 0) continue;
    const [left, right] = lines[idx].split('-->');
    const start = parseVideoTime(left.trim()),
      end = parseVideoTime(right.trim().split(/\s/)[0]);
    const line = plainCaption(lines.slice(idx + 1).join(' '));
    if (!line) continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || line.length > 500)
      throw Error('Check the subtitle times and keep each line under 500 characters.');
    result.push({ start, end, text: line });
  }
  if (!result.length) throw Error('No timed lines found. Choose an SRT or WebVTT subtitle file.');
  return result.sort((a, b) => a.start - b.start);
}
export function paintPanel(ctx: CanvasRenderingContext2D, v: HTMLVideoElement, p: Panel, box: Box) {
  let x = p.x * ctx.canvas.width,
    y = p.y * ctx.canvas.height,
    w = p.w * ctx.canvas.width,
    h = p.h * ctx.canvas.height;
  let sx = box.x * v.videoWidth,
    sy = box.y * v.videoHeight,
    sw = box.w * v.videoWidth,
    sh = box.h * v.videoHeight;
  if (p.fit === 'cover') {
    const k = Math.max(w / sw, h / sh);
    sx += (sw - w / k) / 2;
    sy += (sh - h / k) / 2;
    sw = w / k;
    sh = h / k;
  } else if (p.fit === 'contain') {
    ctx.fillStyle = '#000';
    ctx.fillRect(x, y, w, h);
    const k = Math.min(w / sw, h / sh);
    x += (w - sw * k) / 2;
    y += (h - sh * k) / 2;
    w = sw * k;
    h = sh * k;
  }
  ctx.drawImage(v, sx, sy, sw, sh, x, y, w, h);
}
