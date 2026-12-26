import { test, expect } from '@playwright/test';
import { HEART, mockHeart, silentWav } from './heart-fixture';
import {mockModelCatalog} from './model-hub-fixture';

test.use({ permissions: ['microphone'], launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });
const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const wav = (name: string) => ({ name, mimeType: 'audio/wav', buffer: silentWav(1) });
const captureRegion = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'Record or upload a voice', exact: true });

test('restores a pending WAV and its exact metadata across navigation and reload, then discards it permanently', async ({ page }) => {
  await mockHeart(page);
  await page.goto('/voices/?section=create&source=upload');
  const capture = captureRegion(page);
  await expect(capture.getByRole('button', { name: 'Choose WAV file' })).toBeEnabled();
  await capture.locator('input[type=file]').setInputFiles(wav('unfinished.wav'));
  await capture.getByLabel('Recording name', { exact: true }).fill('Evening narrator');
  await capture.getByLabel('What does the recording say?', { exact: true }).fill('The exact unfinished reference words.');
  await page.getByRole('tab',{name:'Record microphone',exact:true}).click();
  await capture.getByRole('slider', { name: 'Microphone volume', exact: true }).fill('1.4');
  await expect(capture.getByText('Your audio and words are kept as a browser draft for up to 7 days.', { exact: false })).toBeVisible();
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name:'Greenroom'}).click();
  await expect(page).toHaveURL(/\/sandbox\//);
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name:'My voices'}).click();
  await page.locator('#voice-library-tab-create').click();
  await expect(capture.getByLabel('Recording name', { exact: true })).toHaveValue('Evening narrator');
  await page.reload();
  await expect(capture.getByText('unfinished.wav', { exact: true })).toBeVisible();
  await expect(capture.getByRole('textbox', { name: 'What does the recording say?', exact: true })).toHaveValue('The exact unfinished reference words.');
  await page.getByRole('tab',{name:'Record microphone',exact:true}).click();
  await expect(capture.getByRole('slider', { name: 'Microphone volume', exact: true })).toHaveValue('1.4');
  const bytes = await capture.locator('.pending-reference-player').evaluate(async element => (await (await fetch((element as HTMLAudioElement).src)).arrayBuffer()).byteLength);
  expect(bytes).toBe(silentWav(1).length);
  await capture.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(capture.locator('.pending-reference-player')).toHaveCount(0);
  await page.reload();
  await page.getByRole('tab',{name:'Upload WAV',exact:true}).click();
  await expect(capture.getByRole('button', { name: 'Choose WAV file' })).toBeEnabled();
  await expect(capture.locator('.pending-reference-player')).toHaveCount(0);
});

test('a new microphone take locks saving and source replacement until it is complete', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.goto('/voices/?section=create&source=upload');
  const capture = captureRegion(page);
  await expect(capture.getByRole('button', { name: 'Choose WAV file' })).toBeEnabled();
  await capture.locator('input[type=file]').setInputFiles(wav('previous.wav'));
  await capture.getByLabel('What does the recording say?', { exact: true }).fill('A previous complete take.');
  await page.getByRole('tab',{name:'Record microphone',exact:true}).click();
  await capture.getByRole('button', { name: 'Record your voice', exact: true }).click();
  await expect(capture.getByRole('button', { name: 'Stop recording', exact: true })).toBeVisible();
  await expect(capture.getByRole('button', { name: 'Save recording', exact: true })).toBeDisabled();
  await expect(page.getByRole('tab',{name:'Upload WAV',exact:true})).toBeDisabled();
  await expect(page.getByRole('tab',{name:'YouTube / media',exact:true})).toBeDisabled();
  await expect(capture.getByText('previous.wav', { exact: true })).toHaveCount(0);
  expect(heart.requests.filter(item => item.path === '/api/references')).toHaveLength(0);
  await page.waitForTimeout(500);
  await capture.getByRole('button', { name: 'Stop recording', exact: true }).click();
  await expect(capture.getByText('my-reference.wav', { exact: true })).toBeVisible();
  await expect(capture.getByRole('button', { name: 'Save recording', exact: true })).toBeEnabled();
  await page.getByRole('tab',{name:'Upload WAV',exact:true}).click();
  await expect(capture.getByRole('button', { name: 'Choose WAV file' })).toBeEnabled();
});

test('storage failure explains the risk and keeps a real WAV download available', async ({ page }) => {
  await page.addInitScript(() => { IDBObjectStore.prototype.put = () => { throw new DOMException('Storage full', 'QuotaExceededError'); }; });
  await mockHeart(page);
  await page.goto('/voices/?section=create&source=upload');
  const capture = captureRegion(page);
  await expect(capture.getByRole('button', { name: 'Choose WAV file' })).toBeEnabled();
  await capture.locator('input[type=file]').setInputFiles(wav('backup.wav'));
  await capture.getByLabel('What does the recording say?', { exact: true }).fill('Keep a portable backup.');
  await expect(capture.getByRole('alert').filter({ hasText: 'Download your WAV before leaving' })).toBeVisible();
  await expect(capture.getByText('This draft is only available on this page.', { exact: false })).toBeVisible();
  const download = page.waitForEvent('download');
  await capture.getByRole('link', { name: 'Download WAV', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('backup.wav');
  await expect(capture.getByRole('button', { name: 'Save recording', exact: true })).toBeEnabled();
});

test('training keeps per-file failures, continues with good clips, and permits removing or retrying them', async ({ page }) => {
  const heart = await mockHeart(page);
  let rejectBad = true;
  await page.route(`${HEART}/api/references`, async route => {
    if (route.request().method() === 'POST' && rejectBad && route.request().postDataBuffer()?.includes(Buffer.from('filename="bad.wav"'))) {
      await route.fulfill({ status: 400, headers, contentType: 'application/json', body: JSON.stringify({ detail: 'Audio is silent. Record a clear replacement.' }) }); return;
    }
    await route.fallback();
  });
  await page.goto('/training/');
  await page.locator('input[multiple][accept=".wav"]').setInputFiles([wav('bad.wav'), wav('good.wav'), wav('remove.wav')]);
  await page.getByLabel('Exact transcript for bad.wav').fill('The bad take has a transcript.');
  await page.getByLabel('Exact transcript for good.wav').fill('The good take has a transcript.');
  const warning = page.waitForEvent('dialog');
  const click = page.getByRole('link', { name: 'Voice studio', exact: true }).click();
  await (await warning).dismiss(); await click;
  await expect(page).toHaveURL(/\/training\//);
  await page.getByRole('button', { name: 'Remove remove.wav', exact: true }).click();
  await page.getByRole('button', { name: 'Add 2 recordings', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Audio is silent.' })).toBeVisible();
  await expect(page.getByTestId('pending-training-sample')).toHaveCount(1);
  await expect(page.getByText('2 of 2 recordings checked - 1 added.', { exact: true })).toBeVisible();
  expect(heart.requests.some(item => item.path === '/api/references')).toBe(true);
  rejectBad = false;
  await page.getByRole('button', { name: 'Add 1 recordings', exact: true }).click();
  await expect(page.getByTestId('pending-training-sample')).toHaveCount(0);
});

test('stopping a batch finishes only the current request and preserves the remaining clips', async ({ page }) => {
  await mockHeart(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  await page.route(`${HEART}/api/references`, async route => {
    if (route.request().method() === 'POST') { calls++; if (calls === 1) await gate; }
    await route.fallback();
  });
  await page.goto('/training/');
  await page.locator('input[multiple][accept=".wav"]').setInputFiles([wav('one.wav'), wav('two.wav'), wav('three.wav')]);
  for (const name of ['one.wav', 'two.wav', 'three.wav']) await page.getByLabel(`Exact transcript for ${name}`).fill('Exact spoken words.');
  await page.getByRole('button', { name: 'Add 3 recordings', exact: true }).click();
  await expect.poll(() => calls).toBe(1);
  await page.getByRole('button', { name: 'Stop after current recording', exact: true }).click();
  release();
  await expect(page.getByRole('button', { name: 'Add 2 recordings', exact: true })).toBeEnabled();
  await expect(page.getByTestId('pending-training-sample')).toHaveCount(2);
  await expect(page.getByText('1 of 3 recordings checked - 1 added.', { exact: true })).toBeVisible();
  expect(calls).toBe(1);
});

test('training links to general processing settings and restores saved setup choices', async ({ page }) => {
  await mockHeart(page);
  let trainingReady = false;
  await page.route(`${HEART}/api/health`, route => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify({ status: 'ok', engine_available: true, device: trainingReady ? 'cuda' : 'cpu', training_available: trainingReady }) }));
  await page.goto('/training/');
  await expect(page.getByRole('status', { name: 'Training readiness' })).toContainText('LoRA fine-tuning is unavailable on this setup');
  await expect(page.getByRole('status', { name: 'Training readiness' })).toContainText('prepare recordings here and generate speech on CPU');
  await expect(page.getByRole('link', { name: 'Manage processing in Settings', exact: true })).toHaveAttribute('href', '/settings/#processing');
  await expect(page.getByRole('button', { name: 'Training setup', exact: false })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Record prompt 1', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Training setup', exact: false }).click();
  await expect(page.getByLabel('Adapter name', { exact: true })).toBeEnabled();
  await expect(page.getByLabel('Training epochs', { exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Start training', exact: true })).toBeDisabled();
  await expect(page.locator('#training-start-reasons')).toContainText('requires an available NVIDIA CUDA GPU');
  await page.getByRole('button', { name: 'Recordings', exact: true }).click();
  trainingReady = true;
  await page.getByRole('button', { name: 'Refresh connection', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Training readiness' })).toContainText('Ready to train');
  await expect(page.getByRole('button', { name: 'Training setup', exact: false })).toBeEnabled();
  await page.getByRole('combobox', { name: 'Training language', exact: true }).selectOption('pl');
  await page.locator('.training-reference').filter({ hasText: 'My calm reference' }).getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Training setup', exact: false }).click();
  await page.getByLabel('Adapter name', { exact: true }).fill('Polish narrator draft');
  await page.getByLabel('Training epochs', { exact: false }).fill('3');
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Training language', exact: true })).toHaveValue('pl');
  await expect(page.locator('.training-reference').filter({ hasText: 'My calm reference' }).getByRole('checkbox')).toBeChecked();
  await page.getByRole('button', { name: 'Training setup', exact: false }).click();
  await expect(page.getByLabel('Adapter name', { exact: true })).toHaveValue('Polish narrator draft');
  await expect(page.getByLabel('Training epochs', { exact: false })).toHaveValue('3');
});

test('Settings displays the actual engine repair reason while the workspace remains reachable', async ({ page }) => {
  await mockHeart(page);
  await page.route(`${HEART}/api/health`, route => route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify({ status: 'ok', version: '0.1.0', engine_available: false, training_available: false, device: 'cuda', message: 'NVIDIA GPU was selected, but CUDA is unavailable.', ffmpeg_available: true }) }));
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/settings/#workspace-status');
  await expect(page.getByText('Workspace connected', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'NVIDIA GPU was selected, but CUDA is unavailable.' })).toBeVisible();
  await expect(page.locator('#workspace-status')).toContainText('Quit MyMio Core');
});

test('profile and model link forms lock submitted fields until their requests finish', async ({ page }) => {
  const heart=await mockModelCatalog(page);
  let releaseProfile!: () => void;
  const profileGate = new Promise<void>(resolve => { releaseProfile = resolve; });
  await page.route(`${HEART}/api/profiles`, async route => {
    if (route.request().method() === 'POST') await profileGate;
    await route.fallback();
  });
  await page.goto('/voices/');
  const profile = page.locator('#create-voice-profile');
  await profile.getByLabel('Voice name', { exact: true }).fill('Submitted narrator');
  await profile.getByRole('combobox', { name: 'Reference recording', exact: true }).selectOption('ref-test');
  await profile.getByRole('button', { name: 'Save voice profile', exact: true }).click();
  await expect(profile.getByLabel('Voice name', { exact: true })).toBeDisabled();
  await expect(profile.getByRole('combobox', { name: 'Reference recording', exact: true })).toBeDisabled();
  await expect(profile.getByRole('combobox', { name: 'Voice model', exact: true })).toBeDisabled();
  await expect(profile.getByRole('slider')).toBeDisabled();
  releaseProfile();
  await expect(profile.getByLabel('Voice name', { exact: true })).toBeEnabled();
  await expect(page.getByRole('heading', { name: 'Submitted narrator', exact: true })).toBeVisible();

  let releaseImport!: () => void;
  const importGate = new Promise<void>(resolve => { releaseImport = resolve; });
  const importRequests:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/catalog/from-link`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    importRequests.push(route.request().postDataJSON());
    await importGate;
    await route.fulfill({ status: 422, headers, contentType: 'application/json', body: JSON.stringify({ detail: 'The repository does not contain a complete OmniVoice package.' }) });
  });
  try{
    await page.getByRole('link', { name: 'Speech models', exact: true }).click();
    const imported = page.getByRole('region', { name: 'Add an OmniVoice repository', exact: true });
    const source='https://huggingface.co/creator/OmniVoice-Polish';
    const field=imported.getByRole('textbox',{name:'Hugging Face link',exact:true});
    await field.fill(source);
    await imported.getByRole('button',{name:'Find model weights',exact:true}).click();
    await expect(field).toBeDisabled();
    await expect(imported.getByRole('button',{name:'Checking source...',exact:true})).toBeDisabled();
    expect(importRequests).toEqual([{url:source}]);
    expect(heart.downloads).toEqual([]);
    releaseImport();
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue(source);
    await expect(imported.getByRole('button',{name:'Retry source check',exact:true})).toBeEnabled();
    await expect(imported.getByRole('alert')).toContainText('The repository does not contain a complete OmniVoice package.');
    expect(importRequests).toHaveLength(1);
    expect(heart.downloads).toEqual([]);
  }finally{releaseImport();}
});
