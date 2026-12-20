import { expect, test } from '@playwright/test';
import { newDemo, type Demo, type Step } from '../src/lib/studio-demo';
import { defaultMouse, mouseEvents, type MouseStyle } from '../src/lib/studio-demo-mouse';
import {
  clickChunk,
  clickClips,
  CLICK_RATE,
  hasClickAudio,
  previewClickAudio,
} from '../src/lib/studio-demo-click-audio';

function project(sound: Partial<MouseStyle> = {}): Demo {
  const step: Step = {
    title: 'Send',
    image: new Blob(),
    seconds: 2,
    hidden: [],
    id: 'send',
    zoom: 1,
    focus: { x: 0.4, y: 0.5 },
    marker: false,
    mouse: { ...defaultMouse, at: 0.5, ...sound },
  };
  return { ...newDemo(), steps: [step] };
}
const peak = (samples: Float32Array) => samples.reduce((p, x) => Math.max(p, Math.abs(x)), 0);

test('automatic, silent and hidden scenes never create click audio', () => {
  const ordinary = project({ sound: 'mouse' });
  const hidden = { ...ordinary.steps[0], layout: 'title' as const };
  const legacy = { ...ordinary.steps[0], mouse: undefined, pointer: true, marker: true };
  for (const demo of [
    project(),
    project({ sound: 'off' }),
    project({ sound: 'mouse', volume: 0 }),
    project({ sound: 'tap', action: 'hover' }),
    { ...ordinary, still: true },
    { ...ordinary, steps: [hidden, legacy] },
  ]) {
    expect(hasClickAudio(demo)).toBe(false);
    expect(clickClips(demo)).toEqual([]);
    previewClickAudio(demo, 0)();
  }
});

test('presses and releases align with visual events across title cards, seeks and the ending', () => {
  for (const action of ['click', 'hold', 'drag', 'double'] as const) {
    const demo = { ...project({ action, sound: 'mouse' }), title: 'Welcome', closing: 'Done' };
    const expected = mouseEvents(demo.steps[0].mouse!, 2).flatMap(({ down, up }) =>
      [down, up].map((t) => Math.round((3.5 + t) * CLICK_RATE))
    );
    expect(hasClickAudio(demo)).toBe(true);
    expect(clickClips(demo).map((c) => c.start)).toEqual(expected);
    expect(clickClips(demo, 0, 3.5)).toEqual([]);
    expect(clickClips(demo, 5.5)).toEqual([]);
    expect(clickClips(demo, expected[1] / CLICK_RATE).map((c) => c.start)).toEqual(expected.slice(1));
  }
});

test('clicks are deterministic, quiet, adjustable and less sharp on release', () => {
  const mouse = project({ sound: 'mouse' });
  const [down, up] = clickClips(mouse);
  const [tap] = clickClips(project({ sound: 'tap' }));
  expect(down.samples).toEqual(clickClips(mouse)[0].samples);
  expect(peak(down.samples)).toBeCloseTo(0.105, 5);
  expect(peak(up.samples)).toBeLessThan(peak(down.samples));
  expect(peak(tap.samples)).toBeGreaterThan(0.04);
  expect(peak(tap.samples)).toBeLessThan(peak(down.samples));
  expect(peak(clickClips(project({ sound: 'mouse', volume: 0.7 }))[0].samples)).toBeCloseTo(
    peak(down.samples) * 2,
    5
  );
  expect(peak(clickClips(project({ sound: 'mouse', volume: 2 }))[0].samples)).toBeCloseTo(0.3, 5);
});

test('a contact crossing an encoder block keeps its tail without replaying the onset', () => {
  const clips = clickClips(project({ sound: 'mouse', at: 0.495 }));
  const boundary = CLICK_RATE;
  const a = clickChunk(clips, boundary - 700, boundary)!;
  const b = clickChunk(clips, boundary, boundary + 700)!;
  expect(peak(a)).toBeGreaterThan(0);
  expect(peak(b)).toBeGreaterThan(0);
  expect(Float32Array.from([...a, ...b])).toEqual(clickChunk(clips, boundary - 700, boundary + 700));
  expect(clickChunk(clips, 0, boundary / 2)).toBeUndefined();
  const [short] = clickClips(project({ sound: 'tap', at: 0.495 }), 0, 1);
  expect(short.samples.at(-1)).toBeCloseTo(0, 9);
  expect(short.start + short.samples.length).toBe(boundary);
});

test('previewing after a seek schedules just future sounds and releases its output on pause', () => {
  const starts: number[] = [];
  let closed = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  class Output {
    currentTime = 2;
    createBuffer(channels: number, length: number, rate: number) {
      expect([channels, rate]).toEqual([1, CLICK_RATE]);
      return { getChannelData: () => new Float32Array(length) };
    }
    createBufferSource() {
      return { start: (at: number) => starts.push(at), connect() {} };
    }
    async close() {
      closed++;
    }
  }
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: Output });
  try {
    const stop = previewClickAudio(project({ sound: 'mouse', action: 'double' }), 1.04, 1.12);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toBeCloseTo(2.037, 5);
    stop();
    stop();
    expect(closed).toBe(1);
  } finally {
    if (original) Object.defineProperty(globalThis, 'AudioContext', original);
    else Reflect.deleteProperty(globalThis, 'AudioContext');
  }
});
