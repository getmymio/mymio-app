import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { appearance, mockHeart, silentWav } from './heart-fixture';

function toneWav(seconds = 4) {
  const wav = silentWav(seconds);
  for (let index = 0; index < (wav.length - 44) / 2; index++) wav.writeInt16LE(Math.round(Math.sin(index * 2 * Math.PI * 440 / 24_000) * 12_000), 44 + index * 2);
  return wav;
}
const donation = (id: string, text = 'These are spoken words.') => ({ id, user: id, text, amount: 12.5, profile_id: 'voice-1', created_at: '2026-11-03T12:00:00Z' });
async function nativeValue(page: Page, label: string, value: string) {
  await page.getByLabel(label, { exact: true }).evaluate((element, next) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, next);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}
async function connect(page: Page) {
  const heart = await mockHeart(page);
  await page.addInitScript(()=>localStorage.setItem('mymio.live.monitor-muted','false'));
  await page.route('http://127.0.0.1:8765/api/audio/reactive-tone.wav', route => route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'audio/wav', body: toneWav() }));
  await page.goto('/streamer/');
  await expect(page.getByText('Alert feed connected', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).click();
  await page.locator('.checker-canvas').click({position:{x:3,y:3}});
  return { ...heart, send: (value: unknown) => heart.sockets.at(-1)!.send(JSON.stringify(value)) };
}

test('saves independent overlay geometry and routes a style preset with a voice rule', async ({ page }, testInfo) => {
  const heart = await mockHeart(page);
  heart.profiles.push({ id: 'voice-1', name: 'Supporter voice', reference_id: 'ref-test', checkpoint_id: 'omnivoice', speed: 1 });
  await page.goto('/streamer/');
  await expect(page.getByText('Alert feed connected', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).click();
  await page.getByText('Size and position', {exact:true}).click();
  await page.getByLabel('Width (px)', { exact: true }).fill('480');
  await page.getByLabel('Height (px)', { exact: true }).fill('300');
  await page.getByText('Caption style', {exact:true}).click();
  await page.getByLabel('Font family', { exact: true }).selectOption('mono');
  await page.getByLabel('Text size', { exact: true }).fill('30');
  await nativeValue(page, 'Horizontal position (%)', '100');
  await nativeValue(page, 'Vertical position (%)', '0');
  await page.getByText('Background, image and border', {exact:true}).click();
  await nativeValue(page, 'Background color', '#123456');
  await nativeValue(page, 'Background opacity', '0.5');
  const sourceCard = page.getByRole('region', { name: 'OBS browser source', exact: true });
  await expect(sourceCard.getByText('Unsaved draft', { exact: true })).toBeVisible();
  await page.getByText('HTML file and embed code', {exact:true}).click();
  await expect(sourceCard.getByRole('textbox', { name: 'Overlay HTML CSS and JavaScript' })).toHaveValue(/480 x 300px/);
  await expect(page.locator('.overlay-message')).toHaveCSS('font-size', '30px');
  expect(heart.requests.filter(request => request.path === '/api/live/appearance')).toHaveLength(0);
  await page.getByText('Save or manage style presets', {exact:true}).click();
  await page.getByLabel('Preset name', { exact: true }).fill('Cyber supporters');
  await page.getByRole('button', { name: 'Save current style as preset', exact: true }).click();
  await page.getByRole('tab', { name: 'Voice Rules', exact: true }).click();
  await page.getByLabel('Default overlay style', { exact: true }).selectOption({ label: 'Cyber supporters' });
  await page.getByRole('button', { name: 'Add rule', exact: true }).click();
  await page.getByLabel('Minimum amount', { exact: true }).fill('25');
  await page.getByRole('group', { name: 'Voice rule 1' }).getByLabel('Voice', { exact: true }).selectOption('voice-1');
  await page.getByLabel('Overlay style', { exact: true }).selectOption({ label: 'Cyber supporters' });
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Streamer changes saved' })).toBeVisible();
  const saved = heart.requests.find(request => request.path === '/api/live/appearance')!.body;
  expect(saved).toMatchObject({ width: 480, height: 300, font_family: 'mono', font_size: 30, position_x: 100, position_y: 0, background_color: '#123456', background_opacity: 0.5 });
  const settings = heart.requests.find(request => request.path === '/api/live/settings')!.body;
  const presets = settings.appearances as Array<{ id: string; name: string }>;
  expect(presets[0].name).toBe('Cyber supporters');
  expect(settings.default_appearance_id).toBe(presets[0].id);
  expect(settings.rules).toEqual([expect.objectContaining({ min_amount: 25, profile_id: 'voice-1', appearance_id: presets[0].id })]);
  await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).click();
  await expect(sourceCard.getByText('Design saved', { exact: true })).toBeVisible();
  await page.getByText('HTML file and embed code', {exact:true}).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download HTML wrapper', exact: true }).click();
  const download = await downloadPromise, wrapper = await readFile((await download.path())!, 'utf8');
  expect(download.suggestedFilename()).toBe('mymio-overlay.html');
  expect(wrapper).toContain('src="http://127.0.0.1:8765/overlay/"');
  expect(wrapper).toContain('480 x 300px');
  expect(wrapper).not.toContain('mymio:overlay-design');
  expect(wrapper).toContain('allow="autoplay" title="Mymio Live overlay"');
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  heart.sockets.at(-1)!.send(JSON.stringify({ type: 'donation', donation: { ...donation('Supporter'), currency: 'EUR', appearance: { ...saved, typography: 'matrix' } } }));
  await expect(page.locator('.overlay-stage')).toHaveClass(/text-matrix/);
  await expect(page.locator('.overlay-donor')).toContainText('€12.50');
  await expect.poll(async () => Math.round((await page.locator('.overlay-positioned').boundingBox())!.x)).toBe(1440);
  const bounds = (await page.locator('.overlay-positioned').boundingBox())!;
  expect(bounds.width).toBe(480); expect(bounds.height).toBe(300); expect(bounds.y).toBe(0);
  expect(await page.locator('.overlay-message').evaluate(element => getComputedStyle(element).fontFamily)).toContain('Consolas');
  expect(await page.locator('.overlay-stage').evaluate(element => getComputedStyle(element).backgroundColor)).toContain('18, 52, 86');
  await page.locator('.overlay-stage').evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  await page.screenshot({ path: testInfo.outputPath('overlay-positioned-preset.png') });
});

test('drops one or two custom images and switches two-state assets with actual audio amplitude', async ({ page }) => {
  const heart = await connect(page);
  await page.getByText('Upload your own avatar', {exact:true}).click();
  const drop = async (colors: string[]) => page.evaluate(async colors => {
    const transfer = new DataTransfer(), sources: string[] = [];
    for (const [index, color] of colors.entries()) {
      const canvas = document.createElement('canvas'); canvas.width = 8; canvas.height = 8;
      const context = canvas.getContext('2d')!; context.fillStyle = color; context.fillRect(0, 0, 8, 8);
      sources.push(canvas.toDataURL());
      const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
      transfer.items.add(new File([blob], index ? 'talking.png' : 'idle.png', { type: 'image/png' }));
    }
    document.querySelector('.asset-dropzone')!.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
    return sources;
  }, colors);
  await drop(['#cc7755']);
  await expect(page.getByRole('img', { name: 'Custom reactive avatar', exact: true })).toHaveAttribute('data-asset-mode', 'single-image');
  await expect(page.getByText('One image responds through movement and glow, without mouth animation.')).toBeVisible();
  const sources = await drop(['#cc7755', '#55bbdd']);
  await expect(page.locator('.asset-states figure')).toHaveCount(2);
  const image = page.getByRole('img', { name: 'Custom reactive avatar', exact: true });
  await expect(image).toHaveAttribute('src', sources[0]);
  heart.send({ type: 'donation', donation: donation('Custom') });
  heart.send({ type: 'donation_audio', id: 'Custom', audio_url: '/api/audio/reactive-tone.wav' });
  await expect(image).toHaveAttribute('data-state', 'talking');
  await expect(image).toHaveAttribute('src', sources[1]);
  await expect(image).toHaveAttribute('data-state', 'idle', { timeout: 8000 });
  await expect(image).toHaveAttribute('src', sources[0]);
});

test('renders live FFT frequency data and resizes its canvas with the preview', async ({ page }) => {
  const heart = await connect(page);
  await page.getByRole('button', { name: 'Frequency spectrum', exact: true }).click();
  const canvas = page.getByRole('img', { name: 'FFT frequency spectrum, at rest', exact: true });
  const atRest = await canvas.evaluate(element => (element as HTMLCanvasElement).toDataURL());
  const firstWidth = await canvas.evaluate(element => (element as HTMLCanvasElement).width);
  heart.send({ type: 'donation', donation: donation('Spectrum') });
  heart.send({ type: 'donation_audio', id: 'Spectrum', audio_url: '/api/audio/reactive-tone.wav' });
  const live = page.getByRole('img', { name: 'FFT frequency spectrum, live audio', exact: true });
  await expect(live).toBeVisible();
  await expect.poll(() => live.evaluate(element => (element as HTMLCanvasElement).toDataURL())).not.toBe(atRest);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => live.evaluate(element => (element as HTMLCanvasElement).width)).not.toBe(firstWidth);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('maps premium typography to audio bands and disables motion when requested', async ({ page }) => {
  const heart = await connect(page);
  await page.getByText('Caption style', {exact:true}).click();
  await page.getByRole('button', { name: /Neon cyber glow/ }).click();
  await expect(page.locator('.neon-character').first()).toBeVisible();
  heart.send({ type: 'donation', donation: donation('Type') });
  heart.send({ type: 'donation_audio', id: 'Type', audio_url: '/api/audio/reactive-tone.wav' });
  await expect(page.locator('.overlay-preview-footer')).toContainText('Playing generated voice');
  await expect.poll(() => page.locator('.neon-character').evaluateAll(elements => elements.some(element => parseFloat(getComputedStyle(element).filter.slice('hue-rotate('.length))>0))).toBe(true);
  await page.getByRole('button', { name: /Comic pop/ }).click();
  await expect.poll(() => page.locator('.overlay-word').first().evaluate(element => new DOMMatrix(getComputedStyle(element).transform).m42)).not.toBe(0);
  await page.getByRole('button', { name: /Glitch matrix/ }).click();
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-glitching/);
  await page.getByText('Text and alert animations', {exact:true}).click();
  await page.getByLabel('Motion preference', { exact: true }).selectOption('reduced');
  await expect(page.locator('.overlay-stage')).toHaveAttribute('data-motion', 'reduced');
  await expect(page.locator('.overlay-stage')).not.toHaveClass(/is-glitching/);
  await page.getByLabel('Motion preference', { exact: true }).selectOption('system');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('.overlay-stage')).toHaveAttribute('data-motion', 'reduced');
  await page.getByLabel('Motion preference', { exact: true }).selectOption('full');
  await expect(page.locator('.overlay-stage')).toHaveAttribute('data-motion', 'full');
});

test('reveals kinetic words using supplied audio timestamps and labels approximate fallback', async ({ page }) => {
  const heart = await connect(page);
  heart.send({ type: 'donation', donation: donation('Aligned', 'One two three four') });
  heart.send({ type: 'donation_audio', id: 'Aligned', audio_url: '/api/audio/reactive-tone.wav', duration: 4, word_timing: 'audio', words: [{ word: 'One', start: 0, end: 0.6 }, { word: 'two', start: 1.3, end: 1.8 }, { word: 'three', start: 2.4, end: 2.9 }, { word: 'four', start: 3.2, end: 3.9 }] });
  await expect(page.locator('.overlay-stage')).toHaveAttribute('data-timing', 'aligned');
  await expect(page.locator('.overlay-word').nth(2)).toHaveAttribute('data-revealed', 'false');
  await expect(page.locator('.overlay-word').nth(2)).toHaveAttribute('data-revealed', 'true', { timeout: 6000 });
  await expect(page.locator('.overlay-preview').getByRole('note')).toContainText('uses audio alignment');
  await expect(page.locator('.overlay-preview-footer')).toContainText('Alert finished');
  heart.send({ type: 'donation', donation: donation('Approximate') });
  heart.send({ type: 'donation_audio', id: 'Approximate', audio_url: '/api/audio/reactive-tone.wav', words: [{ word: 'Incomplete', start: 0, end: 1 }] });
  await expect(page.locator('.overlay-stage')).toHaveAttribute('data-timing', 'approximate');
  await expect(page.locator('.overlay-preview').getByRole('note')).toContainText('approximately');
});
