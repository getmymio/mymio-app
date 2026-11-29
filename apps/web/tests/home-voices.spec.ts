import { test, expect } from '@playwright/test';
import { mockHeart, offlineHeart } from './heart-fixture';

test('opens My voices as the default landing page and first navigation destination', async ({ page }, testInfo) => {
  await mockHeart(page);
  await page.goto('/');
  await expect(page.getByRole('status').filter({hasText:/^Connected$/})).toBeVisible();
  await expect(page.locator('.sidebar nav a').first()).toHaveText(/My voices/i);
  await expect(page.locator('.sidebar nav a').first()).toHaveAttribute('href', '/voices/');
  await expect(page.locator('.sidebar nav a.active')).toHaveText(/My voices/i);
  await expect(page.getByRole('list',{name:'Create your first voice'})).toBeVisible();
  await page.getByRole('link',{name:'Choose a voice source'}).click();
  const capture = page.getByRole('region', { name: 'Record or upload a voice', exact: true });
  await expect(capture.getByRole('heading', { name: 'Add a voice recording', exact: true })).toBeVisible();
  await expect(capture.getByRole('button', { name: 'Record your voice', exact: true })).toBeVisible();
  await page.getByRole('tab',{name:'Upload WAV',exact:true}).click();
  await expect(capture.getByRole('button', { name: 'Choose WAV file', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Create a voice profile', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('my-voices-landing.png'), fullPage: true });
});

test('keeps recording and upload in My voices while Studio selects saved references', async ({ page }) => {
  await mockHeart(page);
  await page.goto('/studio/');
  await expect(page.getByRole('status').filter({hasText:/^Connected$/})).toBeVisible();
  await expect(page.getByRole('region', { name: 'Record or upload a voice', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Record your voice', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Choose WAV file', exact: true })).toHaveCount(0);
  await expect(page.locator('input[type=file][accept=".wav,audio/wav"]')).toHaveCount(0);
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Project settings'}).getByRole('combobox', { name: 'VOICE REFERENCE', exact: true })).toHaveValue('ref-test');
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: 'Record or upload in My Voices', exact: true }).click();
  await expect(page).toHaveURL(/\/voices\/$/);
  await page.getByRole('link',{name:'Choose a voice source'}).click();
  await expect(page.getByRole('region', { name: 'Record or upload a voice', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record your voice', exact: true })).toBeEnabled();
});

test('keeps the My voices landing usable on a narrow screen with Heart offline', async ({ page }, testInfo) => {
  await offlineHeart(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('status').filter({hasText:/^Offline$/})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Your voice collection starts here'})).toHaveCount(0);
  await page.getByRole('link',{name:'Prepare a recording'}).click();
  await expect(page.getByRole('region', { name: 'Record or upload a voice', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record your voice', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Save voice profile', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('my-voices-mobile-offline.png'), fullPage: true });
});
