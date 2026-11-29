import { test, expect } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';

test('manages a goal and keeps marked sandbox alerts out of the default dashboard', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.goto('/streamer/');
  await expect(page.getByRole('tab', { name: 'Dashboard', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'New goal', exact: true }).click();
  const form = page.getByRole('form', { name: 'Create streaming goal' });
  await form.getByLabel('Goal name', { exact: true }).fill('New microphone');
  await form.getByLabel('Target amount', { exact: true }).fill('120');
  await expect(form.getByLabel('Count test alerts toward this goal')).not.toBeChecked();
  await form.getByRole('button', { name: 'Create goal', exact: true }).click();
  const goal = page.getByRole('article', { name: 'Goal New microphone', exact: true });
  await expect(goal.getByRole('progressbar')).toHaveAttribute('value', '0');
  expect(heart.requests.find(item => item.path === '/api/streamer/goals')?.body).toMatchObject({ name: 'New microphone', currency: 'GBP', target_amount: 120, include_test: false });
  await goal.getByRole('button', { name: 'Pause New microphone', exact: true }).click();
  await expect(goal).toContainText('Paused');
  await goal.getByRole('button', { name: 'Resume New microphone', exact: true }).click();
  await expect(goal).toContainText('In progress');
  await page.locator('.sd-sandbox > summary').click();
  await page.getByLabel('From', { exact: true }).fill('Sandbox supporter');
  await page.getByRole('button', { name: 'Trigger test alert', exact: true }).click();
  await expect.poll(() => heart.requests.find(item => item.path === '/api/donations')?.body.is_test).toBe(true);
  await expect(page.locator('.sd-recent-list')).toHaveCount(0);
  await page.getByLabel('Show test alerts', { exact: true }).check();
  await expect(page.locator('.sd-recent-list')).toContainText('Sandbox supporter');
  await expect(page.locator('.sd-recent-list .sd-test-label')).toHaveText('TEST');
  await expect(goal.getByRole('progressbar')).toHaveAttribute('value', '0');
  await goal.getByRole('button', { name: 'Edit New microphone', exact: true }).click();
  await page.getByRole('form', { name: 'Edit streaming goal' }).getByLabel('Target amount').fill('150');
  await page.getByRole('button', { name: 'Save goal', exact: true }).click();
  await expect(goal.getByRole('progressbar')).toHaveAttribute('max', '150');
  await goal.getByRole('button', { name: 'Delete New microphone', exact: true }).click();
  await goal.getByRole('button', { name: 'Delete goal', exact: true }).click();
  await expect(goal).toHaveCount(0);
});

test('previews draft Unicode moderation and preserves it across Streamer tabs before saving', async ({ page }) => {
  const heart = await mockHeart(page);
  const checks: Array<Record<string, unknown>> = [];
  await page.route(`${HEART}/api/moderation/preview`, async route => {
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    const body = route.request().postDataJSON(); checks.push(body);
    const blocked = body.settings.filter_mode === 'reject';
    await route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify({ text: blocked ? body.text : 'Cześć [filtered]!', changed: !blocked, blocked, message: blocked ? 'This message was blocked by your banned words.' : null }) });
  });
  await page.goto('/streamer/?tab=moderation');
  await page.getByRole('textbox', { name: 'Banned words or phrases', exact: true }).fill('spoiler\nzły');
  await page.getByLabel('Special character policy', { exact: true }).selectOption('allow_list');
  await page.getByLabel('Symbols to allow', { exact: true }).fill('.!?🙂');
  await page.getByLabel('Message to check', { exact: true }).fill('Cześć, spoiler! ♥');
  await expect.poll(() => checks.at(-1)?.text).toBe('Cześć, spoiler! ♥');
  await expect(page.locator('.streamer-filter-result')).toContainText('Cześć [filtered]!');
  expect(checks.at(-1)).toMatchObject({ text: 'Cześć, spoiler! ♥', settings: { banned_words: ['spoiler', 'zły'], special_char_mode: 'allow_list', special_characters: '.!?🙂' } });
  await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).click();
  await page.getByRole('tab', { name: 'Moderation', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Banned words or phrases', exact: true })).toHaveValue('spoiler\nzły');
  await expect(page.getByLabel('Symbols to allow', { exact: true })).toHaveValue('.!?🙂');
  await page.getByLabel('When a rule matches', { exact: true }).selectOption('reject');
  await expect(page.locator('.streamer-filter-result')).toContainText('This alert will be blocked');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('complementary',{name:'Save shared alert settings'})).toHaveCount(0);
  expect(heart.requests.find(item => item.path === '/api/live/settings')?.body).toMatchObject({ banned_words: ['spoiler', 'zły'], filter_mode: 'reject', special_char_mode: 'allow_list', special_characters: '.!?🙂' });
});

test('integrates connections with keyboard tab navigation and keeps My Voices as the app home', async ({ page }) => {
  await mockHeart(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'My voices.', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Streamer', exact: true }).click();
  const dashboard = page.getByRole('tab', { name: 'Dashboard', exact: true });
  await expect(dashboard).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('link', { name: 'Stream connections', exact: true })).toHaveCount(0);
  await dashboard.focus(); await dashboard.press('End');
  await expect(page.getByRole('tab', { name: 'Overlay & OBS', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel')).toBeVisible();
  await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).press('Home');
  await expect(dashboard).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.sidebar nav a').first()).toHaveText(/My voices/);
  await page.goto('/connections/');
  await expect(page.getByRole('tab', { name: 'Connections', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'StreamElements', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Streamlabs', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Dashboard', exact: true }).click();
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Dashboard', exact: true })).toHaveAttribute('aria-selected', 'true');
});

test('keeps the dashboard, moderation, and embedded connections usable on mobile', async ({ page }, testInfo) => {
  await mockHeart(page); await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/streamer/');
  await expect(page.getByRole('button', { name: 'New goal', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('streamer-dashboard-mobile.png'), fullPage: true });
  await page.getByRole('tab', { name: 'Moderation', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Banned words or phrases', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('tab', { name: 'Connections', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'StreamElements', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
