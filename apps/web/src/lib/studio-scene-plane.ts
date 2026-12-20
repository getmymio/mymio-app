import type { Box, Point, Step } from './studio-demo';
import type { Picture } from './studio-scene-media';
import { sampleSceneTrack } from './studio-scene-track';

export function corners(b: Box): Point[] {
  return [
    { x: b.x, y: b.y },
    { x: b.x + b.w, y: b.y },
    { x: b.x + b.w, y: b.y + b.h },
    { x: b.x, y: b.y + b.h },
  ];
}
export function planeAt(plane: NonNullable<Step['plane']>, t: number): Point[] | null {
  if (!plane.paths) return corners(plane.area);
  const points: Point[] = [];
  for (const path of plane.paths) {
    const p = sampleSceneTrack(path, t);
    if (!p || p.confidence < 0.4) return null;
    points.push(p);
  }
  if (points.length !== 4) return null;
  // Reject folds and implausible jumps at a cut rather than stretching a layer.
  const initialArea = plane.area.w * plane.area.h;
  for (let i = 0; i < 4; i++) {
    const p = points[i],
      q = points[(i + 1) % 4],
      r = points[(i + 2) % 4];
    const a = (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    if (a < initialArea * 0.15 || a > initialArea * 5) return null;
  }
  return points;
}

// Piecewise affine UV projection. Shared mesh edges extend by half a pixel
// inside the outer clipping path to avoid seams on subpixel camera moves.
export function project(ctx: CanvasRenderingContext2D, overlay: Picture, pts: Point[]) {
  const { width: w, height: h } = ctx.canvas;
  const [a, b, c, d] = pts.map((p) => ({ x: p.x * w, y: p.y * h }));
  const line = (a: Point, b: Point, t: number) => ({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  for (const v of [b, c, d]) ctx.lineTo(v.x, v.y);
  ctx.closePath();
  ctx.clip();
  if (a.y === b.y && c.y === d.y && a.x === d.x && b.x === c.x)
    ctx.drawImage(overlay, a.x, a.y, b.x - a.x, d.y - a.y);
  else {
    const n = 5,
      u = overlay.width / n,
      v = overlay.height / n;
    function tri(o: Point, r: Point, s: Point, x: number, y: number, dir: number) {
      const mid = { x: (o.x + r.x + s.x) / 3, y: (o.y + r.y + s.y) / 3 };
      const pad = (p: Point) => line(mid, p, 1 + 0.9 / Math.max(1, Math.hypot(p.x - mid.x, p.y - mid.y)));
      const [i, j, k] = [o, r, s].map(pad);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(i.x, i.y);
      ctx.lineTo(j.x, j.y);
      ctx.lineTo(k.x, k.y);
      ctx.closePath();
      ctx.clip();
      ctx.transform(
        ((r.x - o.x) * dir) / u,
        ((r.y - o.y) * dir) / u,
        ((s.x - o.x) * dir) / v,
        ((s.y - o.y) * dir) / v,
        o.x,
        o.y
      );
      ctx.drawImage(overlay, -x * u, -y * v);
      ctx.restore();
    }
    for (let j = 0; j < n; j++) {
      const left = (v: number) => line(a, d, v / n),
        right = (v: number) => line(b, c, v / n);
      const xy = (i: number, j: number) => line(left(j), right(j), i / n);
      for (let i = 0; i < n; i++) {
        const p = xy(i, j),
          q = xy(i + 1, j),
          r = xy(i + 1, j + 1),
          s = xy(i, j + 1);
        tri(p, q, s, i, j, 1);
        tri(r, s, q, i + 1, j + 1, -1);
      }
    }
  }
  ctx.restore();
}
