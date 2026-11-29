import { test, expect, type Page } from '@playwright/test';
import { HEART, mockHeart, silentWav } from './heart-fixture';

test.use({ permissions: ['microphone'], launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });

const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const clip = (index: number) => ({ id: `dataset-reading-${index}`, name: `Reading session / ${index}`, duration: 2, transcript: `The exact spoken sentence for clip ${index}.`, url: `/api/training/datasets/dataset-reading/clips/dataset-reading-${index}/audio`, quality: { rms_dbfs: -22, peak_dbfs: -3, clipped_fraction: 0.01, warnings: index === 1 ? ['Many full-scale samples were detected, which can indicate clipping. Review the recording level.'] : [] } });
const dataset = (count = 3) => ({ id: 'dataset-reading', name: 'Reading session', clip_count: count, duration: count * 2, source_duration: 40, alignment: 'srt', clips: Array.from({ length: count }, (_, index) => clip(index + 1)) });
type Dataset = ReturnType<typeof dataset>;
const manifest = '1\n00:00:00,000 --> 00:00:02,000\nThe exact spoken sentence for clip 1.\n\n2\n00:00:10,000 --> 00:00:12,000\nThe exact spoken sentence for clip 2.\n\n3\n00:00:30,000 --> 00:00:32,000\nThe exact spoken sentence for clip 3.\n';

function fixtureWav(seconds: number) {
  const wav = silentWav(seconds);
  for (let offset = 44; offset < wav.length; offset += 2) wav.writeInt16LE(1000, offset);
  return wav;
}

async function trainingHeart(page: Page, initial: Dataset[] = []) {
  await mockHeart(page);
  let datasets = initial;
  let loaded = 0;
  let uploadBody = '';
  let uploadError = '';
  let trainingBody: Record<string, unknown> | null = null;
  let jobs: Array<{ id: string; request_id?: string; kind: string; status: string; progress: number; message: string; eta_seconds: number | null; result: null }> = [];
  await page.route(`${HEART}/api/health`, route => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify({ status: 'ok', engine_available: true, device: 'cuda', training_available: true }) }));
  await page.route(`${HEART}/api/jobs`, route => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(jobs) }));
  await page.route(`${HEART}/api/training/datasets`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    if (route.request().method() === 'GET') { loaded++; await route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(datasets) }); return; }
    uploadBody = route.request().postDataBuffer()!.toString('utf8');
    if (uploadError) { await route.fulfill({ status: 400, headers, contentType: 'application/json', body: JSON.stringify({ detail: uploadError }) }); return; }
    const request_id=uploadBody.match(/name="request_id"\r\n\r\n([a-f0-9]{32})/)?.[1];
    const result = {...(uploadBody.includes('name="manifest"') ? dataset(3) : { ...dataset(1), alignment: 'clip-transcript', source_duration: 1, duration: 1, clips: [{ ...clip(1), duration: 1 }] }),request_id};
    datasets = [result];
    await route.fulfill({ status: 201, headers, contentType: 'application/json', body: JSON.stringify(result) });
  });
  await page.route(`${HEART}/api/training/preflight`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify({ready:true,clip_count:3,distinct_transcripts:3,duration_seconds:6,duplicate_transcripts:0,language_ids:['pl'],unknown_language_count:0,issues:[]})}));
  await page.route(`${HEART}/api/training`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    trainingBody = route.request().postDataJSON();
    jobs = [{ id: 'training-dataset-job', request_id:trainingBody!.request_id as string, kind: 'training', status: 'running', progress: 2, message: 'Waiting for completed optimizer updates.', eta_seconds: null, result: null }];
    await route.fulfill({ status: 202, headers, contentType: 'application/json', body: JSON.stringify(jobs[0]) });
  });
  return { get loaded() { return loaded; }, get uploadBody() { return uploadBody; }, set uploadError(value: string) { uploadError = value; }, get trainingBody() { return trainingBody; }, reportMeasuredEta() { jobs[0] = { ...jobs[0], progress: 35, eta_seconds: 120, message: 'Training update 10 of 30. Keep Mymio open.' }; } };
}

test('combines transcribed references and aligned datasets, reviews quality, and submits real IDs', async ({ page }) => {
  const heart = await trainingHeart(page, [dataset(2)]);
  await page.goto('/training/');
  await expect(page.getByLabel('Use dataset Reading session')).toBeVisible();
  await page.getByLabel('Use dataset Reading session').check();
  await expect(page.getByRole('button', { name: 'Continue to setup' })).toBeDisabled();
  await page.locator('.training-reference').filter({ hasText: 'My calm reference' }).getByRole('checkbox').check();
  await expect(page.locator('.count-badge').filter({ hasText: '3 selected' })).toBeVisible();
  await page.getByText('Review 2 clips', { exact: true }).click();
  await expect(page.getByText(/Many full-scale samples were detected/)).toBeVisible();
  await expect(page.getByLabel('Training clip Reading session / 1')).toBeVisible();
  await expect(page.getByText('The exact spoken sentence for clip 2.')).toBeVisible();
  await page.getByRole('button', { name: 'Continue to setup' }).click();
  await page.getByRole('button',{name:'Check dataset',exact:true}).click();
  await expect(page.getByText('Dataset check complete',{exact:true})).toBeVisible();
  await page.getByRole('button', { name: 'Start training', exact: true }).click();
  await expect.poll(() => heart.trainingBody).not.toBeNull();
  expect(heart.trainingBody).toMatchObject({ reference_ids: ['ref-test'], dataset_ids: ['dataset-reading'], epochs: 10 });
  await expect(page.getByText('Time remaining is not available yet.', { exact: true })).toBeVisible();
  await expect(page.getByText('About 2 minutes remaining', { exact: true })).toHaveCount(0);
  heart.reportMeasuredEta();
  await expect(page.getByText('About 2 minutes remaining', { exact: true })).toBeVisible();
});

test('imports a long WAV with exact SRT manifest, refreshes the catalog, and selects its clips', async ({ page }, testInfo) => {
  const heart = await trainingHeart(page);
  await page.goto('/training/');
  await page.locator('.training-aligned-route>summary').click();
  await page.getByLabel('Training recording name', { exact: true }).fill('Reading session');
  await page.getByLabel('Training WAV file', { exact: true }).setInputFiles({ name: 'reading.wav', mimeType: 'audio/wav', buffer: fixtureWav(40) });
  await page.getByLabel('Aligned transcript manifest', { exact: true }).setInputFiles({ name: 'reading.srt', mimeType: 'text/plain', buffer: Buffer.from(manifest) });
  await page.getByRole('button', { name: 'Import training recording', exact: true }).click();
  await expect(page.getByLabel('Use dataset Reading session')).toBeChecked();
  await expect(page.locator('.count-badge').filter({ hasText: '3 selected' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue to setup' })).toBeEnabled();
  expect(heart.uploadBody).toContain('filename="reading.wav"');
  expect(heart.uploadBody).toContain('filename="reading.srt"');
  expect(heart.uploadBody).toContain(manifest);
  expect(heart.loaded).toBeGreaterThanOrEqual(2);
  await page.getByText('Review 3 clips', { exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('training-aligned-dataset.png'), fullPage: true });
});

test('shows alignment errors without losing selected files or pretending import succeeded', async ({ page }) => {
  const heart = await trainingHeart(page);
  heart.uploadError = 'Segment 2 overlaps another segment or is out of order.';
  await page.goto('/training/');
  await page.locator('.training-aligned-route>summary').click();
  await page.getByLabel('Training recording name', { exact: true }).fill('Reading session');
  await page.getByLabel('Training WAV file', { exact: true }).setInputFiles({ name: 'reading.wav', mimeType: 'audio/wav', buffer: fixtureWav(40) });
  await page.getByLabel('Aligned transcript manifest', { exact: true }).setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{"segments":[]}') });
  await page.getByRole('button', { name: 'Import training recording', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Segment 2 overlaps' })).toBeVisible();
  await expect(page.locator('.training-aligned-route')).toHaveAttribute('open','');
  await expect(page.getByLabel('Training recording name', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Training recording name', { exact: true })).toHaveValue('Reading session');
  expect(await page.getByLabel('Training WAV file', { exact: true }).evaluate(element => (element as HTMLInputElement).files?.[0]?.name)).toBe('reading.wav');
  await expect(page.getByRole('button', { name: 'Import training recording', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Import training recording', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Continue to setup' })).toBeDisabled();
  await expect(page.getByLabel('Use dataset Reading session')).toHaveCount(0);
});

test('short training clip mode sends its exact transcript without fabricating a manifest', async ({ page }) => {
  const heart = await trainingHeart(page);
  await page.goto('/training/');
  await page.locator('.training-aligned-route>summary').click();
  await page.getByLabel('Training transcript format', { exact: true }).selectOption('clip');
  await page.getByLabel('Training recording name', { exact: true }).fill('Reading session');
  await page.getByLabel('Training WAV file', { exact: true }).setInputFiles({ name: 'short.wav', mimeType: 'audio/wav', buffer: fixtureWav(1) });
  await page.getByLabel('Exact training clip transcript', { exact: true }).fill('My exact short spoken words.');
  await page.getByRole('button', { name: 'Import training recording', exact: true }).click();
  await expect(page.getByLabel('Use dataset Reading session')).toBeChecked();
  expect(heart.uploadBody).toContain('name="transcript"');
  expect(heart.uploadBody).toContain('My exact short spoken words.');
  expect(heart.uploadBody).not.toContain('name="manifest"');
  await expect(page.getByRole('button', { name: 'Continue to setup' })).toBeDisabled();
});

test.describe('European recording prompts', () => {
  test('records the selected language and keeps its exact transcript when the language changes later', async ({ page }) => {
    await trainingHeart(page);
    await page.goto('/training/');
    const language = page.getByRole('combobox', { name: 'Training language', exact: true });
    await expect(language.locator('option')).toHaveCount(7);
    await language.selectOption('pl');
    const polish = 'Każdy nowy pomysł zaczyna się od odrobiny ciekawości.';
    await expect(page.getByText(polish, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Record prompt 1', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Stop recording prompt 1', exact: true })).toBeEnabled();
    await expect(language).toBeDisabled();
    await page.waitForTimeout(1100);
    await page.getByRole('button', { name: 'Stop recording prompt 1', exact: true }).click();
    const transcript = page.getByRole('textbox', { name: /training-pl-prompt-1-\d+\.wav/ });
    await expect(transcript).toHaveValue(polish);
    await expect(language).toBeEnabled();
    await language.selectOption('fr');
    await expect(page.getByText('Chaque nouvelle idée commence par un peu de curiosité.', { exact: true })).toBeVisible();
    await expect(transcript).toHaveValue(polish);
    const request = page.waitForRequest(request => request.url().endsWith('/api/references') && request.method() === 'POST');
    await page.getByRole('button', { name: 'Add 1 recordings', exact: true }).click();
    expect((await request).postDataBuffer()!.toString('utf8')).toContain(polish);
  });
});
