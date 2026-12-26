import type { Spec } from './studio-clip-farm';

// Use the same 30 fps clock, scene limits and smoothstep as studio_clip_transitions.py.
const fps = 30;

export function paintSceneTransition(ctx: CanvasRenderingContext2D, spec: Spec, time: number) {
  const kind = spec.effects?.transition;
  if (!kind || kind === 'cut' || spec.scenes.length < 2) return;
  const frameAt = (start: number) => Math.ceil((start - spec.start) * fps - 1e-6);
  const frame = Math.floor((time - spec.start) * fps + 1e-6);
  const half = Math.round((spec.effects?.transition_seconds ?? 0.4) * fps / 2);
  for (let i = 1; i < spec.scenes.length; i++) {
    const start = spec.scenes[i].start;
    const cut = frameAt(start);
    if (frame < cut - half) return;
    if (frame >= cut + half) continue;
    const before = Math.min(half, Math.floor((cut - frameAt(spec.scenes[i - 1].start)) / 2));
    const after = Math.min(half, Math.floor((frameAt(spec.scenes[i + 1]?.start ?? spec.end) - cut) / 2));
    if (Math.min(before, after) < 2) continue;
    // Seeking to an exact cut can land a fraction of a frame ahead of its export frame.
    const incoming = time >= start || frame >= cut;
    const offset = incoming ? Math.max(0, frame - cut) : cut - frame;
    const t = 1 - offset / (incoming ? after : before);
    if (t <= 0) continue;
    const amount = t * t * (3 - 2 * t);
    const { width: w, height: h } = ctx.canvas;
    ctx.save();
    ctx.fillStyle = kind === 'white' ? '#fff' : '#000';
    if (amount === 1 || kind === 'black' || kind === 'white') {
      ctx.globalAlpha = amount;
      ctx.fillRect(0, 0, w, h);
    } else if (kind === 'iris') {
      ctx.beginPath();
      ctx.rect(0, 0, w, h);
      ctx.arc(w / 2, h / 2, Math.hypot(w / 2, h / 2) * (1 - amount), 0, 2 * Math.PI);
      ctx.fill('evenodd');
    } else if (kind === 'shutter') {
      const edge = Math.round(h * amount / 2);
      ctx.fillRect(0, 0, w, edge);
      ctx.fillRect(0, h - edge, w, edge);
    } else {
      const span = Math.round(w * amount);
      const left = (kind === 'wipe_left') === incoming;
      ctx.fillRect(left ? 0 : w - span, 0, span, h);
    }
    ctx.restore();
    return;
  }
}
