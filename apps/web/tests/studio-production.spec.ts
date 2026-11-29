import { test, expect } from '@playwright/test';
import { mockHeart, offlineHeart } from './heart-fixture';

test('preserves unpunctuated lines and Unicode when splitting a script', async ({ page }) => {
  await offlineHeart(page);
  await page.goto('/studio/');
  await page.getByRole('textbox', { name: 'Script', exact: true }).fill('A line without punctuation\nAnother line without punctuation\nこんにちは世界。This is the last sentence.');
  await page.getByRole('button', { name: /Subtitle blocks/ }).click();
  const rows = page.locator('.subtitle-row');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('A line without punctuation');
  await expect(rows.nth(1)).toContainText('Another line without punctuation');
  await expect(rows.nth(2)).toContainText('こんにちは世界。');
  await page.getByRole('button', { name: 'Script editor', exact: true }).click();
  const emojis = '🌱'.repeat(25);
  await page.getByRole('textbox', { name: 'Script', exact: true }).fill(emojis);
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Project settings',exact:true});
  await settings.getByRole('spinbutton', { name: 'Max. characters' }).fill('20');
  await settings.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button', { name: /Subtitle blocks/ }).click();
  await expect(rows).toHaveCount(2);
  expect(await rows.locator('p').allTextContents()).toEqual(['🌱'.repeat(20), '🌱'.repeat(5)]);
  await expect(page.getByRole('link', { name: /DAW plugin/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Settings', exact: true }).first()).toBeVisible();
});

test('an older synthesis request cannot replace an edited script', async ({ page }) => {
  await mockHeart(page);
  let release!: () => void;
  let finished = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('http://127.0.0.1:8765/api/synthesize', async route => {
    await gate;
    await route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ id: 'old-render', audio_url: '/api/audio/old-render.wav', duration: 1, sample_rate: 24000 }) }).catch(() => {});
    finished = true;
  });
  await page.goto('/studio/');
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeEnabled();
  const request = page.waitForRequest(r => r.url().endsWith('/api/synthesize') && r.method() === 'POST');
  await page.getByRole('button', { name: 'Quick test', exact: true }).click();
  await request;
  await page.getByRole('textbox', { name: 'Script', exact: true }).fill('A completely new script. A second sentence.');
  release();
  await expect.poll(() => finished).toBe(true);
  await expect(page.locator('audio[aria-label="Voiceover playback"]')).not.toHaveAttribute('src', /old-render/);
  await expect(page.getByText('Generated speech', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Compile timeline', exact: true }).click();
  await page.getByRole('tab',{name:'Preview & export',exact:false}).click();
  await expect(page.getByText('Timings from generated speech', { exact: true })).toBeVisible();
  await page.getByRole('tab',{name:'Edit project',exact:true}).click();
  await page.getByRole('button', { name: /Subtitle blocks/ }).click();
  await expect(page.locator('.subtitle-row').first()).toContainText('A completely new script.');
});

test('My Voices input gain changes the recorded PCM while the microphone is running', async ({ page }) => {
  await offlineHeart(page);
  await page.addInitScript(() => {
    // A constant sine stream makes the gain measurement deterministic and never
    // asks for physical microphone access.
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      await context.resume();
      const oscillator = context.createOscillator();
      oscillator.frequency.value = 220;
      const level = context.createGain();
      level.gain.value = 0.1;
      const destination = context.createMediaStreamDestination();
      oscillator.connect(level).connect(destination);
      oscillator.start();
      for (const track of destination.stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => { stop(); oscillator.stop(); void context.close(); };
      }
      return destination.stream;
    };
  });
  await page.goto('/voices/');
  await page.getByRole('button',{name:'Add a voice',exact:true}).click();
  const capture = page.getByRole('region', { name: 'Record or upload a voice', exact: true });
  const slider = capture.getByRole('slider', { name: 'Microphone volume', exact: true });
  await slider.fill('0.2');
  await capture.getByRole('button', { name: 'Record your voice', exact: true }).click();
  await expect(capture.getByRole('button', { name: 'Stop recording', exact: true })).toBeVisible();
  await page.waitForTimeout(650);
  await slider.fill('2');
  await page.waitForTimeout(650);
  await capture.getByRole('button', { name: 'Stop recording', exact: true }).click();
  await expect(capture.locator('.pending-reference-player')).toHaveAttribute('src', /^blob:/);
  const ratio = await capture.locator('.pending-reference-player').evaluate(async element => {
    const bytes = await (await fetch((element as HTMLAudioElement).src)).arrayBuffer();
    const context = new AudioContext();
    const decoded = await context.decodeAudioData(bytes);
    await context.close();
    const samples = decoded.getChannelData(0);
    const rms = (start: number, end: number) => {
      let sum = 0;
      const from = Math.floor(samples.length * start), to = Math.floor(samples.length * end);
      for (let i = from; i < to; i++) sum += samples[i] ** 2;
      return Math.sqrt(sum / (to - from));
    };
    return rms(0.75, 0.9) / rms(0.15, 0.3);
  });
  expect(ratio).toBeGreaterThan(8);
  expect(ratio).toBeLessThan(12);
});
