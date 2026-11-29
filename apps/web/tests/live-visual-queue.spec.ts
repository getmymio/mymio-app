import { test, expect } from '@playwright/test';
import { mockHeart } from './heart-fixture';

const donation = (id: string, user: string) => ({ id, user, amount: 10, currency: 'GBP', text: `A message from ${user}.`, profile_id: null, created_at: '2026-11-03T12:00:00Z' });

test('shows a visual-only alert between spoken alerts without losing it or replacing the active donor', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.addInitScript(()=>localStorage.setItem('mymio.live.monitor-muted','false'));
  await page.goto('/live/');
  await expect(page.getByRole('region',{name:'Live alert monitor',exact:true}).getByText('Connected',{exact:true})).toBeVisible();
  await page.locator('.checker-canvas').click();
  const send = (event: unknown) => heart.sockets.forEach(socket => socket.send(JSON.stringify(event)));
  send({ type: 'donation', donation: donation('first', 'First') });
  send({ type: 'donation_audio', id: 'first', audio_url: '/api/audio/speech-test.wav' });
  await expect(page.locator('.overlay-preview-footer')).toContainText('Playing generated voice');
  send({ type: 'donation', donation: donation('visual', 'River') });
  send({ type: 'donation_error', id: 'visual', message: 'Visual alert delivered. No speech profile selected.' });
  send({ type: 'donation', donation: donation('last', 'Last') });
  send({ type: 'donation_audio', id: 'last', audio_url: '/api/audio/speech-test.wav' });
  await expect(page.locator('.overlay-donor')).toContainText('First');
  await expect(page.locator('.overlay-donor')).toContainText('River', { timeout: 4000 });
  await expect(page.locator('.overlay-message')).toContainText('A message from River.');
  await expect(page.locator('.overlay-preview-footer')).toContainText('No speech profile selected.');
  await expect(page.locator('.overlay-donor')).toContainText('Last', { timeout: 7000 });
  await expect(page.locator('.overlay-preview-footer')).toContainText('Alert finished');
});

test('queues consecutive visual-only alerts in a standalone browser source', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  const send = (event: unknown) => heart.sockets.at(-1)!.send(JSON.stringify(event));
  send({ type: 'donation', donation: donation('alpha', 'Alpha') });
  send({ type: 'donation_error', id: 'alpha', message: 'Visual Alpha delivered.' });
  await expect(page.locator('.overlay-donor')).toContainText('Alpha');
  send({ type: 'donation', donation: donation('beta', 'Beta') });
  send({ type: 'donation_error', id: 'beta', message: 'Visual Beta delivered.' });
  await expect(page.locator('.overlay-donor')).toContainText('Alpha');
  await expect(page.locator('.overlay-donor')).toContainText('Beta', { timeout: 7000 });
  await expect(page.locator('.overlay-message')).toContainText('A message from Beta.');
  expect(await page.locator('.overlay-message > span').evaluateAll(elements => elements.every(element => getComputedStyle(element).opacity === '1'))).toBe(true);
});

test('dismisses a failed alert when playback rejects without a media error event', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.addInitScript(() => {
    HTMLMediaElement.prototype.play = function () {
      (window as unknown as { rejectedPlayback: boolean }).rejectedPlayback = true;
      return Promise.reject(new DOMException('Unsupported test playback', 'NotSupportedError'));
    };
  });
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  await page.locator('.obs-overlay').click();
  const send = (event: unknown) => heart.sockets.at(-1)!.send(JSON.stringify(event));
  send({ type: 'donation', donation: donation('failed', 'Unplayable') });
  send({ type: 'donation_audio', id: 'failed', audio_url: '/api/audio/speech-test.wav' });
  await expect.poll(() => page.evaluate(() => (window as unknown as { rejectedPlayback?: boolean }).rejectedPlayback)).toBe(true);
  await expect(page.locator('.overlay-message')).toContainText('A message from Unplayable.');
  await expect(page.locator('.overlay-stage')).toHaveCount(0, { timeout: 7000 });
});
