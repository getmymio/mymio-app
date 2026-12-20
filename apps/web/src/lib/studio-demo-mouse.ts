import type { Box, Point, Step } from './studio-demo';

export type MouseStyle = {
  cursor: 'light' | 'dark' | 'hand' | 'dot' | 'touch' | 'none';
  movement: 'natural' | 'careful' | 'swift' | 'straight' | 'still';
  action: 'click' | 'double' | 'hover' | 'hold' | 'drag';
  feedback: 'soft' | 'ring' | 'ticks' | 'none';
  at: number;
  size: number;
  target?: Point;
  from?: Point;
  path?: (Point & { t: number })[];
  travel?: number;
  stay?: boolean;
  aside?: boolean;
  sound?: 'off' | 'mouse' | 'tap';
  volume?: number;
};
export const defaultMouse: MouseStyle = {
  cursor: 'light',
  movement: 'natural',
  action: 'click',
  feedback: 'soft',
  size: 1,
  at: 0.54,
};

export function mouseUnavailable(step: Step) {
  return step.layout === 'title' || step.motion === 'object' || (step.layout === 'cutaway' && !!step.inset);
}

export function mouseFor(step: Step) {
  if (mouseUnavailable(step)) return;
  if (step.mouse) return step.mouse;
  if (step.pointer && step.marker && step.focus && step.emphasis !== 'off')
    return { ...defaultMouse, cursor: 'dark' as const, at: 0.38 };
}

const limit = (n: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, n));

// Keep the whole route in one stable shot. Following the cursor frame by frame
// would move the button under the viewer just as the pointer reaches it.
export function frameMouse(m: MouseStyle, target: Point, zoom: number) {
  let left = target.x, right = left, top = target.y, bottom = top;
  const include = (p: Point) => {
    left = Math.min(left, p.x);
    right = Math.max(right, p.x);
    top = Math.min(top, p.y);
    bottom = Math.max(bottom, p.y);
  };
  if (m.movement !== 'still' && m.cursor !== 'none') {
    if (m.from) include(m.from);
    m.path?.forEach(include);
  }
  // Leave room for the label around a hit target, even when it's at the edge.
  left = limit(left - 0.1);
  right = limit(right + 0.1);
  top = limit(top - 0.08);
  bottom = limit(bottom + 0.08);
  const width = Math.max(1 / zoom, right - left, bottom - top);
  const half = width / 2;
  return {
    zoom: 1 / width,
    focus: { x: limit(0.5, right - half, left + half), y: limit(0.5, bottom - half, top + half) },
  };
}

const smooth = (n: number) => limit(n) ** 2 * (3 - 2 * limit(n));
const ease = (n: number) => {
  const t = limit(n);
  return t * t * t * (10 + t * (6 * t - 15));
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export function mouseTime(m: MouseStyle, duration: number) {
  const step = Math.min(1 / 30, duration / 4);
  return limit(m.at * duration, step, duration - step);
}
function rhythm(m: MouseStyle, duration: number) {
  const at = mouseTime(m, duration);
  const base = m.movement === 'careful' ? 0.94 : m.movement === 'swift' ? 0.33 : 0.64;
  const settle =
    m.action === 'drag' ? 0.055 : m.movement === 'swift' ? 0.055 : m.movement === 'careful' ? 0.2 : 0.112;
  const hold = m.action === 'hold' ? Math.min(0.85, 0.21 * duration) : 0.09;
  const push = m.action === 'drag' ? Math.min(0.13, at * 0.14) : 0;
  const end = at - Math.min(at * 0.21, settle);
  const start = Math.max(push, end - (m.movement === 'still' ? 0 : limit(m.travel ?? base, 0.06, 8)));
  return { at, hold, start, end, push };
}
// Both the switch sound and visual press use the same local clock, including on a seek.
export function mouseEvents(m: MouseStyle, duration: number) {
  if (m.action === 'hover') return [];
  const { at, hold, start, push } = rhythm(m, duration);
  if (m.action === 'drag') return [{ down: start - push, up: at }];
  const gap = Math.min(0.193, (duration - at) * 0.61);
  if (m.action === 'double')
    return [at, at + gap].map((down) => ({
      down,
      up: Math.min(duration, down + Math.min(0.077, gap * 0.56)),
    }));
  return [{ down: at, up: Math.min(at + hold, duration) }];
}

export function gesturePreview(mouse: MouseStyle, duration: number) {
  const { start, at } = rhythm(mouse, duration);
  const finish = mouseEvents(mouse, duration).at(-1)?.up ?? at;
  return { from: Math.max(0, start - 0.36), until: Math.min(duration - 0.001, finish + 0.88) };
}

export function splitMouse(step: Step, cut: number, duration: number): [Partial<Step>, Partial<Step>] {
  const m = step.mouse ?? mouseFor(step);
  if (!m) return [{}, {}];
  const t = mouseTime(m, duration);
  const off = { mouse: undefined, pointer: false };
  return t < cut
    ? [{ mouse: { ...m, at: t / cut }, pointer: false }, off]
    : [off, { mouse: { ...m, at: (t - cut) / (duration - cut) }, pointer: false }];
}

// Capture only positions inside the presentation. Give pauses their original duration
// and retain the last sample, even on very fast pointing devices.
export function recordMousePath(points: (Point & { t: number })[]) {
  const last = points.at(-1);
  if (!last || last.t <= 0 || points.length < 2) return;
  const stride = Math.max(1, Math.ceil((points.length - 1) / 160));
  const path = points
    .filter((_, i) => i === points.length - 1 || i % stride === 0)
    .map(({ x, y, t }) => ({
      x: limit(x),
      y: limit(y),
      t: limit(t / last.t),
    }));
  return {
    path,
    from: { x: path[0].x, y: path[0].y },
    target: { x: last.x, y: last.y },
    travel: limit(last.t, 0.1, 8),
  };
}

function trace(path: NonNullable<MouseStyle['path']>, t: number) {
  const i = path.findIndex((p) => p.t >= t);
  if (i <= 0) return i === 0 ? path[0] : path[path.length - 1];
  const a = path[i - 1],
    b = path[i],
    k = limit((t - a.t) / Math.max(0.000001, b.t - a.t));
  return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k) };
}

export function sampleMouse(m: MouseStyle, elapsed: number, duration: number, target: Point, seed = '') {
  // A stable bend and small endpoint correction per slide keep preview, replay and export identical.
  let id = 2166136261;
  for (let i = 0; i < seed.length; i++) id = Math.imul(id ^ seed.charCodeAt(i), 16777619);
  const sign = id & 1 ? 1 : -1,
    variation = ((id >>> 2) % 83) / 83;
  const { start, end, at } = rhythm(m, duration);
  const events = mouseEvents(m, duration);
  const origin = m.from ?? {
    x: target.x + (target.x > 0.52 ? -1 : 1) * (0.16 + 0.13 * variation),
    y: target.y + (target.y > 0.56 ? -1 : 1) * (0.12 + 0.12 * (1 - variation)),
  };
  const progress = m.movement === 'still' ? 1 : limit((elapsed - start) / Math.max(0.001, end - start));
  let { x, y } = target;
  if (progress < 1) {
    if (m.path && m.path.length >= 2) {
      const q = trace(m.path, progress);
      x = q.x;
      y = q.y;
    } else {
      const dx = target.x - origin.x,
        dy = target.y - origin.y;
      const linear = m.movement === 'straight',
        careful = m.movement === 'careful';
      const glide = linear ? smooth(progress) : ease(progress / (careful ? 0.76 : 0.94));
      const adjust =
        linear || m.action === 'drag'
          ? 0
          : (careful ? -0.046 : 0.015) * (smooth((progress - 0.42) / 0.28) - ease((progress - 0.72) / 0.28));
      const arc = linear
        ? 0
        : Math.sin(Math.PI * glide) * sign * (0.078 + variation * 0.085) * (m.action === 'drag' ? 0.2 : 1);
      x = origin.x + dx * (glide + adjust) - dy * arc * 0.72;
      y = origin.y + dy * (glide + adjust) + dx * arc * 1.28;
    }
  }
  let pressed = 0,
    flash = -1;
  for (const { down, up } of events) {
    if (elapsed >= down) {
      pressed = Math.max(
        pressed,
        (0.65 + 0.35 * smooth((elapsed - down) / 0.038)) * (1 - smooth((elapsed - up) / 0.092))
      );
      const since = elapsed - (m.action === 'drag' ? up : down);
      if (since >= 0 && since < 0.39) flash = since / 0.39;
    }
  }
  const finish = events.at(-1)?.up ?? at;
  if (m.aside && m.cursor !== 'touch') {
    const retreat = ease((elapsed - finish - 0.24) / 0.34);
    x += (target.x > 0.59 ? -1 : 1) * 0.065 * retreat;
    y += (target.y > 0.72 ? -1 : 1) * (0.056 * retreat + 0.014 * Math.sin(Math.PI * retreat));
  }
  const enter = Math.min(0.11, duration * 0.08);
  const fadeIn = m.movement === 'still' ? 1 : smooth((elapsed - Math.max(-enter, start - 0.17)) / enter);
  const fadeOut = m.stay ? 1 : 1 - smooth((elapsed - finish - 0.48) / 0.21);
  return { x: limit(x), y: limit(y), opacity: fadeIn * fadeOut, pressed, flash };
}

type Context = CanvasRenderingContext2D;
export type Gesture = {
  mouse: MouseStyle;
  point: Point;
  elapsed: number;
  duration: number;
  id: string;
  still: boolean;
  accent: string;
};

function disc(c: Context, x: number, y: number, r: number) {
  c.beginPath();
  c.arc(x, y, r, 0, 2 * Math.PI);
}
function glyph(c: Context, style: MouseStyle['cursor'], accent: string) {
  c.lineJoin = 'round';
  c.lineCap = 'round';
  c.shadowColor = '#050d1c58';
  c.shadowBlur = 3;
  c.shadowOffsetY = 1.8;
  if (style === 'touch' || style === 'dot') {
    disc(c, 0, 0, style === 'touch' ? 16 : 8);
    c.fillStyle = style === 'touch' ? 'rgba(255,255,255,.46)' : accent;
    c.fill();
    c.shadowColor = 'transparent';
    c.lineWidth = 2.5;
    c.strokeStyle = '#ffffff';
    c.stroke();
    if (style === 'touch') {
      disc(c, 0, 0, 5);
      c.fillStyle = '#14192599';
      c.fill();
    }
    return;
  }
  const dark = style === 'dark';
  c.lineWidth = style === 'hand' ? 3 : 3.5;
  c.strokeStyle = dark ? '#fff' : '#121923';
  c.fillStyle = dark ? '#121923' : '#fff';
  c.beginPath();
  if (style === 'hand') {
    c.moveTo(-3.8, 19);
    c.lineTo(-3.8, 3.1);
    c.bezierCurveTo(-3.8, -1.6, 3.9, -1.6, 3.9, 3.1);
    c.lineTo(3.9, 12.4);
    c.bezierCurveTo(4.6, 9.8, 10.6, 10, 10.9, 13.7);
    c.bezierCurveTo(11.5, 11.5, 17, 12, 17.4, 15.6);
    c.bezierCurveTo(19, 14, 23.8, 15, 23.8, 19.5);
    c.lineTo(23.8, 25.4);
    c.bezierCurveTo(23.8, 31, 20, 33.3, 20, 37);
    c.lineTo(0.9, 37);
    c.bezierCurveTo(0.9, 33, -11.5, 24, -12.6, 19);
    c.bezierCurveTo(-13.4, 15.7, -10.2, 14.6, -7.8, 16.2);
    c.closePath();
  } else {
    c.moveTo(0, 0);
    c.lineTo(1, 32);
    c.lineTo(9, 24.3);
    c.lineTo(15.5, 37);
    c.lineTo(21.3, 34.2);
    c.lineTo(15, 21.4);
    c.lineTo(26, 21);
    c.closePath();
  }
  c.stroke();
  c.fill();
  c.shadowColor = 'transparent';
  if (style === 'hand') {
    c.beginPath();
    for (const x of [4.2, 10.8, 17.3]) {
      c.moveTo(x, 23);
      c.lineTo(x, 29);
    }
    c.lineWidth = 1.5;
    c.stroke();
  }
}

export function drawMouse(c: Context, gesture: Gesture, r: Box, view: Box = r) {
  const { mouse: m, point, elapsed, duration, id, still, accent } = gesture;
  const motion = sampleMouse(m, elapsed, duration, point, id);
  if (!still && motion.opacity <= 0) return;
  const x = r.x + (still ? point.x : motion.x) * r.w;
  const y = r.y + (still ? point.y : motion.y) * r.h;
  const base = limit(Math.min(view.w, view.h) / 670, 0.56, 1.15) * limit(m.size, 0.55, 2);
  c.save();
  c.translate(x, y);
  c.scale(base, base);
  c.globalAlpha *= still ? 1 : motion.opacity;
  if (!still && motion.flash >= 0 && m.feedback !== 'none') {
    const t = motion.flash,
      progress = 1 - (1 - t) ** 3;
    c.save();
    c.globalAlpha *= (1 - t) ** 1.35;
    c.fillStyle = accent;
    c.strokeStyle = accent;
    c.lineWidth = 2.6;
    if (m.feedback === 'soft') {
      disc(c, 0, 0, 11 + progress * 18);
      c.globalAlpha *= 0.43;
      c.fill();
    } else if (m.feedback === 'ring') {
      disc(c, 0, 0, 9 + progress * 28);
      c.shadowColor = '#070e2399';
      c.shadowBlur = 2;
      c.stroke();
    } else {
      c.lineCap = 'round';
      c.beginPath();
      for (let i = 0; i < 7; i++) {
        const a = (i * Math.PI * 2) / 7 + 0.22;
        const inner = 12 + progress * 11;
        c.moveTo(Math.cos(a) * inner, Math.sin(a) * inner);
        c.lineTo(Math.cos(a) * (inner + 10), Math.sin(a) * (inner + 10));
      }
      c.shadowColor = '#05102070';
      c.shadowBlur = 2;
      c.stroke();
    }
    c.restore();
  }
  if (m.cursor !== 'none') {
    const down = still ? 0 : motion.pressed;
    c.scale(1 - 0.105 * down, 1 - 0.145 * down);
    // Keep the hot spot on the control, even next to the screen bezel.
    if (m.cursor === 'hand' || m.cursor === 'light' || m.cursor === 'dark') {
      if (point.y > 1 - (42 * base) / r.h) c.scale(1, -1);
      if (point.x > 1 - (28 * base) / r.w) c.scale(-1, 1);
    }
    glyph(c, m.cursor, accent);
  }
  c.restore();
}
