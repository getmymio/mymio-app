import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { offlineHeart } from './heart-fixture';

test.describe('Studio and Live with Heart offline', () => {
  test.beforeEach(async ({ page }) => { await offlineHeart(page); });

  test('parses punctuation and line breaks and exports estimated SRT', async ({ page }, testInfo) => {
    await page.goto('/studio/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Studio');
    await expect(page.getByRole('status').filter({hasText:/^Offline$/})).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toHaveValue(/Every great story/);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('mymio-draft') !== null)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('studio-desktop-initial.png'), fullPage: true });
    await page.getByRole('button', { name: /Subtitle blocks/ }).click();
    await expect(page.locator('.subtitle-row')).toHaveCount(5);
    await page.getByRole('button',{name:'Project settings',exact:true}).click();
    const settings=page.getByRole('dialog',{name:'Project settings',exact:true});
    await settings.getByRole('combobox', { name: 'Split script by' }).selectOption('lines');
    await settings.getByRole('button',{name:'Done',exact:true}).click();
    await expect(page.locator('.subtitle-row')).toHaveCount(4);
    await page.getByRole('button', { name: 'Script editor' }).click();
    await page.getByRole('textbox', { name: 'Script', exact: true }).fill('Hello world.\nA second line.');
    await page.getByRole('textbox', { name: 'Project name' }).fill('My test story');
    await page.getByRole('tab',{name:'Preview & export',exact:true}).click();
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export SRT', exact: true }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('My test story.srt');
    const text = await readFile((await download.path())!, 'utf8');
    expect(text).toContain('1\n00:00:00,000 --> 00:00:01,000\nHello world.');
    expect(text).toContain('2\n00:00:01,000 --> 00:00:02,000\nA second line.');
    await expect(page.getByRole('status').filter({ hasText: 'Exported estimated timings' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('studio-desktop.png'), fullPage: true });
  });

  test('keeps drafts across reload and explains the missing reference', async ({ page }) => {
    await page.goto('/studio/');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('mymio-draft') !== null)).toBe(true);
    await page.getByRole('textbox', { name: 'Script', exact: true }).fill('My locally saved draft.');
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('mymio-draft') || '{}').script)).toBe('My locally saved draft.');
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toHaveValue('My locally saved draft.');
    await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeDisabled();
    const requirements = page.getByRole('region', { name: 'Speech generation requirements', exact: true });
    await expect(requirements).toContainText('Record your voice or upload a WAV before generating.');
    await expect(requirements.getByRole('link', { name: 'Create a voice', exact: true })).toHaveAttribute('href', '/voices/#your-voice');
    await page.getByRole('tab',{name:'Preview & export',exact:true}).click();
    await expect(page.getByRole('button', { name: 'Export SRT', exact: true })).toBeEnabled();
    await page.getByRole('tab',{name:'Edit project',exact:true}).click();
    await page.getByRole('button', { name: 'New project', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toHaveValue('My locally saved draft.');
    await page.getByRole('region', { name: 'Confirm replacing this project', exact: true }).getByRole('button', { name: 'Start blank project', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toBeEmpty();
    await expect(page.getByRole('textbox', { name: 'Project name' })).toHaveValue('Untitled project');
  });

  test('filters avatars, selects styling, and accepts one or two custom states', async ({ page }, testInfo) => {
    await page.goto('/studio/');
    await page.getByRole('link', { name: 'Streamer', exact: true }).click();
    await expect(page).toHaveURL(/\/streamer\/$/);
    await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).click();
    await page.getByRole('button',{name:'Choose overlay avatar'}).click();
    await expect(page.locator('.overlay-avatar-card')).toHaveCount(17);
    await page.screenshot({ path: testInfo.outputPath('live-desktop-final.png'), fullPage: true });
    await page.getByRole('button', { name: 'Fantasy', exact: true }).click();
    await expect(page.locator('.overlay-avatar-card')).toHaveCount(4);
    await page.getByTitle('Neon Dragon', { exact: true }).click();
    await expect(page.locator('.checker-canvas').getByRole('img', { name: 'Neon Dragon, idle' })).toBeVisible();
    await page.getByText('Caption style', {exact:true}).click();
    await page.getByRole('button', { name: /Neon cyber glow/ }).click();
    await expect(page.locator('.overlay-stage')).toHaveClass(/text-neon/);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV1sAAAAASUVORK5CYII=', 'base64');
    const fileInput = page.getByRole('group',{name:'Custom avatar drop zone'}).locator('input[type=file]');
    await page.getByText('Upload your own avatar', {exact:true}).click();
    await fileInput.setInputFiles({ name: 'idle.png', mimeType: 'image/png', buffer: png });
    await expect(page.getByRole('status').filter({ hasText: 'Single image added' })).toBeVisible();
    await expect(page.getByRole('img', { name: 'Custom reactive avatar' })).toBeVisible();
    await fileInput.setInputFiles([{ name: 'idle.png', mimeType: 'image/png', buffer: png }, { name: 'talking.png', mimeType: 'image/png', buffer: png }]);
    await expect(page.getByRole('status').filter({ hasText: 'Two states added' })).toBeVisible();
    await page.getByRole('tab', { name: 'Dashboard', exact: true }).click();
    await page.locator('summary').filter({ hasText: 'Send a test alert' }).click();
    await expect(page.getByRole('button', { name: 'Trigger test alert', exact: true })).toBeDisabled();
    await expect(page.getByText('Start Heart to send your test.', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).click();
    await page.getByText('Upload your own avatar', {exact:true}).click();
    await page.getByRole('button', { name: /Remove custom assets/ }).click();
    await expect(page.getByRole('img', { name: 'Custom reactive avatar' })).toHaveCount(0);
  });

  test('shows honest empty voice and model states without Heart', async ({ page }) => {
    await page.goto('/voices/');
    await expect(page.getByRole('status').filter({hasText:'Your voice library is unavailable.'})).toBeVisible();
    await page.getByRole('link',{name:'Prepare a recording',exact:true}).click();
    await expect(page.getByRole('button', { name: 'Save voice profile' })).toBeDisabled();
    await page.getByRole('link', { name: 'Voice models & training', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your speech models are waiting' })).toBeVisible();
    await expect(page.getByText('Start Mymio Heart to browse downloadable models.')).toBeVisible();
    await page.getByRole('button',{name:'Add model',exact:true}).click();
    await page.getByRole('textbox', { name: 'Hugging Face link', exact: true }).fill('https://huggingface.co/k2-fsa/OmniVoice');
    await expect(page.getByRole('button', { name: 'Find model weights', exact: true })).toBeDisabled();
    await expect(page.getByRole('textbox', { name: 'Hugging Face link', exact: true })).toHaveValue('https://huggingface.co/k2-fsa/OmniVoice');
  });

  test('keeps Studio and Live usable on a narrow screen', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/studio/');
    await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('mymio-draft') !== null)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('studio-mobile.png'), fullPage: true });
    await page.getByRole('textbox', { name: 'Script', exact: true }).fill('A voice on a smaller screen.');
    await page.getByRole('link', { name: 'Streamer', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Streamer');
    await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('live-mobile.png'), fullPage: true });
    await page.getByRole('button', { name: 'More tools and settings', exact: true }).click();
    await page.getByRole('link', { name: 'Voice models & training', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your speech models are waiting' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('models-mobile.png'), fullPage: true });
    await page.getByRole('tab', { name: 'Fine-tuning',exact:true }).click();
    await expect(page.getByRole('heading', { name: 'Build your voice dataset', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('training-mobile.png'), fullPage: true });
  });
});
