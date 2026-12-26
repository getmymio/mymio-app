import type { VideoRange, VideoCue } from './studio-video';
import type { SubtitleTrack } from './studio-clip-subtitles';
import { parseVideoTime } from './studio-video';

export const labels = {
  joke: 'Jokes',
  fun: 'Funny moments',
  happiness: 'Happiness',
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
export const chatStyles = {
  twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick', x: 'X', tiktok: 'TikTok', instagram: 'Instagram',
};
export type ChatStyle = keyof typeof chatStyles;
export type ChatReplay = {
  version: string;
  style: ChatStyle;
  position: 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';
  count: number;
  hold: number;
  offset: number;
  anonymous: boolean;
};
export type TwitchSignal = 'activity' | 'hype' | 'laughter' | 'surprise' | 'clip' | 'custom';
export type ChatScan = {
  version: string;
  mode: 'only' | 'combined';
  offset: number;
  delay: number;
  min_viewers: number;
  signals: TwitchSignal[];
  phrases: string[];
};
export type Config = {
  custom_panels?: Panel[] | null;
  chat_scan?: ChatScan | null;
  chat?: ChatReplay | null;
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
export type Panel = Box & {
  source: Channel;
  fit: 'cover' | 'contain' | 'stretch';
  follow?: boolean;
  zoom?: number;
  focus_x?: number;
  focus_y?: number;
};
export type Keyframe = Box & { time: number };
export type Camera = 'camera' | 'camera2';
export type Tracking = {channel: Camera | 'object'; scene_index?: number; smoothing?: number};
export type Scene = VideoRange & {
  regions: Partial<Record<Channel, Box>>;
  track?: Keyframe[];
  camera_tracks?: Partial<Record<Camera, Keyframe[]>>;
};
export const sizes = { vertical: [720, 1280], landscape: [1280, 720], square: [720, 720] } as const;
export type Ratio = keyof typeof sizes;
export type ScreenSide = 'intro' | 'outro';
export type ClipScreen = {
  enabled: boolean;
  duration: number;
  transition: 'cut' | 'fade' | 'crossfade' | 'wipeleft' | 'wiperight' | 'wipeup' | 'wipedown'
    | 'slideleft' | 'slideright' | 'slideup' | 'slidedown' | 'iris' | 'diagonal' | 'blinds';
  transition_seconds?: number;
  title: string;
  subtitle: string;
  background: string;
  color: string;
  position: 'top' | 'center' | 'bottom';
  image?: string;
  fit: 'cover' | 'contain';
  shade: number;
};
export type Spec = VideoRange & {
  effects?: import('./studio-clip-effects').ClipEffects;
  audio?: import('../components/studio-clip-audio').ClipAudio;
  scenes: Scene[];
  panels: Panel[];
  format: Ratio;
  audio_track: number;
  chat?: ChatReplay | null;
  subtitles?: SubtitleTrack;
  intro?: ClipScreen;
  outro?: ClipScreen;
};

export function screenTimes(spec: Spec) {
  const intro = spec.intro?.enabled ? spec.intro.duration : 0;
  const outro = spec.outro?.enabled ? spec.outro.duration : 0;
  const body = Math.round((spec.end - spec.start) * 1000) / 1000;
  const total = Math.round((intro + body + outro) * 1000) / 1000;
  return { intro, body, outro, total };
}

// Edited timeline text can outlive its original word timestamps.
export function scanCaption({start,end,text,words}:VideoCue):VideoCue {
  const tight = (s:string) => s.replace(/\s/g, '');
  if (words?.length && words.length <= 500 && words.every((w,i) =>
    w.text.trim() && w.start >= start - .001 && w.end <= end + .001 && w.start <= w.end &&
    (!i || w.start >= words[i-1].start)
  ) && tight(words.map(w=>w.text).join('')) === tight(text))
    return {start,end,text,words:words.map(w=>({start:w.start,end:w.end,text:w.text}))};
  return {start,end,text};
}
export type Verdict = 'accepted' | 'rejected' | 'pending';
export type Candidate = VideoRange & {
  id: string;
  title: string;
  suggested_title?: string;
  score: number;
  reason: string;
  category: keyof typeof labels | 'chat' | 'twitch';
  chat_peak?: {
    time: number;
    chat_time: number;
    messages: number;
    viewers: number;
    score: number;
    signal: string;
    reason: string;
  };
  peak: number;
  ai: boolean;
  signals: string[];
  voice_emotions?: {label: string; start: number; end: number; strength: number}[];
  scenes: Scene[];
  warnings: string[];
  spec: Spec | null;
  status: Verdict;
  revision: number;
  files: { job: string; srt: boolean } | null;
};
export type Batch = {
  chat_peak_count?: number;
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
/** Shared normalized drag math for the scan diagram, source crops and output layers. */
export function dragBox(p: Box, dx: number, dy: number, corner?: string, lockRatio = false): Box {
  if (!corner) return { x: clamp(p.x + dx, 0, 1 - p.w), y: clamp(p.y + dy, 0, 1 - p.h), w: p.w, h: p.h };
  const west = corner.includes('w'), north = corner.includes('n');
  const right = p.x + p.w, bottom = p.y + p.h;
  const maxW = west ? right : 1 - p.x, maxH = north ? bottom : 1 - p.y;
  let w = clamp(p.w + dx * (west ? -1 : 1), .01, maxW);
  let h = clamp(p.h + dy * (north ? -1 : 1), .01, maxH);
  if (lockRatio) {
    const ratio = clamp(Math.abs(w / p.w - 1) > Math.abs(h / p.h - 1) ? w / p.w : h / p.h,
      Math.max(.01 / p.w, .01 / p.h), Math.min(maxW / p.w, maxH / p.h));
    w = p.w * ratio;
    h = p.h * ratio;
  }
  return { x: west ? Math.max(0, right - w) : p.x, y: north ? Math.max(0, bottom - h) : p.y, w, h };
}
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
  host: 'Camera only',
  caster: 'Action + cam',
  interview: 'Cams + chat',
};
export type Layout = keyof typeof layouts;
export function panel(source: Channel, x = 0, y = 0, w = 1, h = 1, fit: Panel['fit'] = 'cover'): Panel {
  return { source, x, y, w, h, fit };
}
// Presets define the output rectangles. A source may change its layer order on rotation.
export function reframe(key:Layout, format:Ratio, previous:Panel[]) {
  return layout(key,format).map(p=>{
    const old=previous.find(layer=>layer.source===p.source);
    return old ? {...old,...p} : p;
  });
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
    case 'host':
      return [panel('camera')];
    case 'caster':
      return wide
        ? [panel('object',0,0,.7,1),panel('camera',.7,0,.3,1)]
        : [panel('object',0,0,1,.68),panel('camera',0,.68,1,.32)];
    case 'interview':
      return wide
        ? [panel('camera',0,0,.36,1),panel('camera2',.36,0,.36,1),panel('chat',.72,0,.28,1,'contain')]
        : [panel('camera',0,0,1,.35),panel('camera2',0,.35,1,.35),panel('chat',0,.7,1,.3,'contain')];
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
    panels: settings.custom_panels?.length ? settings.custom_panels.map(p=>({...p})) : layout(chosen, format),
    audio_track: settings.audio_track,
    ...(settings.chat && {chat:settings.chat}),
  };
}
export function pathFor(s:Scene, channel:Channel) {
  if(channel==='object') return s.track;
  if(channel==='camera' || channel==='camera2') return s.camera_tracks?.[channel];
}
export function withPath(scene:Scene, channel:Channel, points:Keyframe[]):Scene {
  if(channel==='object') return {...scene,track:points};
  if(channel!=='camera' && channel!=='camera2') return scene;
  const paths={...scene.camera_tracks};
  if(points.length) paths[channel]=points;
  else delete paths[channel];
  return {...scene,camera_tracks:Object.keys(paths).length ? paths : undefined};
}
export function fixedBox(scene:Scene,channel:Channel,box?:Box):Scene {
  const regions={...scene.regions};
  if(box) regions[channel]={x:box.x,y:box.y,w:box.w,h:box.h};
  else delete regions[channel];
  return withPath({...scene,regions},channel,[]);
}
export function setPoint(scene:Scene,channel:Channel,at:number,box?:Box):Scene {
  const time=clamp(Math.round(at*1000)/1000,scene.start,scene.end);
  const points=(pathFor(scene,channel)??[]).filter(k=>Math.abs(k.time-time)>.001);
  if(box) points.push({time,x:box.x,y:box.y,w:box.w,h:box.h});
  return withPath(scene,channel,points.sort((a,b)=>a.time-b.time));
}
export function region(s: Scene, channel: Channel, t: number, follow = true): Box | undefined {
  const points = follow ? pathFor(s,channel) : undefined;
  if (!points?.length)
    return s.regions[channel] ?? (channel === 'screen' ? full : undefined);
  let index=0, high=points.length;
  while(index<high) {
    const mid=(index+high)>>>1;
    if(points[mid].time<t) index=mid+1;
    else high=mid;
  }
  const a = points[Math.max(0, index - 1)],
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
  let cut = { ...scene, start, end };
  for (const channel of ['object','camera','camera2'] as const) {
    const path=pathFor(scene,channel);
    if(!path?.length) continue;
    const track = path.filter((k) => k.time >= start && k.time <= end);
    if (!track.length || track[0].time > start)
      track.unshift({ ...region(scene, channel, start)!, time: start });
    if (track.at(-1)!.time < end) track.push({ ...region(scene, channel, end)!, time: end });
    cut=withPath(cut,channel,track);
  }
  return cut;
}
export function mergeScenes(a:Scene,b:Scene):Scene {
  let joined = {...a,end:b.end};
  for (const source of ['camera','camera2','object'] as const) {
    const first=pathFor(a,source)??[], second=pathFor(b,source)??[];
    if(!first.length && !second.length) continue;
    const left=region(a,source,b.start), right=region(b,source,b.start);
    if(!left && right) joined=withPath(joined,source,second);
    if(!left || !right) continue;
    const points=first.filter(p=>p.time<b.start);
    // Keep a hard cut local to the seam; a continuous path needs only one shared point.
    if((['x','y','w','h'] as const).some(k=>Math.abs(left[k]-right[k])>1e-7)){
      const before=b.start-.001;
      if(before>(points.at(-1)?.time??a.start)) points.push({...left,time:before});
    }
    points.push({...right,time:b.start},...second.filter(p=>p.time>b.start));
    joined=withPath(joined,source,points);
  }
  return joined;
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
  const zoom=p.zoom??1, fx=p.focus_x??.5, fy=p.focus_y??.5;
  let sw = box.w * v.videoWidth / zoom,
    sh = box.h * v.videoHeight / zoom,
    sx = box.x * v.videoWidth + (box.w * v.videoWidth - sw) * fx,
    sy = box.y * v.videoHeight + (box.h * v.videoHeight - sh) * fy;
  if (p.fit === 'cover') {
    const k = Math.max(w / sw, h / sh);
    sx += (sw - w / k) * fx;
    sy += (sh - h / k) * fy;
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
