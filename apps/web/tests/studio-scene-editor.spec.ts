import { test, expect } from '@playwright/test';
import { decodeStyle, encodeStyle, demoVtt, releaseNotes } from '../src/lib/studio-demo-delivery';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { HEART, mockHeart } from './heart-fixture';
import { planeAt, corners } from '../src/lib/studio-scene-plane';
import { timelineItems, reconcileScenes } from '../src/lib/studio-scene-bridge';
import type { VideoSource } from '../src/lib/studio-video';
import { demoChapters, newDemo, type Step } from '../src/lib/studio-demo';

test('published captions and script follow scenes and exclude private notes and hidden intro', async () => {
  const steps = ['Where?', 'A < B & C'].map((title) => ({ title, seconds: 2 }) as Step);
  const demo = { ...newDemo(), product: 'Tools', intro: false, title: 'Private title', steps };
  expect(releaseNotes(demo)).toContain('Q&A\nWhere?\nA < B & C');
  expect(releaseNotes(demo)).not.toContain('Private');
  expect(demoVtt(demo)).toContain('00:00:02.000 --> 00:00:04.000\nA &lt; B &amp; C');
  const blob = await encodeStyle(demo);
  expect(await blob.text()).not.toContain('Private');
  expect(await decodeStyle(blob)).toMatchObject({ product: 'Tools', transition: 'slide' });
  const dirty = { ...JSON.parse(await blob.text()), image: 'https://example.com/photo.webp' };
  await expect(decodeStyle(new Blob([JSON.stringify(dirty)]))).rejects.toThrow(/style file/);
});

test('a pin disappears on loss of one corner or a folded plane', () => {
  const area = { x: 0.2, y: 0.4, w: 0.2, h: 0.12 };
  const paths = corners(area).map((p) => [{ ...p, time: 0, confidence: 1 }]);
  expect(planeAt({ area, paths }, 0)).toHaveLength(4);
  expect(planeAt({ area, paths }, 2)).toBeNull();
  paths[1][0].confidence = 0.2;
  expect(planeAt({ area, paths }, 0)).toBeNull();
  paths[1][0].confidence = 1;
  [paths[1], paths[2]] = [paths[2], paths[1]];
  expect(planeAt({ area, paths }, 0)).toBeNull();
});
test('chapter labels follow the edited order, intro and closing', () => {
  const steps = ['How to start', 'Done'].map((title) => ({ title, seconds: 5 }) as Step);
  const output = demoChapters({ ...newDemo(), title: 'Setup', steps, closing: 'Try it' });
  expect(output).toContain('00:03 How to start\n00:08 Done\n00:13 Try it');
});

test('timeline copies use the repaired soundtrack and keep masks on the right occurrence', () => {
  const source = { id: 'source', media_url: '/source', name: 'Test' } as VideoSource;
  const cuts = ['a', 'b'].map((key) => ({ start: 20, end: 24, key, title: key }));
  const output = { video_url: '/final', srt_url: null, duration: 8 };
  const finished = timelineItems(source, cuts, output);
  expect(finished.map((r) => [r.asset, r.start, r.end])).toEqual([
    ['/final', 0, 4],
    ['/final', 4, 8],
  ]);
  const items = timelineItems(source, cuts);
  const steps = items.map(
    (it) =>
      ({
        title: it.title,
        occurrence: it.occurrence,
        seconds: 4,
        clip: { asset: it.asset, offset: 20 },
      }) as Step
  );
  expect(reconcileScenes(steps, items.slice().reverse())).toEqual([steps[1], steps[0]]);
  expect(reconcileScenes(steps, finished)).toEqual([null, null]);
  const changed = timelineItems(source, [{ ...cuts[0], start: 21 }]);
  expect(reconcileScenes(steps, changed)).toEqual([null]);
});

test('a real clip can be split, saved, reopened, layered and exported with sound', async ({ page }, info) => {
  test.setTimeout(110_000);
  const exe = process.env.MYMIO_FFMPEG || resolve('../../.runtime/bin/ffmpeg.exe');
  test.skip(!existsSync(exe), 'Set MYMIO_FFMPEG to run the media integration test.');
  const sample = info.outputPath('sample.mp4');
  execFileSync(exe, [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=480x270:rate=30:duration=2',
    '-f',
    'lavfi',
    '-i',
    'sine=duration=2:frequency=440',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    sample,
  ]);
  await mockHeart(page);
  await page.route(HEART + '/api/studio/video/sources', (r) => r.fulfill({ json: { sources: [] } }));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  await page.getByRole('button', { name: 'Product demo', exact: true }).click();
  const d = page.getByRole('dialog', { name: 'Product demo', exact: true });
  const btn = (name: string) => d.getByRole('button', { name, exact: true });
  await d.getByLabel('Choose scene videos').setInputFiles(sample);
  await btn('Split here').click();
  await expect(btn('Step 2')).toHaveAttribute('aria-pressed', 'true');
  await d.getByLabel('Scene text').fill('Everything in time');
  await d.getByText('Footage, B-roll & cameras').click();
  await d.getByLabel('Second view', { exact: true }).setInputFiles(sample);
  await btn('Two-up').click();
  await d.getByRole('combobox', { name: 'Into this scene' }).selectOption('dissolve');
  await btn('Design').click();
  await d.getByText('Brand & typography').click();
  await d.getByRole('combobox', { name: 'Typeface' }).selectOption('serif');
  await btn('Save style').click();
  await d.getByText('Share a style', { exact: true }).click();
  const downloadStyle = page.waitForEvent('download');
  await btn('Download style').click();
  const kit = info.outputPath('test.yap-style.json');
  await (await downloadStyle).saveAs(kit);
  await d.getByRole('combobox', { name: 'Typeface' }).selectOption('mono');
  await d.getByLabel('Import style').setInputFiles(kit);
  await expect(d.getByRole('combobox', { name: 'Typeface' })).toHaveValue('serif');
  await btn('Screens').click();
  await d.getByText(/Named versions/).click();
  await d.getByLabel('Version name').fill('Mix 1');
  await btn('Save version').click();
  await btn('Open version').click();
  await btn('Step 2').click();
  await expect(d.getByLabel('Step caption')).toHaveValue('Everything in time');
  await btn('Scenes').click();
  await expect(btn('Two-up')).toHaveAttribute('aria-pressed', 'true');
  await btn('Export').click();
  await d.getByText('Publishing notes & web captions').click();
  await expect(d.getByRole('textbox', { name: 'Publishing notes' })).toHaveValue(/Everything in time/);
  await btn('Render video').click();
  const download = d.getByRole('link', { name: /Download (MP4|WebM)/ });
  await download.waitFor({ timeout: 65_000 });
  const pending = page.waitForEvent('download');
  await download.click();
  const file = info.outputPath('mix.video');
  await (await pending).saveAs(file);
  const player = d.getByLabel('Review rendered presentation');
  await player.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    await v.play();
    v.pause();
  });
  const frame = page.waitForEvent('download');
  await btn('Save current frame as PNG').click();
  expect((await frame).suggestedFilename()).toMatch(/ms\.png$/);
  const pcm = execFileSync(exe, [
    '-v',
    'error',
    '-i',
    file,
    '-map',
    '0:a:0',
    '-ar',
    '16000',
    '-ac',
    '1',
    '-f',
    's16le',
    '-',
  ]);
  expect(Math.abs(pcm.length / 32000 - 2)).toBeLessThan(0.06);
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
  for (const at of [8000, 24000]) {
    expect(samples.slice(at, at + 1600).some((v) => Math.abs(v) > 500)).toBe(true);
  }
  const pixels = execFileSync(exe, [
    '-v',
    'error',
    '-i',
    file,
    '-vf',
    'scale=60:32',
    '-pix_fmt',
    'gray',
    '-f',
    'rawvideo',
    '-',
  ]);
  expect(pixels.length).toBe(60 * 32 * 60);
  expect(pixels.subarray(0, 1920).equals(pixels.subarray(1920 * 10, 1920 * 11))).toBe(false);
});
