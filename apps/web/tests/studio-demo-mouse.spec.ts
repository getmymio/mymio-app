import { test, expect } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';
import type { Step } from '../src/lib/studio-demo';
import {
  defaultMouse,
  frameMouse,
  mouseFor,
  mouseEvents,
  recordMousePath,
  sampleMouse,
  splitMouse,
} from '../src/lib/studio-demo-mouse';

test('automatic framing leaves room for edge controls and a drag across opposite corners', () => {
  const target = { x: 0.94, y: 0.19 };
  const close = frameMouse(defaultMouse, target, 1.12);
  expect(close.focus.x + 0.5 / close.zoom).toBeCloseTo(1);
  expect(close.zoom).toBeCloseTo(1.12);
  const path = [{ x: 0.46, y: 0.28, t: 0 }, { x: 0.02, y: 0.96, t: 0.3 }, { ...target, t: 1 }];
  const full = frameMouse({ ...defaultMouse, path, action: 'drag' }, target, 1.12);
  expect(full).toEqual({ focus: { x: 0.5, y: 0.5 }, zoom: 1 });
  const center = frameMouse(defaultMouse, { x: 0.54, y: 0.45 }, 1.12);
  expect(center.focus).toEqual({ x: 0.5, y: 0.5 });
});

test('gestures settle at the hot spot with deterministic curved approaches', () => {
  const target = { x: 0.7, y: 0.4 };
  const mouse = { ...defaultMouse, at: 0.5, from: { x: 0.18, y: 0.4 } };
  const at = (t: number) => sampleMouse(mouse, t, 4, target, 'step-3');
  expect(at(1.55)).toEqual(at(1.55));
  expect(Math.abs(at(1.55).y - 0.4)).toBeGreaterThan(0.01);
  expect(at(1.96)).toMatchObject({ ...target, pressed: 0 });
  expect(at(2.04).pressed).toBeGreaterThan(0.8);
  expect(at(2.09).x).toBe(0.7);
  expect(at(3.3).opacity).toBe(0);
  expect(sampleMouse({ ...mouse, stay: true }, 3.9, 4, target).opacity).toBe(1);
  expect(mouseEvents({ ...mouse, action: 'double' }, 4)).toHaveLength(2);
  expect(mouseEvents({ ...mouse, action: 'hover' }, 4)).toEqual([]);
  const drag = { ...mouse, action: 'drag' as const };
  const [pull] = mouseEvents(drag, 4);
  expect(sampleMouse(drag, pull.down, 4, target)).toMatchObject(mouse.from);
  expect(pull.up).toBe(2);
  expect(sampleMouse(drag, 2, 4, target)).toMatchObject(target);
});

test('recorded gestures keep pauses, compact long paths and avoid duplicating a click when split', () => {
  const line = Array.from({ length: 480 }, (_, i) => ({ x: Math.min(0.7, i / 140), y: 0.42, t: i / 120 }));
  const recording = recordMousePath(line)!;
  expect(recording.path.length).toBeLessThanOrEqual(161);
  expect(recording.path.at(-1)?.t).toBe(1);
  const mouse = { ...defaultMouse, ...recording, at: 0.5 };
  expect(sampleMouse(mouse, 4, 10, recording.target).x).toBeCloseTo(0.7);
  const step = { mouse, seconds: 10, marker: false, pointer: false } as Step;
  const [a, b] = splitMouse(step, 3, 10);
  expect(a.mouse).toBeUndefined();
  expect(mouseEvents(b.mouse!, 7)[0].down).toBeCloseTo(2);
  const [first, last] = splitMouse(step, 6, 10);
  expect(mouseEvents(first.mouse!, 6)[0].down).toBeCloseTo(5);
  expect(last.mouse).toBeUndefined();
  expect(mouseFor({ ...step, layout: 'title' })).toBeUndefined();
  expect(mouseFor({ ...step, marker: false, emphasis: 'off' })).toEqual(mouse);
  expect(
    mouseFor({ ...step, mouse: undefined, marker: true, pointer: true, focus: { x: 0.1, y: 0.3 } })?.cursor
  ).toBe('dark');
});

test('draw a custom path without zooming, preview, switch shots and reopen with click settings', async ({
  page,
}, info) => {
  test.setTimeout(75000);
  await page.setViewportSize({ width: 1366, height: 768 });
  await mockHeart(page);
  await page.route(HEART + '/api/studio/video/sources', (r) => r.fulfill({ json: { sources: [] } }));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  const open = page.getByRole('button', { name: 'Product demo', exact: true });
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Product demo', exact: true });
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const screen = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 1280;
    c.height = 720;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#faf9f5';
    ctx.fillRect(0, 0, 1280, 720);
    ctx.fillStyle = '#253d3c';
    ctx.font = 'bold 45px Segoe UI';
    ctx.fillText('Delivery schedule', 110, 150);
    ctx.fillStyle = '#0b6657';
    ctx.fillRect(726, 460, 320, 92);
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 34px Segoe UI';
    ctx.fillText('Save schedule', 759, 518);
    return c.toDataURL().split(',')[1];
  });
  await dialog
    .getByLabel('Choose demo screenshots')
    .setInputFiles(
      [1, 2].map((i) => ({ name: i + '.png', mimeType: 'image/png', buffer: Buffer.from(screen, 'base64') }))
    );
  await button('Step 1').click();
  await button('Mouse').click();
  await button('Hand').click();
  await button('Draw path').click();
  const canvas = dialog.getByLabel('Presentation preview');
  const b = (await canvas.boundingBox())!;
  await page.mouse.move(b.x + 0.33 * b.width, b.y + 0.29 * b.height);
  await page.mouse.down();
  await page.mouse.move(b.x + 0.57 * b.width, b.y + 0.61 * b.height, { steps: 6 });
  await page.mouse.move(b.x + 0.66 * b.width, b.y + 0.63 * b.height, { steps: 5 });
  await page.mouse.up();
  await expect(dialog.getByText(/Custom target · Recorded path/)).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Gesture' }).selectOption('double');
  await dialog.getByText('Click sound · Off').click();
  await dialog.getByRole('combobox', { name: 'Sound', exact: true }).selectOption('tap');
  await dialog.getByRole('slider', { name: 'Gesture timing' }).fill('0.64');
  await button('Preview gesture').click();
  await expect(button('Stop preview')).toBeVisible();
  await expect(button('Preview gesture')).toBeVisible({ timeout: 10000 });
  await expect(button('Step 1')).toHaveAttribute('aria-pressed', 'true');
  await button('Step 2').click();
  await expect(button('Hand')).toHaveAttribute('aria-pressed', 'false');
  await button('Step 1').click();
  await expect(button('Hand')).toHaveAttribute('aria-pressed', 'true');
  await button('Save draft').click();
  await expect(dialog.getByText(/Project saved in this browser/)).toBeVisible();
  await button('Close dialog').click();
  await open.click();
  await button('Open saved').click();
  await button('Step 1').click();
  await button('Mouse').click();
  await expect(dialog.getByRole('combobox', { name: 'Gesture' })).toHaveValue('double');
  await expect(dialog.getByRole('slider', { name: 'Gesture timing' })).toHaveValue('0.64');
  await expect(dialog.getByText('Click sound · Soft tap')).toBeVisible();
  await expect(dialog.getByText(/Custom target · Recorded path/)).toBeVisible();
  await page.screenshot({ path: info.outputPath('mouse-panel.png') });
  await button('Remove').click();
  await expect(button('Hand')).toHaveAttribute('aria-pressed', 'false');
  await button('Undo scene edit').click();
  await expect(button('Hand')).toHaveAttribute('aria-pressed', 'true');
});
