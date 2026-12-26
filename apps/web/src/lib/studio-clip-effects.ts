import type { Channel, Panel, Spec } from './studio-clip-farm';

export const looks = {
  natural: 'Natural',
  vivid: 'Vivid',
  cinema: 'Cinema',
  amber: 'Amber',
  mono: 'Mono',
  noir: 'Noir',
  sepia: 'Sepia',
  faded: 'Faded',
  soft: 'Soft',
};
export const motions = {
  none: 'Still',
  push: 'Push in',
  pull: 'Pull out',
  left: 'Pan left',
  right: 'Pan right',
  punch: 'Punch in',
  snap: 'Snap zoom',
  shake: 'Shake',
};
export const transitions = {
  cut: 'Cut',
  black: 'Dip to black',
  white: 'Dip to white',
  wipe_left: 'Wipe left',
  wipe_right: 'Wipe right',
  shutter: 'Shutter',
  iris: 'Iris',
};
export type ClipEffects = {
  look?: keyof typeof looks;
  strength?: number;
  brightness?: number;
  contrast?: number;
  saturation?: number;
  vignette?: number;
  motion?: keyof typeof motions;
  target?: Exclude<Channel, 'chat'> | 'all';
  amount?: number;
  cue?: number;
  span?: number;
  transition?: keyof typeof transitions;
  transition_seconds?: number;
};

// Same order as the export filters. Leave ordinary footage on the direct canvas draw path.
const presets: Record<keyof typeof looks, number[]> = {
  natural: [1, 1, 1, 0],
  vivid: [1.04, 1.1, 1.38, 0],
  cinema: [0.96, 1.19, 0.73, 0.08],
  amber: [1.06, 1.05, 1.17, 0.38],
  mono: [1, 1, 0, 0],
  noir: [0.94, 1.42, 0, 0],
  sepia: [0.96, 1.12, 1, 1],
  faded: [1.07, 0.79, 0.71, 0.13],
  soft: [1.1, 0.92, 0.95, 0],
};
export function pictureFilter(fx?: ClipEffects) {
  if (!fx) return 'none';
  const [b, c, s, w] = presets[fx.look ?? 'natural'];
  const k = fx.strength ?? 1;
  const warm = w * k,
    sat = (1 + (s - 1) * k) * (fx.saturation ?? 1);
  const gain = (1 + (b - 1) * k) * (1 + (fx.brightness ?? 0)),
    contrast = (1 + (c - 1) * k) * (fx.contrast ?? 1);
  return (
    [
      warm && 'sepia(' + warm + ')',
      sat !== 1 && 'saturate(' + sat + ')',
      gain !== 1 && 'brightness(' + gain + ')',
      contrast !== 1 && 'contrast(' + contrast + ')',
    ]
      .filter(Boolean)
      .join(' ') || 'none'
  );
}

export function drawVignette(ctx: CanvasRenderingContext2D, p: Panel, amount: number) {
  const w = p.w * ctx.canvas.width,
    h = p.h * ctx.canvas.height;
  ctx.save();
  ctx.translate(p.x * ctx.canvas.width + w / 2, p.y * ctx.canvas.height + h / 2);
  ctx.scale(w / 2, h / 2);
  const edge = ctx.createRadialGradient(0, 0, 0, 0, 0, Math.SQRT2);
  for (let i = 0; i <= 8; i++) {
    const opacity = 1 - Math.cos((0.91 * amount * i) / 8) ** 4;
    edge.addColorStop(i / 8, 'rgba(0,0,0,' + opacity + ')');
  }
  ctx.fillStyle = edge;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

export function beatMotion(fx?: ClipEffects) {
  return fx?.motion === 'shake' || fx?.motion === 'punch' || fx?.motion === 'snap';
}
export function cueTime(spec: Spec) {
  return Math.max(spec.start, Math.min(spec.end, spec.effects?.cue ?? (spec.start + spec.end) / 2));
}
export function effectsForOtherClip(fx: ClipEffects, clip: Spec, peak: number) {
  // Never carry a recording timestamp from the current selection to another clip.
  const next = { ...fx };
  if (beatMotion(next)) next.cue = Math.max(clip.start, Math.min(peak, clip.end));
  else delete next.cue;
  if (!clip.panels.some((p) => p.source === next.target)) next.target = 'all';
  return next;
}
export function motionPanel(p: Panel, spec: Spec, time: number): Panel {
  const fx = spec.effects;
  if (
    !fx?.motion ||
    fx.motion === 'none' ||
    fx.amount === 0 ||
    p.source === 'chat' ||
    (fx.target && fx.target !== 'all' && fx.target !== p.source)
  )
    return p;
  const t = Math.max(0, Math.min(1, (time - spec.start) / (spec.end - spec.start)));
  const ease = t * t * (3 - 2 * t),
    zoom = p.zoom ?? 1,
    x = p.focus_x ?? 0.5,
    y = p.focus_y ?? 0.5,
    amount = fx.amount ?? 0.5;
  if (fx.motion === 'left' || fx.motion === 'right') {
    const pos = fx.motion === 'right' ? ease : 1 - ease;
    return { ...p, zoom: zoom * (1 + 0.2 * amount), focus_x: x * (1 - amount) + pos * amount };
  }
  if (fx.motion === 'push' || fx.motion === 'pull') {
    const distance = fx.motion === 'push' ? ease : 1 - ease;
    return { ...p, zoom: zoom * (1 + 0.4 * amount * distance) };
  }
  const delta = time - cueTime(spec),
    phase = (delta * 2) / (fx.span ?? 1);
  if (Math.abs(phase) >= 1) return p;
  const weight = Math.cos((phase * Math.PI) / 2) ** 2;
  if (fx.motion === 'shake') {
    const k = amount * weight;
    return {
      ...p,
      zoom: zoom * (1 + 0.09 * k),
      focus_x: x * (1 - k) + (0.5 + 0.35 * Math.sin(delta * 51)) * k,
      focus_y: y * (1 - k) + (0.5 + 0.26 * Math.sin(delta * 38)) * k,
    };
  }
  return {
    ...p,
    zoom:
      zoom * (1 + 0.5 * amount * (fx.motion === 'snap' ? Math.min(1, (1 - Math.abs(phase)) * 5) : weight)),
  };
}

export function styleSummary(spec: Spec) {
  const fx = spec.effects;
  const labels = [];
  if (fx && pictureFilter(fx) !== 'none')
    labels.push(fx.look && fx.look !== 'natural' ? looks[fx.look] : 'Custom color');
  if (fx?.vignette) labels.push('Vignette');
  if (fx?.motion && fx.motion !== 'none' && fx.amount !== 0) labels.push(motions[fx.motion]);
  if (fx?.transition && fx.transition !== 'cut' && spec.scenes.length > 1)
    labels.push(transitions[fx.transition]);
  if (spec.audio?.volume === 0) labels.push('Muted');
  else if (spec.audio?.fade_in || spec.audio?.fade_out || (spec.audio?.volume ?? 1) !== 1)
    labels.push('Audio adjusted');
  return labels;
}
