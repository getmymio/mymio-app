import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { HEART, mockHeart, silentWav } from './heart-fixture';

async function seekableSpeech(page: Page) {
  await page.route(`${HEART}/api/audio/speech-test.wav`, async route => {
    const wav = silentWav(1), range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const headers = { 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' };
    if (range) {
      const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
      await route.fulfill({ status: 206, contentType: 'audio/wav', headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${wav.length}` }, body: wav.subarray(start, end + 1) });
    } else await route.fulfill({ contentType: 'audio/wav', headers, body: wav });
  });
}

test('quick-test estimates use the actual audio extent and remain clearly marked as estimates', async ({ page }) => {
  await mockHeart(page);
  await seekableSpeech(page);
  await page.goto('/studio/');
  await expect(page.getByRole('banner').getByRole('status').filter({hasText:/^Connected$/})).toBeVisible();
  await page.getByRole('textbox', { name: 'Script', exact: true }).fill('The first sentence has enough words to last a while. The final sentence needs a subtitle too.');
  await page.getByRole('button', { name: 'Quick test', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Your quick test is ready' })).toBeVisible();
  await expect(page.getByRole('note')).toContainText('estimated subtitle positions scaled to the recording');
  await page.getByRole('tab',{name:/^Preview & export/}).click();
  await expect(page.locator('.timeline-status')).toHaveText('Estimated timings · compile to align');
  const seek = page.getByRole('slider', { name: 'Timeline position', exact: true });
  await expect(seek).toHaveAttribute('max', '1');
  await expect.poll(() => page.locator('audio[aria-label="Voiceover playback"]').evaluate(element => (element as HTMLAudioElement).duration)).toBe(1);
  await seek.fill('0.9');
  await expect(page.locator('.preview-subtitle')).toHaveText('The final sentence needs a subtitle too.');
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export SRT', exact: true }).click();
  const download = await downloadPromise, srt = await readFile((await download.path())!, 'utf8');
  const spans = [...srt.matchAll(/(\d\d:\d\d:\d\d,\d{3}) --> (\d\d:\d\d:\d\d,\d{3})/g)];
  expect(spans).toHaveLength(2);
  expect(spans[0][1]).toBe('00:00:00,000');
  expect(spans[1][2]).toBe('00:00:01,000');
  await expect(page.getByRole('status').filter({ hasText: 'Exported estimated timings' })).toBeVisible();
});

test('a completed reference upload preserves a replacement recording selected while it was pending', async ({ page }) => {
  await mockHeart(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${HEART}/api/references`, async route => {
    if (route.request().method() === 'POST') await gate;
    await route.fallback();
  });
  await page.goto('/voices/?section=create');
  await expect(page.getByRole('banner').getByRole('status').filter({hasText:/^Connected$/})).toBeVisible();
  const capture = page.getByRole('region', { name: 'Record or upload a voice', exact: true });
  const input = capture.locator('input[type=file][accept=".wav,audio/wav"]');
  await page.getByRole('tab',{name:'Upload WAV',exact:true}).click();
  await expect(capture.getByRole('button', { name: 'Choose WAV file', exact: true })).toBeEnabled();
  await input.setInputFiles({ name: 'first.wav', mimeType: 'audio/wav', buffer: silentWav(1) });
  await capture.getByRole('textbox', { name: 'What does the recording say?' }).fill('The first recording is being saved.');
  const pending = page.waitForRequest(request => request.url() === `${HEART}/api/references` && request.method() === 'POST');
  await capture.getByRole('button', { name: 'Save recording', exact: true }).click();
  await pending;
  try {
    await input.setInputFiles({ name: 'replacement.wav', mimeType: 'audio/wav', buffer: silentWav(2) });
    await expect(capture.getByText('replacement.wav', { exact: true })).toBeVisible();
  } finally { release(); }
  await expect(page.getByRole('status').filter({ hasText: 'Recording saved' })).toBeVisible();
  await expect(capture.getByText('replacement.wav', { exact: true })).toBeVisible();
  await expect(capture.locator('.pending-reference-player')).toBeVisible();
  await expect.poll(() => capture.locator('.pending-reference-player').evaluate(element => (element as HTMLAudioElement).duration)).toBe(2);
  await expect(capture.getByRole('button', { name: 'Save recording', exact: true })).toBeEnabled();
});

test('importing and replacing a real WebM while paused preserves the timeline seek position', async ({ page }) => {
  await mockHeart(page);
  await seekableSpeech(page);
  await page.goto('/studio/');
  await expect(page.getByRole('banner').getByRole('status').filter({hasText:/^Connected$/})).toBeVisible();
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width = 96; canvas.height = 54;
    const context = canvas.getContext('2d')!;
    const stream = canvas.captureStream(15);
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : 'video/webm';
    const recorder = new MediaRecorder(stream, { mimeType }), chunks: Blob[] = [];
    let frame = 0;
    const paint = () => { context.fillStyle = frame++ % 2 ? '#ef957f' : '#9ebe9e'; context.fillRect(0, 0, canvas.width, canvas.height); };
    paint();
    const timer = setInterval(paint, 1000 / 15);
    return new Promise<number[]>((resolve, reject) => {
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = event => { clearInterval(timer); stream.getTracks().forEach(track => track.stop()); reject(new Error(String(event))); };
      recorder.onstop = async () => {
        clearInterval(timer); stream.getTracks().forEach(track => track.stop());
        resolve([...new Uint8Array(await new Blob(chunks, { type: mimeType }).arrayBuffer())]);
      };
      recorder.start();
      setTimeout(() => recorder.stop(), 1600);
    });
  });
  expect(bytes.length).toBeGreaterThan(100);
  await page.getByRole('textbox', { name: 'Script', exact: true }).fill('A short video preview.');
  await page.getByRole('button', { name: 'Quick test', exact: true }).click();
  await expect.poll(() => page.locator('audio[aria-label="Voiceover playback"]').evaluate(element => (element as HTMLAudioElement).duration)).toBe(1);
  await page.getByRole('tab',{name:/^Preview & export/}).click();
  const seek = page.getByRole('slider', { name: 'Timeline position', exact: true });
  await seek.fill('0.6');
  const input = page.locator('input[type=file][accept="video/mp4,video/webm"]');
  await input.setInputFiles({ name: 'preview.webm', mimeType: 'video/webm', buffer: Buffer.from(bytes) });
  const video = page.locator('.preview-stage video');
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeCloseTo(0.6, 2);
  expect(await video.evaluate(element => (element as HTMLVideoElement).paused)).toBe(true);
  await seek.fill('0.85');
  await input.setInputFiles({ name: 'replacement.webm', mimeType: 'video/webm', buffer: Buffer.from(bytes) });
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeCloseTo(0.85, 2);
  expect(await video.evaluate(element => (element as HTMLVideoElement).paused)).toBe(true);
});
