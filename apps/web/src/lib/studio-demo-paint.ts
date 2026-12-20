import { drawMouse, frameMouse, mouseFor, type Gesture } from './studio-demo-mouse';
import { sampleSceneTrack } from './studio-scene-track';
import type { DeviceStage } from './studio-scene-device';
import type { Frames, Picture } from './studio-scene-media';
function contrastColor(color: string) {
  const x = parseInt(color.slice(1), 16);
  return (x >> 16) * 299 + ((x >> 8) & 255) * 587 + (x & 255) * 114 > 136000 ? '#0a1519' : '#fff';
}
import { DEFAULT_SCREEN_ZOOM, clamp, sceneAt, type Box, type Demo, type Point, type Scene, type Step } from './studio-demo';

type Context = CanvasRenderingContext2D;
type Palette = {
  base: string;
  wash: string;
  ink: string;
  quiet: string;
  accent: string;
  panel: string;
  onAccent: string;
};
export const palettes: Record<Demo['theme'], Palette> = {
  ink: {
    base: '#0f1523',
    wash: '#273652',
    ink: '#f9f8f3',
    quiet: '#b7c5da',
    accent: '#ffbd87',
    panel: '#26334a',
    onAccent: '#351a0b',
  },
  paper: {
    base: '#faf6ec',
    wash: '#e0e7ec',
    ink: '#1f2a38',
    quiet: '#435367',
    accent: '#124cc7',
    panel: '#fffefa',
    onAccent: '#ffffff',
  },
  forest: {
    base: '#092822',
    wash: '#1d4941',
    ink: '#fffcec',
    quiet: '#bcd7cd',
    accent: '#cdf490',
    panel: '#214939',
    onAccent: '#183925',
  },
};
const smooth = (n: number) => clamp(n) ** 2 * (3 - 2 * clamp(n));
let family = '"Segoe UI",Arial,sans-serif';
function box(c: Context, r: Box, radius: number, fill: string) {
  c.fillStyle = fill;
  c.beginPath();
  c.roundRect(r.x, r.y, r.w, r.h, radius);
  c.fill();
}
function line(c: Context, color: string, x: number, y: number, text: string, px: number, weight = 600) {
  c.textBaseline = 'middle';
  c.fillStyle = color;
  c.font = weight + ' ' + px + 'px ' + family;
  c.fillText(text, x, y);
}
// Wrap without changing product names. Long unbroken text can still fit a narrow frame.
function write(c: Context, text: string, r: Box, preferred: number, color: string, weight = 650) {
  if (!text.trim()) return;
  let lines: string[] = [],
    size = preferred;
  for (; size >= 12; size--) {
    c.font = weight + ' ' + size + 'px ' + family;
    lines = [];
    for (const part of text.trim().split(/\s+/)) {
      const i = lines.length - 1;
      if (i >= 0 && c.measureText(lines[i] + ' ' + part).width <= r.w) lines[i] += ' ' + part;
      else if (c.measureText(part).width <= r.w) lines.push(part);
      else
        for (const ch of part) {
          if (!lines.length || c.measureText(lines[lines.length - 1] + ch).width > r.w) lines.push(ch);
          else lines[lines.length - 1] += ch;
        }
    }
    if (lines.length * size * 1.15 <= r.h) break;
  }
  lines.forEach((l, i) =>
    line(c, color, r.x, r.y + r.h / 2 + (i - (lines.length - 1) * 0.5) * size * 1.15, l, size, weight)
  );
}

export function fitImage(width: number, height: number, r: Box): Box {
  const scale = Math.min(r.w / width, r.h / height);
  const w = scale * width,
    h = scale * height;
  return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h };
}
export function focusRect(view: Box, point: Point, zoom: number): Box {
  const w = view.w * zoom,
    h = view.h * zoom;
  return {
    x: view.x - clamp(w * point.x - view.w / 2, 0, w - view.w),
    y: view.y - clamp(h * point.y - view.h / 2, 0, h - view.h),
    w,
    h,
  };
}
function screen(
  c: Context,
  image: Picture,
  step: Step,
  area: Box,
  p: Palette,
  amount: number,
  pulse: number,
  mark: boolean
) {
  const r = fitImage(image.width, image.height, area);
  const point = step.focus ?? { x: 0.5, y: 0.5 };
  const target = focusRect(r, point, 1 + amount * (step.zoom - 1));
  c.save();
  c.shadowColor = '#02051144';
  c.shadowBlur = 34;
  c.shadowOffsetY = 13;
  box(c, { x: r.x - 6, y: r.y - 6, w: r.w + 12, h: r.h + 12 }, 19, p.panel);
  c.restore();
  c.save();
  c.beginPath();
  c.roundRect(r.x, r.y, r.w, r.h, 13);
  c.clip();
  c.fillStyle = '#ffffff';
  c.fillRect(r.x, r.y, r.w, r.h);
  c.drawImage(image, target.x, target.y, target.w, target.h);
  // Resolve redactions against the moving source, including title cards and outgoing frames.
  c.fillStyle = '#10141c';
  for (const b of step.hidden) {
    c.fillRect(
      Math.floor(target.x + target.w * b.x) - 2,
      Math.floor(target.y + target.h * b.y) - 2,
      Math.ceil(target.w * b.w) + 5,
      Math.ceil(target.h * b.h) + 5
    );
  }
  if (mark && step.focus && step.marker) {
    const x = target.x + target.w * point.x,
      y = target.y + target.h * point.y;
    const radius = Math.max(13, Math.min(33, r.w * 0.04));
    if (step.emphasis === 'spot') {
      c.fillStyle = '#050a1aa3';
      c.beginPath();
      c.rect(r.x, r.y, r.w, r.h);
      c.arc(x, y, radius * 2.6, 0, 2 * Math.PI);
      c.fill('evenodd');
    }
    if (step.emphasis === 'magnify') {
      c.save();
      c.beginPath();
      c.arc(x, y, radius * 2.9, 0, 2 * Math.PI);
      c.clip();
      c.drawImage(image, x - (x - target.x) * 1.8, y - (y - target.y) * 1.8, target.w * 1.8, target.h * 1.8);
      c.restore();
    }
    if (step.emphasis === 'arrow') {
      c.save();
      c.translate(x, y);
      c.scale(point.x > 0.5 ? -1 : 1, point.y > 0.5 ? -1 : 1);
      c.strokeStyle = p.accent;
      c.lineWidth = 8;
      c.beginPath();
      c.moveTo(110, 110);
      c.lineTo(36, 36);
      c.lineTo(39, 78);
      c.moveTo(36, 36);
      c.lineTo(78, 39);
      c.stroke();
      c.restore();
    }
    c.beginPath();
    c.arc(x, y, radius, 0, Math.PI * 2);
    c.strokeStyle = '#121722ba';
    c.lineWidth = 9;
    c.stroke();
    c.strokeStyle = p.accent;
    c.lineWidth = 5;
    c.stroke();
    if (pulse > 0 && pulse < 1) {
      c.save();
      c.globalAlpha *= 1 - pulse;
      c.beginPath();
      c.arc(x, y, radius * (1 + 1.3 * pulse), 0, Math.PI * 2);
      c.lineWidth = 6;
      c.stroke();
      c.restore();
    }
  }
  c.restore();
  return r;
}

export const demoSize = (d: Demo) =>
  d.square ? { w: 1200, h: 1200 } : d.portrait ? { w: 900, h: 1600 } : { w: 1600, h: 900 };
export function screenArea(d: Demo, step: Step): Box {
  const inset = d.portrait ? 48 : 74;
  const { w, h } = demoSize(d);
  const top = d.portrait ? 160 : 95,
    bottom = d.portrait ? (step.title.trim() ? 330 : 120) : step.title.trim() ? 138 : 70;
  return { x: inset, y: top, w: w - 2 * inset, h: h - bottom - top };
}

const tmp = new Map<string, HTMLCanvasElement>();
function surface(id: string, w: number, h: number) {
  const b = tmp.get(id) ?? document.createElement('canvas');
  tmp.set(id, b);
  if (b.width !== w || b.height !== h) {
    b.width = w;
    b.height = h;
  }
  const c = b.getContext('2d')!;
  c.clearRect(0, 0, w, h);
  return c;
}

export function protectedPicture(image: Picture, step: Step, time: number, edit = false) {
  const frame = step.track ? sampleSceneTrack(step.track.points, time) : null;
  const covers = step.hidden.slice();
  if (step.follow === 'privacy') {
    const w = (frame?.width ?? 0.17) * 1.45,
      h = (frame?.height ?? 0.2) * 1.5;
    covers.push(
      frame && frame.confidence > 0.35
        ? { x: frame.x - w / 2, y: frame.y - h / 2, w, h }
        : { x: 0, y: 0, w: 1, h: 1 }
    );
  }
  const b = surface('source', image.width, image.height);
  b.drawImage(image, 0, 0);
  b.fillStyle = '#10141c';
  for (const r of covers)
    b.fillRect(
      Math.floor(r.x * image.width) - 3,
      Math.floor(r.y * image.height) - 3,
      Math.ceil(r.w * image.width) + 7,
      Math.ceil(r.h * image.height) + 7
    );
  const tone = {
    clean: '',
    mono: 'grayscale(1)',
    cool: 'hue-rotate(12deg) saturate(.88)',
    warm: 'sepia(.24) saturate(1.3)',
    bold: 'contrast(1.16) saturate(1.15)',
    soft: 'contrast(.92) saturate(.9)',
  }[step.tone ?? 'clean'];
  if (!edit && (tone || step.exposure || step.contrast || step.saturation)) {
    const out = surface('graded', image.width, image.height);
    out.save();
    out.filter = (
      tone +
      ' brightness(' +
      (1 + (step.exposure ?? 0)) +
      ') contrast(' +
      (1 + (step.contrast ?? 0)) +
      ') saturate(' +
      (1 + (step.saturation ?? 0)) +
      ')'
    ).trim();
    out.drawImage(b.canvas, 0, 0);
    out.restore();
    return out.canvas;
  }
  return b.canvas;
}

function keyed(picture: Picture, color: string, tolerance: number) {
  const w = Math.min(720, picture.width),
    h = Math.max(1, Math.round((picture.height * w) / picture.width));
  const out = surface('key', w, h);
  out.drawImage(picture, 0, 0, w, h);
  const pixels = out.getImageData(0, 0, w, h),
    a = pixels.data,
    number = parseInt(color.slice(1), 16);
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.hypot(a[i] - (number >> 16), a[i + 1] - ((number >> 8) & 255), a[i + 2] - (number & 255));
    a[i + 3] *= clamp((d - tolerance) / 35);
  }
  out.putImageData(pixels, 0, 0);
  return out.canvas;
}

const mixPoint = (a: Point, b: Point, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
import { planeAt, project } from './studio-scene-plane';
function stepLayer(
  c: Context,
  d: Demo,
  s: Scene,
  images: Frames,
  raw: Picture,
  t: number,
  edit: boolean,
  p: Palette,
  stage?: DeviceStage
) {
  const { w, h } = demoSize(d),
    step = d.steps[s.index],
    edge = d.portrait ? 48 : 74;
  const local = clamp(t - s.start, 0, s.end - s.start - 1 / 30),
    phase = clamp(local / (s.end - s.start));
  const at =
    raw instanceof HTMLCanvasElement && raw.dataset.sourceTime !== undefined
      ? Number(raw.dataset.sourceTime)
      : step.clip && raw instanceof ImageBitmap
        ? (step.time ?? 0)
        : (step.clip?.offset ?? 0) + local;
  let picture = raw;
  if (step.layout === 'planar' && !edit && step.inset && step.plane) {
    const overlay = images.get(step.inset.image),
      quad = planeAt(step.plane, at);
    if (overlay && quad) {
      const joined = surface('planar', raw.width, raw.height);
      joined.drawImage(raw, 0, 0);
      project(joined, overlay, quad);
      picture = joined.canvas;
    }
  }
  const image = protectedPicture(picture, step, at, edit);
  let area = screenArea(d, step);
  if (edit) return screen(c, image, { ...step, hidden: [] }, area, p, 0, 0, true);
  const layout = step.layout ?? 'screen',
    moving = !d.still,
    amount = step.amount ?? 0.7;
  const curve = (x: number) =>
    step.easing === 'linear' ? clamp(x) : step.easing === 'out' ? 1 - (1 - clamp(x)) ** 3 : smooth(x);
  const enter = moving ? curve(phase / 0.23) : 1,
    travel = moving ? curve(phase) : 0.5;
  const progress = moving ? curve(phase / 0.72) : 1;
  const tracked = step.track && step.follow && step.follow !== 'off' && step.follow !== 'privacy';
  const face = tracked ? sampleSceneTrack(step.track!.points, at) : null;
  const focus = face ? { x: face.x, y: face.y } : step.focus;
  let point = focus;
  if (face && step.follow === 'mouth' && face.mouth) point = { x: face.mouth[0], y: face.mouth[1] };
  if (face && step.follow === 'eyes' && face.leftEye && face.rightEye)
    point = { x: (face.leftEye[0] + face.rightEye[0]) / 2, y: (face.leftEye[1] + face.rightEye[1]) / 2 };
  const followedPoint = point;
  const tween = step.motion === 'path';
  if (tween)
    point = mixPoint(
      step.startFocus ?? step.focus ?? { x: 0.25, y: 0.5 },
      step.endFocus ?? { x: 0.75, y: 0.5 },
      travel
    );
  const mouse = mouseFor(step);
  // A camera pan moves the viewport, not the click. A manually placed target
  // takes precedence over subject tracking, including on footage with dropouts.
  const trackedTarget = tracked && step.follow !== 'frame';
  const mousePoint =
    mouse?.target ?? (trackedTarget ? (face ? followedPoint : null) : (step.focus ?? { x: 0.5, y: 0.5 }));
  const gesture: Gesture | undefined =
    mouse && mousePoint
      ? {
          mouse,
          point: mousePoint,
          elapsed: local,
          duration: s.end - s.start,
          id: step.id,
          still: !moving,
          accent: p.accent,
        }
      : undefined;
  const autoFrame =
    gesture && !point && !tracked && step.zoom === DEFAULT_SCREEN_ZOOM
      ? frameMouse(gesture.mouse, gesture.point, step.zoom)
      : undefined;
  const framed: Step = {
    ...step,
    focus: point,
    ...autoFrame,
    hidden: [],
    marker: !autoFrame && step.emphasis !== 'off' && (tracked ? !!face && step.follow !== 'frame' : step.marker),
  };
  let caption = {
    x: edge,
    y: h - (d.portrait ? 292 : 121) + (1 - enter) * 13,
    w: w - 2 * edge,
    h: d.portrait ? 222 : 82,
  };
  let px = d.portrait ? 52 : 40;
  const inset = step.inset && images.get(step.inset.image);
  if (step.inset && !inset) throw Error('Replace the missing second view.');
  const second = inset && step.insetKey ? keyed(inset, step.insetKey, step.tolerance ?? 96) : inset;
  const split = layout === 'left' || layout === 'right';
  if (split) {
    if (d.portrait || d.square) {
      const extent = area.h * 0.64;
      caption = { ...area, y: area.y + extent + 18, h: h - area.y - extent - edge - 18 };
      area = { ...area, h: extent };
    } else {
      caption = { x: layout === 'left' ? edge : w * 0.62, y: 175, w: w * 0.335, h: h - 350 };
      area = { x: layout === 'left' ? w * 0.44 : edge, y: 105, w: w * 0.51, h: h - 200 };
    }
    px = 68;
  }
  if (layout === 'title') {
    caption = { x: edge, y: h * 0.14, w: w - 2 * edge, h: h * 0.72 };
    px = 104;
  }
  if (layout === 'full') area = { x: 0, y: 0, w, h };
  if (layout === 'pair') {
    const old = area;
    area = d.portrait ? { ...old, h: old.h / 2 - 10 } : { ...old, w: old.w / 2 - 10 };
    if (second) {
      const right = d.portrait
        ? { ...area, y: old.y + old.h / 2 + 10 }
        : { ...area, x: old.x + old.w / 2 + 10 };
      screen(c, second, { ...framed, focus: undefined, zoom: 1 }, right, p, 0, 0, false);
    }
  }
  const zoom =
    step.follow === 'frame' && !face
      ? 0
      : step.motion === 'static' || tween || tracked || !moving
        ? 1
        : curve((phase - 0.08) / 0.29) * (1 - curve((phase - 0.78) / 0.22));
  const drift = (step.direction ?? 1) * amount * (travel - 0.5) * 0.11;
  if (step.motion === 'rise') area.y += area.h * (1 - enter) * 0.22 * amount;
  if (step.motion === 'drift' || step.motion === 'depth') area.x += area.w * drift;
  let r = fitImage(image.width, image.height, area);
  if (layout !== 'title') {
    if (['laptop', 'tablet', 'phone', 'object'].includes(step.motion ?? '')) {
      if (!stage) throw Error('Preparing the 3D preview…');
      const device = stage.draw(step, image, progress, moving ? local : 0, area.w, area.h, gesture);
      c.drawImage(device, area.x, area.y, area.w, area.h);
    } else if (layout === 'cutaway' && second) {
      r = screen(c, second, { ...framed, focus: undefined, zoom: 1 }, area, p, 0, 0, false);
    } else {
      const show = !!tracked || !moving || (phase > 0.18 && phase < 0.9);
      r = screen(
        c,
        image,
        framed,
        area,
        p,
        zoom,
        !moving || gesture ? 0 : curve((phase - 0.38) / 0.24),
        show
      );
      if (layout === 'compare' && second) {
        const x = r.x + r.w * (0.18 + 0.64 * travel);
        c.save();
        c.beginPath();
        c.rect(x, r.y, r.x + r.w - x, r.h);
        c.clip();
        c.drawImage(second, r.x, r.y, r.w, r.h);
        c.restore();
        c.fillStyle = p.accent;
        c.fillRect(x - 2, r.y, 4, r.h);
      }
      if (gesture) {
        c.save();
        c.beginPath();
        c.roundRect(r.x, r.y, r.w, r.h, 13);
        c.clip();
        const source = focusRect(r, framed.focus ?? { x: 0.5, y: 0.5 }, 1 + zoom * (framed.zoom - 1));
        drawMouse(c, gesture, source, r);
        c.restore();
      }
      if (step.motion === 'depth' || layout === 'detail') {
        const f = gesture?.point ?? point ?? { x: 0.5, y: 0.5 },
          side = Math.min(image.width, image.height) * 0.34;
        const size = Math.min(r.w, r.h) * (0.4 + amount * 0.16);
        const x = r.x + r.w * (f.x < 0.5 ? 0.64 : 0.05) - drift * area.w * 1.6,
          y = r.y + r.h * 0.13;
        c.save();
        c.shadowColor = '#0008';
        c.shadowBlur = 26;
        c.shadowOffsetY = 12;
        box(c, { x: x - 6, y: y - 6, w: size + 12, h: size + 12 }, 12, p.panel);
        c.restore();
        c.drawImage(
          image,
          clamp(f.x * image.width - side / 2, 0, image.width - side),
          clamp(f.y * image.height - side / 2, 0, image.height - side),
          side,
          side,
          x,
          y,
          size,
          size
        );
      }
    }
    if (layout === 'pip' && second) {
      const width = r.w * (step.insetSize ?? 0.28),
        height = r.h * 0.43;
      const left =
        step.insetSide === 'left' ||
        ((!step.insetSide || step.insetSide === 'auto') && (gesture?.point.x ?? point?.x ?? 0) > 0.5);
      const a = fitImage(second.width, second.height, {
        x: left ? r.x + 15 : r.x + r.w - width - 15,
        y: r.y + r.h - height - 16,
        w: width,
        h: height,
      });
      c.save();
      c.beginPath();
      c.roundRect(a.x, a.y, a.w, a.h, 16);
      c.clip();
      c.drawImage(second, a.x, a.y, a.w, a.h);
      c.restore();
    }
  }
  if (step.title.trim() && (d.subtitles !== false || layout === 'title' || split)) {
    c.save();
    c.globalAlpha *= enter;
    const style = step.captionStyle;
    if (style === 'label' || layout === 'full') {
      box(c, { x: caption.x - 12, y: caption.y - 6, w: caption.w + 24, h: caption.h + 12 }, 12, p.base);
    }
    let text = step.title;
    if (moving && style === 'type') {
      const chars = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(
        (g) => g.segment
      );
      text = chars.slice(0, Math.ceil(chars.length * clamp(phase / 0.68))).join('');
    }
    if (moving && style === 'words') {
      const words = text.split(/\s+/);
      text = words.slice(0, Math.ceil(words.length * clamp(phase / 0.7))).join(' ');
    }
    if (style === 'underline')
      box(c, { x: caption.x, y: caption.y + caption.h, w: caption.w * 0.55 * enter, h: 5 }, 2, p.accent);
    write(c, text, caption, px, style === 'highlight' ? p.accent : p.ink);
    c.restore();
  }
  if (step.overlayText) {
    const offset = step.motion === 'depth' ? -drift * area.w * 1.6 : 0;
    if (!tracked || face) {
      const dest = focusRect(r, point ?? { x: 0.5, y: 0.5 }, 1 + zoom * (step.zoom - 1));
      const x = clamp((point ? dest.x + point.x * dest.w : r.x + 12) + offset, edge, w - edge - 360);
      const y = clamp(point ? dest.y + point.y * dest.h - 98 : r.y + 12, 90, h - 160);
      box(c, { x, y, w: 360, h: 66 }, 12, p.accent);
      write(c, step.overlayText, { x: x + 15, y: y + 5, w: 330, h: 56 }, 27, p.onAccent);
    }
  }
  return r;
}

function layer(c: Context, d: Demo, s: Scene, images: Frames, t: number, edit: boolean, stage?: DeviceStage) {
  const step = d.steps[s.index],
    image = images.get(step.image);
  if (!image) throw Error('A screen is still loading. Try again in a moment.');
  const p = d.accent
      ? { ...palettes[d.theme], accent: d.accent, onAccent: contrastColor(d.accent) }
      : palettes[d.theme],
    { w, h } = demoSize(d),
    v = d.portrait || d.square;
  const phase = clamp((t - s.start) / (s.end - s.start));
  const reveal = d.still || edit ? 1 : smooth(phase / 0.23);
  const edge = v ? 48 : 74;
  const bg = c.createLinearGradient(0, h, w, 0);
  bg.addColorStop(0, p.base);
  bg.addColorStop(1, p.wash);
  c.fillStyle = bg;
  c.fillRect(0, 0, w, h);
  const y = v ? 83 : 48;
  const logo = d.logo && images.get(d.logo);
  if (logo) {
    const rect = fitImage(logo.width, logo.height, { x: edge, y: y - 24, w: 96, h: 48 });
    c.drawImage(logo, rect.x, rect.y, rect.w, rect.h);
  }
  family =
    d.font === 'serif'
      ? 'Georgia,serif'
      : d.font === 'mono'
        ? 'Consolas,monospace'
        : '"Segoe UI",Arial,sans-serif';
  if (!logo) box(c, { x: edge, y: y - 12, w: 7, h: 25 }, 3, p.accent);
  write(
    c,
    d.product.trim(),
    { x: edge + (logo ? 110 : 20), y: y - 26, w: w * 0.55, h: 52 },
    v ? 30 : 22,
    p.ink
  );
  if (s.kind === 'step') {
    const nr = String(s.index + 1).padStart(2, '0') + '   /   ' + String(d.steps.length).padStart(2, '0');
    if (step.layout !== 'full' || edit) line(c, p.quiet, w - edge - 110, y, nr, 22);
    return stepLayer(c, d, s, images, image, t, edit, p, stage);
  }
  const opening = s.kind === 'intro';
  const label = opening ? d.title : d.closing;
  const textY = v ? 210 : 178;
  const shift = (1 - reveal) * 30;
  const hero = v
    ? { x: edge, y: (d.square ? 650 : 778) + shift, w: w - 2 * edge, h: d.square ? 450 : 660 }
    : { x: 778 + shift, y: 132, w: 745, h: 650 };
  c.save();
  c.globalAlpha *= 0.45;
  for (let i = 0; i < 4; i++) {
    c.lineWidth = 1;
    c.strokeStyle = p.quiet;
    c.beginPath();
    const radius = (v ? 480 : 490) + 62 * i + (d.still ? 0 : phase * 22);
    c.arc(hero.x + hero.w / 2, hero.y + hero.h / 2, radius, 0, Math.PI * 2);
    c.stroke();
  }
  c.restore();
  screen(
    c,
    protectedPicture(image, step, step.follow === 'privacy' ? Number.NaN : (step.clip?.offset ?? 0)),
    { ...step, hidden: [] },
    hero,
    p,
    0,
    0,
    false
  );
  const textWidth = v ? w - 2 * edge : 640;
  c.save();
  c.globalAlpha *= reveal;
  box(c, { x: edge, y: textY, w: 98 * reveal, h: 7 }, 3, p.accent);
  const sub = opening ? d.subtitle : '';
  write(
    c,
    label,
    { x: edge, y: textY + 31 + shift, w: textWidth, h: sub ? 288 : 390 },
    v ? 92 : 84,
    p.ink,
    720
  );
  if (sub)
    write(c, sub, { x: edge, y: textY + 330 + shift, w: textWidth, h: 150 }, v ? 42 : 32, p.quiet, 450);
  if (!opening) {
    const by = textY + 452;
    c.strokeStyle = p.accent;
    c.lineWidth = 7;
    c.lineJoin = 'round';
    c.beginPath();
    c.moveTo(edge, by);
    c.lineTo(edge + 94, by);
    c.moveTo(edge + 70, by - 22);
    c.lineTo(edge + 94, by);
    c.lineTo(edge + 70, by + 22);
    c.stroke();
  }
  c.restore();
}

/** Evaluate all layers from project time, including backward seeks and repeated media. */
export function paintDemo(
  c: Context,
  d: Demo,
  scenes: Scene[],
  images: Frames,
  t: number,
  edit = false,
  stage?: DeviceStage
) {
  const current = sceneAt(scenes, t);
  if (!current) return;
  const { w, h } = demoSize(d),
    k = scenes.indexOf(current),
    s = d.steps[current.index];
  const join = current.kind === 'step' ? (s.join ?? d.transition) : d.transition;
  const duration = Math.min(
    current.end - current.start,
    (current.kind === 'step' ? s.joinSeconds : undefined) ?? 0.34
  );
  const mix = smooth((t - current.start) / Math.max(duration, 0.01));
  const blend = k > 0 && mix < 1 && !edit && !d.still && join !== 'cut';
  const draw = (ctx: Context, scene: Scene, at: number) => {
    ctx.save();
    try {
      return layer(ctx, d, scene, images, at, edit, stage);
    } finally {
      ctx.restore();
    }
  };
  c.save();
  try {
    c.scale(c.canvas.width / w, c.canvas.height / h);
    c.imageSmoothingQuality = 'high';
    let r: Box | undefined;
    if (!blend) r = draw(c, current, t);
    else {
      const prev = scenes[k - 1],
        dir = s.direction ?? 1;
      c.save();
      if (join === 'push') c.translate(-w * mix * dir, 0);
      draw(c, prev, prev.end);
      c.restore();
      c.save();
      if (join === 'slide' || join === 'split' || join === 'iris' || join === 'curtain') {
        c.beginPath();
        if (join === 'slide') c.rect(dir === 1 ? w * (1 - mix) : 0, 0, w * mix, h);
        if (join === 'split') c.rect((w * (1 - mix)) / 2, 0, w * mix, h);
        if (join === 'curtain') c.rect(0, (h * (1 - mix)) / 2, w, h * mix);
        if (join === 'iris') c.arc(w / 2, h / 2, (Math.hypot(w, h) * mix) / 2, 0, Math.PI * 2);
        c.clip();
      }
      if (join === 'push') c.translate(w * (1 - mix) * dir, 0);
      if (join === 'zoom') {
        c.translate(w * 0.5 * (1 - mix), h * 0.5 * (1 - mix));
        c.scale(mix, mix);
      }
      if (join === 'dissolve') {
        const back = surface('transition', c.canvas.width, c.canvas.height);
        back.save();
        back.scale(c.canvas.width / w, c.canvas.height / h);
        draw(back, current, t);
        back.restore();
        c.globalAlpha = mix;
        c.drawImage(back.canvas, 0, 0, w, h);
      } else if (join === 'fade' || join === 'dip') {
        if (mix >= 0.5) draw(c, current, t);
        c.fillStyle = join === 'dip' ? '#080808' : palettes[d.theme].base;
        c.globalAlpha = 1 - Math.abs(2 * mix - 1);
        c.fillRect(0, 0, w, h);
      } else draw(c, current, t);
      c.restore();
    }
    if (!edit && d.progress !== false) {
      const total = scenes[scenes.length - 1].end;
      c.fillStyle = d.accent ?? palettes[d.theme].accent;
      c.fillRect(0, h - 6, w * clamp(t / total), 6);
    }
    return r;
  } finally {
    c.restore();
  }
}
