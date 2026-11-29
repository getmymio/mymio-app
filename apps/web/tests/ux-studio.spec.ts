import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { HEART, checkpoint, liveSettings, mockHeart, reference } from './heart-fixture';

const otherReference = { ...reference, id: 'ref-second', name: 'A second narrator' };
const otherCheckpoint = { ...checkpoint, id: 'omnivoice-europe', name: 'European voice model' };
const narrator = { id: 'voice-narrator', name: 'Evening narrator', reference_id: otherReference.id, checkpoint_id: otherCheckpoint.id, speed: 1.25 };
const jsonHeaders = { 'Access-Control-Allow-Origin': '*' };
async function catalog(page: Page) {
  const heart = await mockHeart(page);
  heart.profiles.push(narrator);
  await page.route(`${HEART}/api/references`, route => route.fulfill({ contentType: 'application/json', headers: jsonHeaders, body: JSON.stringify([reference, otherReference]) }));
  await page.route(`${HEART}/api/checkpoints`, route => route.fulfill({ contentType: 'application/json', headers: jsonHeaders, body: JSON.stringify([checkpoint, otherCheckpoint]) }));
  return heart;
}

async function openProjectSettings(page: Page) {
  await page.getByRole('button', { name: 'Project settings', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Project settings' })).toBeVisible();
}
async function closeProjectSettings(page: Page) {
  await page.getByRole('dialog', { name: 'Project settings' }).getByRole('button', { name: 'Done' }).click();
}
async function showExports(page: Page) {
  await page.getByRole('tab', { name: /Preview & export/ }).click();
}

test('restores legacy drafts and retains all project voice and subtitle settings after navigation', async ({ page }) => {
  const heart = await catalog(page);
  await page.addInitScript(() => {
    if (!localStorage.getItem('mymio-draft')) localStorage.setItem('mymio-draft', JSON.stringify({ script: 'An older saved story.\nIts second line.', project: 'A legacy project' }));
  });
  await page.goto('/studio/');
  await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toHaveValue('An older saved story.\nIts second line.');
  await expect(page.getByRole('textbox', { name: 'Project name' })).toHaveValue('A legacy project');
  await page.getByRole('textbox', { name: 'Project name' }).fill('My restored project');
  await openProjectSettings(page);
  await expect(page.getByRole('combobox', { name: 'VOICE REFERENCE', exact: true })).toHaveValue(reference.id);
  await page.getByRole('combobox', { name: 'VOICE REFERENCE', exact: true }).selectOption(otherReference.id);
  await page.locator('#model').selectOption(otherCheckpoint.id);
  await page.getByRole('slider', { name: 'Speaking pace', exact: true }).fill('1.35');
  await page.getByRole('combobox', { name: 'Split script by' }).selectOption('lines');
  await page.getByRole('spinbutton', { name: 'Max. characters' }).fill('77');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('mymio-draft')!).maxChars)).toBe(77);
  await closeProjectSettings(page);
  await page.getByRole('link', { name: 'My voices', exact: true }).click();
  await expect(page).toHaveURL(/\/voices\/$/);
  await expect(page.getByRole('tablist', { name: 'My Voices tasks' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/studio\/$/);
  await expect(page.getByRole('textbox', { name: 'Project name' })).toHaveValue('My restored project');
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Project name' })).toHaveValue('My restored project');
  await openProjectSettings(page);
  await expect(page.getByRole('combobox', { name: 'VOICE REFERENCE', exact: true })).toHaveValue(otherReference.id);
  await expect(page.locator('#model')).toHaveValue(otherCheckpoint.id);
  await expect(page.getByRole('slider', { name: 'Speaking pace', exact: true })).toHaveValue('1.35');
  await expect(page.getByRole('combobox', { name: 'Split script by' })).toHaveValue('lines');
  await expect(page.getByRole('spinbutton', { name: 'Max. characters' })).toHaveValue('77');
  await closeProjectSettings(page);
  await page.getByRole('button', { name: /Subtitle blocks/ }).click();
  await expect(page.locator('.subtitle-row')).toHaveCount(2);
  await page.getByRole('button', { name: 'Quick test', exact: true }).click();
  await expect.poll(() => heart.requests.filter(item => item.path === '/api/synthesize').at(-1)?.body).toMatchObject({ reference_id: otherReference.id, checkpoint_id: otherCheckpoint.id, speed: 1.35 });
});

test('applies a linked saved profile when it arrives and keeps explicit custom overrides', async ({ page }) => {
  const heart = await catalog(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${HEART}/api/profiles`, async route => { await gate; await route.fallback(); });
  await page.goto('/studio/?voice=voice-narrator');
  await expect(page.getByRole('combobox', { name: 'Saved voice profile', exact: true })).toHaveValue(narrator.id);
  await expect(page.getByRole('status').filter({ hasText: 'Loading your saved voice profile...' })).toBeVisible();
  await expect(page.locator('.studio-project-warning')).toHaveCount(0);
  release();
  await expect(page.getByRole('combobox', { name: 'Saved voice profile', exact: true }).locator('option:checked')).toHaveText(narrator.name);
  await openProjectSettings(page);
  await expect(page.getByRole('combobox', { name: 'VOICE REFERENCE', exact: true })).toHaveValue(otherReference.id);
  await expect(page.locator('#model')).toHaveValue(otherCheckpoint.id);
  await expect(page.getByRole('slider', { name: 'Speaking pace', exact: true })).toHaveValue('1.25');
  await page.getByRole('slider', { name: 'Speaking pace', exact: true }).fill('1.1');
  await closeProjectSettings(page);
  await expect(page.getByRole('combobox', { name: 'Saved voice profile', exact: true })).toHaveValue('');
  await expect(page).toHaveURL(/\/studio\/$/);
  await page.reload();
  await openProjectSettings(page);
  await expect(page.getByRole('slider', { name: 'Speaking pace', exact: true })).toHaveValue('1.1');
  await closeProjectSettings(page);
  await page.goto('/studio/?voice=deleted-profile');
  await expect(page.locator('.studio-project-warning')).toContainText('Choose another profile or Custom settings');
  await openProjectSettings(page);
  await expect(page.getByRole('combobox', { name: 'VOICE REFERENCE', exact: true })).toHaveValue(otherReference.id);
  await closeProjectSettings(page);
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeDisabled();
  expect(heart.requests.filter(item => item.path === '/api/synthesize')).toHaveLength(0);
  await page.getByRole('combobox', { name: 'Saved voice profile', exact: true }).selectOption('');
  await page.getByRole('button', { name: 'Quick test', exact: true }).click();
  await expect.poll(() => heart.requests.filter(item => item.path === '/api/synthesize').at(-1)?.body).toMatchObject({ reference_id: otherReference.id, checkpoint_id: otherCheckpoint.id, speed: 1.1 });
});

test('rejects malformed project settings and clearly reports unavailable draft storage', async ({ page }) => {
  await catalog(page);
  await page.addInitScript(() => {
    localStorage.setItem('mymio-draft', JSON.stringify({ script: [], project: {}, reference: 7, speed: 100, mode: 'invalid', maxChars: -50 }));
    Storage.prototype.setItem = () => { throw new DOMException('Storage disabled for this test', 'SecurityError'); };
  });
  await page.goto('/studio/');
  await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toHaveValue(/Every great story/);
  await openProjectSettings(page);
  await expect(page.getByRole('slider', { name: 'Speaking pace', exact: true })).toHaveValue('1');
  await expect(page.getByRole('combobox', { name: 'Split script by' })).toHaveValue('sentences');
  await expect(page.getByRole('spinbutton', { name: 'Max. characters' })).toHaveValue('100');
  await closeProjectSettings(page);
  await expect(page.locator('.autosaved')).toHaveText('Draft saving unavailable');
  await expect(page.getByText('Draft saving is unavailable. Your changes are kept only while this page stays open. Download a copy of your script before leaving.', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Script', exact: true }).fill('I can still edit and export this script.');
  const scriptDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download script', exact: true }).click();
  const savedScript = await scriptDownload;
  expect(savedScript.suggestedFilename()).toBe('A new chapter.txt');
  expect(await readFile((await savedScript.path())!, 'utf8')).toBe('I can still edit and export this script.');
  await showExports(page);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export SRT', exact: true }).click();
  await expect((await download).suggestedFilename()).toBe('A new chapter.srt');
});

test('shows honest elapsed waiting and lets the user stop waiting without losing the draft', async ({ page }) => {
  await catalog(page);
  let release!: () => void;
  let completed = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${HEART}/api/synthesize`, async route => {
    await gate;
    await route.fulfill({ contentType: 'application/json', headers: jsonHeaders, body: JSON.stringify({ id: 'late-speech', audio_url: '/api/audio/late-speech.wav', duration: 1, sample_rate: 24000 }) }).catch(() => {});
    completed = true;
  });
  await page.goto('/studio/');
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeEnabled();
  await page.getByRole('textbox', { name: 'Script', exact: true }).fill('Keep my draft while I stop waiting.');
  await page.getByRole('button', { name: 'Quick test', exact: true }).click();
  await expect(page.locator('.studio-generation-status')).toContainText('Generating your quick test');
  await expect(page.locator('.studio-generation-status')).toContainText('several minutes on CPU');
  await expect(page.getByLabel('Time spent waiting')).not.toHaveText('Waiting 00:00');
  await page.getByRole('button', { name: 'Stop waiting', exact: true }).click();
  release();
  await expect.poll(() => completed).toBe(true);
  await expect(page.getByRole('status').filter({ hasText: 'Speech already started may finish in the background' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toHaveValue('Keep my draft while I stop waiting.');
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeEnabled();
  await expect(page.locator('audio[aria-label="Voiceover playback"]')).not.toHaveAttribute('src', /late-speech/);
});

test('explains each speech prerequisite and enables only actions that are ready', async ({ page }) => {
  await mockHeart(page);
  let online = false, engineReady = false, modelReady = false, referenceReady = false;
  await page.route(`${HEART}/api/health`, route => online
    ? route.fulfill({ contentType: 'application/json', headers: jsonHeaders, body: JSON.stringify({ status: 'ok', engine_available: engineReady, device: 'cpu', training_available: false }) })
    : route.abort('connectionrefused'));
  await page.route(`${HEART}/api/checkpoints`, route => route.fulfill({ contentType: 'application/json', headers: jsonHeaders, body: JSON.stringify([{ ...checkpoint, status: modelReady ? 'ready' : 'not_installed' }]) }));
  await page.route(`${HEART}/api/references`, route => route.fulfill({ contentType: 'application/json', headers: jsonHeaders, body: JSON.stringify(referenceReady ? [reference] : []) }));
  await page.goto('/studio/');
  const requirements = page.getByRole('region', { name: 'Speech generation requirements', exact: true });
  await expect(requirements).toContainText('Reconnect Heart using the notice above');
  await expect(page.getByRole('link', { name: 'Setup help', exact: true })).toHaveAttribute('href', '/settings/');
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Compile timeline', exact: true })).toBeDisabled();
  await showExports(page);
  await expect(page.getByRole('button', { name: 'WAV', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'WAV', exact: true })).toHaveAttribute('title', 'Generate a quick test or compile the timeline first.');
  await expect(page.getByRole('button', { name: 'Play timeline', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Play preview', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Export SRT', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'VTT', exact: true })).toBeEnabled();
  await page.getByRole('tab', { name: 'Edit project' }).click();
  online = true;
  await page.getByRole('button', { name: 'Refresh connection', exact: true }).click();
  await expect(requirements).toContainText('Speech setup needs attention before you can generate audio.');
  engineReady = true;
  await page.getByRole('button', { name: 'Refresh connection', exact: true }).click();
  await expect(requirements).toContainText('OmniVoice is not installed yet.');
  await expect(requirements.getByRole('link', { name: 'Open Models & training', exact: true })).toHaveAttribute('href', /\/models\/\?returnTo=%2Fstudio%2F/);
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeDisabled();
  modelReady = true;
  await page.getByRole('button', { name: 'Refresh connection', exact: true }).click();
  await expect(requirements).toContainText('Record your voice or upload a WAV before generating.');
  await expect(requirements.getByRole('link', { name: 'Open Models & training', exact: true })).toHaveCount(0);
  referenceReady = true;
  await page.getByRole('button', { name: 'Refresh connection', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Compile timeline', exact: true })).toBeEnabled();
  await expect(requirements).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Script', exact: true }).fill('');
  await expect(requirements).toContainText('Write some words in the script editor');
  await expect(page.getByRole('button', { name: 'Quick test', exact: true })).toBeDisabled();
  await showExports(page);
  await expect(page.getByRole('button', { name: 'Export SRT', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'VTT', exact: true })).toBeDisabled();
});

test('fits the real overlay dimensions on mobile and explains voice-rule prerequisites', async ({ page }) => {
  await mockHeart(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/streamer/?tab=overlay');
  await expect(page.getByRole('tab', { name: 'Overlay & OBS', exact: true })).toHaveAttribute('aria-selected', 'true');
  const stage = page.locator('.overlay-stage');
  await expect(stage).toBeVisible();
  await expect.poll(async () => { const box = await stage.boundingBox(); return box ? box.width / box.height : NaN; }).toBeCloseTo(720 / 420, 2);
  await page.getByText('Size and position', {exact:true}).click();
  await page.getByLabel('Width (px)', { exact: true }).fill('');
  await expect(page.getByLabel('Width (px)', { exact: true })).toBeEmpty();
  await expect.poll(() => stage.evaluate(element => (element as HTMLElement).offsetWidth)).toBe(720);
  await page.getByLabel('Width (px)', { exact: true }).fill('480');
  await page.getByLabel('Height (px)', { exact: true }).fill('300');
  await expect.poll(async () => { const box = await stage.boundingBox(); return box ? box.width / box.height : NaN; }).toBeCloseTo(1.6, 2);
  await page.getByLabel('Width (px)', { exact: true }).fill('-10');
  await page.getByLabel('Height (px)', { exact: true }).focus();
  await expect(page.getByLabel('Width (px)', { exact: true })).toHaveValue('240');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('tab', { name: 'Voice Rules', exact: true }).click();
  await expect(page.locator('.voice-routing-empty')).toContainText('Create a profile there to enable spoken alerts');
  await page.getByRole('button', { name: 'Add rule', exact: true }).click();
  const rule = page.getByRole('group', { name: 'Voice rule 1' });
  await expect(rule.getByRole('combobox', { name: 'Voice', exact: true })).toHaveValue('');
  await expect(rule.getByRole('combobox', { name: 'Voice', exact: true }).locator('option')).toHaveCount(1);
});

test('marks an unavailable voice rule beside its selection instead of silently substituting a profile', async ({ page }) => {
  await mockHeart(page);
  await page.route(`${HEART}/api/live/settings`, route => route.fulfill({ contentType: 'application/json', headers: jsonHeaders, body: JSON.stringify({ ...liveSettings, rules: [{ min_amount: 10, command: null, tier: null, profile_id: 'deleted-voice', appearance_id: null }] }) }));
  await page.goto('/streamer/?tab=voices');
  const rule = page.getByRole('group', { name: 'Voice rule 1', exact: true });
  await expect(rule.getByRole('combobox', { name: 'Voice', exact: true })).toHaveValue('deleted-voice');
  await expect(rule.getByRole('combobox', { name: 'Voice', exact: true })).toHaveAttribute('aria-invalid', 'true');
  await expect(rule.getByRole('alert')).toHaveText('Choose an available voice profile or remove this rule before saving.');
  await expect(rule.getByRole('combobox', { name: 'Voice', exact: true }).locator('option:checked')).toHaveText('Unavailable voice profile');
  await rule.getByRole('button', { name: 'Remove rule 1', exact: true }).click();
  await expect(rule).toHaveCount(0);
});
