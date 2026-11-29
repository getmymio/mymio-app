import { test, expect } from '@playwright/test';
import { mockHeart, HEART } from './heart-fixture';

test('stops an existing training job and waits for the server to confirm cancellation', async ({ page }) => {
  await mockHeart(page);
  let job = { id: 'training-qa', kind: 'training', status: 'running', progress: 12 as number | null, message: 'Training your voice.', eta_seconds: null, result: null };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  await page.route(`${HEART}/api/jobs`, route => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify([job]) }));
  await page.route(`${HEART}/api/jobs/training-qa/cancel`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    await gate;
    job = { ...job, status: 'cancelled', progress: null, message: 'Training stopped. Your recordings and existing models are kept.' };
    await route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(job) });
  });
  try {
    await page.goto('/training/');
    await expect(page.locator('.topbar .local-pill')).toHaveText('Connected');
    await expect(page.locator('.wizard-steps button').nth(2)).toBeEnabled();
    await page.locator('.wizard-steps button').nth(2).click();
    await page.getByRole('button', { name: 'Stop training', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Stopping training…', exact: true })).toBeDisabled();
    await expect(page.locator('.job-progress progress')).toBeVisible();
    release();
    await expect(page.locator('.job-progress')).toHaveClass(/cancelled/);
    await expect(page.locator('.job-progress strong')).toHaveText('Training stopped');
    await expect(page.locator('.job-progress progress')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Stop training', exact: true })).toHaveCount(0);
  } finally { release(); }
});
