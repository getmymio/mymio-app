import { expect, test } from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const tracking = prefix + '/facecast-v2/index.html?tab=tracking';

type HeadAngles = { yaw: number; pitch: number; roll: number };
type Landmark = { x: number; y: number };
type TrackingWindow = Window & {
  headAngles(points: Landmark[], matrix: { data: number[] } | null, width: number, height: number): HeadAngles | null;
  relativeHeadAngles(head: HeadAngles, center: HeadAngles): HeadAngles;
  approachHeadAxis(value: number, target: number, dt: number, smoothing: number, range: number): number;
};

test('V2 uses a tilt-corrected landmark fallback when the head matrix is invalid', async ({ page }) => {
  await page.goto(tracking);
  const result = await page.evaluate(() => {
    const { headAngles } = window as unknown as TrackingWindow;
    const width = 1280;
    const height = 720;
    const broken = [1, 0, NaN, 2, 0, 1, 0, -3, 0, 0, 1, -35, 0, 0, 0, 1];
    const collapsed = [0, 0, 0, 2, 0, 0, 0, -3, 0, 0, 1, -35, 0, 0, 0, 1];
    const projections = [-.38, .38].map(roll => {
      const points: Landmark[] = [];
      function point(x: number, y: number) {
        return {
          x: .5 + (x * Math.cos(roll) - y * Math.sin(roll)) / width,
          y: .5 + (x * Math.sin(roll) + y * Math.cos(roll)) / height,
        };
      }
      points[33] = point(-100, 0);
      points[263] = point(100, 0);
      points[1] = point(0, 46);
      points[152] = point(0, 100);
      return {
        roll,
        fallback: headAngles(points, null, width, height),
        invalid: headAngles(points, { data: broken }, width, height),
        collapsed: headAngles(points, { data: collapsed }, width, height),
      };
    });
    const missing: Landmark[] = [];
    missing[263] = { x: .6, y: .4 };
    return { projections, missing: headAngles(missing, null, width, height) };
  });
  for (const sample of result.projections) {
    expect(sample.fallback).not.toBeNull();
    expect(sample.fallback!.yaw).toBeCloseTo(0, 6);
    expect(sample.fallback!.pitch).toBeCloseTo(0, 6);
    expect(sample.fallback!.roll).toBeCloseTo(sample.roll, 6);
    expect(sample.invalid).toEqual(sample.fallback);
    expect(sample.collapsed).toEqual(sample.fallback);
  }
  expect(result.missing).toBeNull();
});

test('V2 calibration isolates a deliberate tilt, turn or nod from an off-axis resting pose', async ({ page }) => {
  await page.goto(tracking);
  const samples = await page.evaluate(() => {
    const { headAngles, relativeHeadAngles } = window as unknown as TrackingWindow;
    const points: Landmark[] = [];
    points[33] = { x: .3, y: .4 };
    points[263] = { x: .7, y: .4 };
    const multiply = (a: number[][], b: number[][]) => a.map(row =>
      row.map((_, column) => row.reduce((sum, value, index) => sum + value * b[index][column], 0)));
    function rotation({ yaw, pitch, roll }: HeadAngles) {
      const [cy, sy] = [Math.cos(yaw), Math.sin(yaw)];
      const [cp, sp] = [Math.cos(pitch), Math.sin(pitch)];
      const [cr, sr] = [Math.cos(roll), -Math.sin(roll)];
      return multiply(multiply([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]],
        [[1, 0, 0], [0, cp, -sp], [0, sp, cp]]), [[cr, -sr, 0], [sr, cr, 0], [0, 0, 1]]);
    }
    function measure(rows: number[][]) {
      const translation = [2, -3, -35];
      const data = rows.flatMap((row, index) => [...row, translation[index]]).concat(0, 0, 0, 1);
      return headAngles(points, { data }, 1280, 720)!;
    }
    const rest = rotation({ yaw: .41, pitch: -.38, roll: .25 });
    const center = measure(rest);
    const targets = [
      { yaw: 0, pitch: 0, roll: 0 },
      { yaw: -.48, pitch: 0, roll: 0 },
      { yaw: 0, pitch: .39, roll: 0 },
      { yaw: 0, pitch: 0, roll: -.32 },
      { yaw: .24, pitch: .18, roll: -.29 },
    ];
    return targets.map(target => ({
      target,
      actual: relativeHeadAngles(measure(multiply(rest, rotation(target))), center),
    }));
  });
  for (const { target, actual } of samples) {
    expect(actual.yaw).toBeCloseTo(target.yaw, 6);
    expect(actual.pitch).toBeCloseTo(target.pitch, 6);
    expect(actual.roll).toBeCloseTo(target.roll, 6);
  }
});

test('V2 head filtering smooths small tracking jitter and follows decisive movements sooner', async ({ page }) => {
  await page.goto(tracking);
  const samples = await page.evaluate(() => {
    const { approachHeadAxis } = window as unknown as TrackingWindow;
    const step = 1 - Math.exp(-33 / 160);
    return {
      rest: approachHeadAxis(0, .02, 33, 160, 1),
      small: .02 * step,
      turn: approachHeadAxis(0, .8, 33, 160, 1),
      fixedTurn: .8 * step,
      tilt: approachHeadAxis(0, -.32, 33, 160, .39),
      slower: approachHeadAxis(0, .8, 33, 320, 1),
    };
  });
  expect(samples.rest).toBeCloseTo(samples.small, 6);
  expect(samples.turn).toBeGreaterThan(samples.fixedTurn);
  expect(samples.turn).toBeLessThan(.8);
  expect(samples.tilt).toBeGreaterThan(-.32);
  expect(samples.tilt).toBeLessThan(0);
  expect(samples.slower).toBeLessThan(samples.turn);
});
