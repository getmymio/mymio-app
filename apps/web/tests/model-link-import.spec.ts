import { test, expect, type Page } from '@playwright/test';
import { HEART } from './heart-fixture';
import { catalogWeight, mockModelCatalog } from './model-hub-fixture';
import type { Job } from '../src/lib/api';

const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
async function sourceRoutes(page: Page, jobs: Job[]) {
  const control = { error: '', statusError: '', requests: [] as string[], architectures: [] as Array<string | undefined> };
  await page.route(`${HEART}/api/catalog/from-link`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    control.requests.push(route.request().postDataJSON().url);
    control.architectures.push(route.request().postDataJSON().architecture);
    if (control.error) { await route.fulfill({ status: 422, headers, json: { detail: control.error } }); return; }
    const job: Job = { id: `link-${control.requests.length}`, kind: 'catalog:link', status: 'queued', progress: 0, eta_seconds: null, message: 'Inspecting pinned source files and model configuration.', result: null };
    jobs.push(job);
    await route.fulfill({ status: 202, headers, json: job });
  });
  await page.route(`${HEART}/api/jobs/link-*`, async route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    await route.fulfill({ status: control.statusError ? 503 : 200, headers, json: control.statusError ? { detail: control.statusError } : jobs.find(job => job.id === id) });
  });
  return control;
}

test('inspects an exact Hugging Face link and downloads only the variant explicitly chosen afterward', async ({ page }, testInfo) => {
  const heart = await mockModelCatalog(page), source = await sourceRoutes(page, heart.jobs);
  await page.goto('/models/?language=French');
  const hub = page.getByRole('region', { name: 'Language and model catalog', exact: true });
  const intake = hub.getByRole('region', { name: 'Add an OmniVoice repository', exact: true });
  const url = 'https://huggingface.co/community/OmniVoice-Polish/blob/main/model.safetensors';
  await intake.getByRole('textbox', { name: 'Hugging Face link', exact: true }).fill(url);
  expect(source.requests).toEqual([]);
  expect(heart.downloads).toEqual([]);
  await intake.getByRole('button', { name: 'Find model weights', exact: true }).click();
  await expect.poll(() => source.requests).toEqual([url]);
  await expect(intake.getByRole('progressbar')).toHaveAttribute('value', '0');
  Object.assign(heart.jobs[0], { status: 'running', progress: 42, message: 'Checking the matching vocabulary.' });
  await expect(intake.getByRole('progressbar')).toHaveAttribute('value', '42');
  const repo = 'community/OmniVoice-Polish';
  heart.catalog.models.push(catalogWeight('marek-1m', 'Marek Polish 1m', 'Polish', 'pl', { repo, filename: 'checkpoint/model.safetensors' }), ...Array.from({ length: 16 }, (_, index) => catalogWeight(`marek-other-${index}`, `Marek alternative ${index}`, 'Polish', 'pl', { repo })), catalogWeight('marek-850k', 'Marek Polish 850k', 'Polish', 'pl', { repo, filename: 'model.safetensors' }));
  Object.assign(heart.jobs[0], { status: 'complete', progress: 100, message: 'Source checks finished. No model weights downloaded.', result: { repo, model_ids: heart.catalog.models.filter(model => model.repo === repo).map(model => model.id), focused_ids: ['marek-850k'], remaining: 0, weight_downloads: 0 } });
  await expect(intake).toContainText('18 weight variants added to the library');
  await expect(hub.getByRole('searchbox', { name: 'Search models and repositories', exact: true })).toHaveValue(repo);
  await expect(hub.locator('.catalog-variant')).toHaveCount(12);
  await expect(hub.locator('.catalog-variant').first()).toContainText('Weight from your Hugging Face link');
  await expect(hub.locator('.catalog-variant').first()).toHaveAttribute('aria-label', 'Weight Marek Polish 850k');
  await expect(hub.locator('.catalog-result-count')).toBeFocused();
  expect(heart.downloads).toEqual([]);
  await hub.getByRole('article', { name: 'Weight Marek Polish 850k', exact: true }).getByRole('button', { name: 'Download model', exact: true }).click();
  await expect.poll(() => heart.downloads).toEqual(['marek-850k']);
  await page.screenshot({ path: testInfo.outputPath('hugging-face-link-variants.png'), fullPage: true });
});

test('keeps the pasted link and current library after validation or source-check failures', async ({ page }) => {
  const heart = await mockModelCatalog(page), source = await sourceRoutes(page, heart.jobs);
  source.error = 'Paste a Hugging Face repository or weight-file URL.';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/models/?language=French');
  const hub = page.getByRole('region', { name: 'Language and model catalog', exact: true });
  const intake = hub.getByRole('region', { name: 'Add an OmniVoice repository', exact: true });
  const field = intake.getByRole('textbox', { name: 'Hugging Face link', exact: true });
  await field.fill('https://example.com/not-hugging-face');
  await intake.getByRole('button', { name: 'Find model weights', exact: true }).click();
  await expect(intake.getByRole('alert')).toContainText('Paste a Hugging Face');
  await expect(field).toHaveValue('https://example.com/not-hugging-face');
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(hub.locator('.catalog-variant')).toHaveCount(2);
  source.error = '';
  await field.fill('https://huggingface.co/creator/unavailable');
  await intake.getByRole('button', { name: 'Retry source check', exact: true }).click();
  await expect.poll(() => heart.jobs.length).toBe(1);
  Object.assign(heart.jobs[0], { status: 'failed', progress: 10, message: 'The repository is private or no longer available. Check the model link.' });
  await expect(intake).toContainText('Source check could not finish');
  await expect(field).toBeEnabled();
  await expect(field).toHaveValue('https://huggingface.co/creator/unavailable');
  await expect(hub.locator('.catalog-variant')).toHaveCount(2);
  expect(heart.downloads).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('restores a running source check and recovers status polling without repeating the submission', async ({ page }) => {
  const heart = await mockModelCatalog(page), source = await sourceRoutes(page, heart.jobs);
  heart.jobs.push({ id: 'link-restored', kind: 'catalog:link', status: 'running', progress: 30, eta_seconds: null, message: 'Checking the source vocabulary.', result: null, source_url: 'https://huggingface.co/creator/restored' });
  source.statusError = 'The task status is temporarily unavailable.';
  await page.goto('/models/');
  const intake = page.getByRole('region', { name: 'Add an OmniVoice repository', exact: true });
  await expect(intake.getByRole('progressbar')).toHaveAttribute('value', '30');
  await expect(intake.getByRole('textbox', { name: 'Hugging Face link', exact: true })).toHaveValue('https://huggingface.co/creator/restored');
  await expect(intake.getByRole('alert')).toContainText('Your link and task are kept.');
  source.statusError = '';
  Object.assign(heart.jobs[0], { status: 'failed', message: 'The source has no supported .pt or .safetensors weight.' });
  await intake.getByRole('button', { name: 'Check task status', exact: true }).click();
  await expect(intake).toContainText('The source has no supported');
  await expect(intake.getByRole('progressbar')).toHaveCount(0);
  await intake.getByRole('textbox', { name: 'Hugging Face link', exact: true }).fill('');
  await expect(intake.getByRole('textbox', { name: 'Hugging Face link', exact: true })).toHaveValue('');
  expect(source.requests).toEqual([]);
  expect(heart.downloads).toEqual([]);
});

test('does not offer guessed architecture settings for a complete OmniVoice package', async ({ page }) => {
  const heart = await mockModelCatalog(page), source = await sourceRoutes(page, heart.jobs);
  const model = heart.catalog.models.find(item => item.id === 'german-review')!;
  model.model = 'OmniVoice';
  model.verification = {status:'needs_review',reason:'The complete package configuration needs review.',checks:[],architecture_choices:[]};
  await page.goto('/models/?language=German');
  const weight = page.getByRole('article', {name:'Weight German community candidate',exact:true});
  await expect(weight).toBeVisible();
  await expect(weight.getByRole('combobox',{name:/Configuration for/})).toHaveCount(0);
  await expect(weight.getByText('Choose the publisher?s F5 configuration',{exact:true})).toHaveCount(0);
  expect(source.architectures).toEqual([]);
  expect(heart.downloads).toEqual([]);
});
