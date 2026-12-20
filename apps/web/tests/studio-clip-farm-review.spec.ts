import { expect, test, type Page } from '@playwright/test';
import { startConfig, type Batch, type Candidate } from '../src/lib/studio-clip-farm';
import { HEART, mockHeart } from './heart-fixture';

const sources = '/api/studio/video/sources';
const id = 'd'.repeat(32),
  path = sources + '/' + id;
const source = {
  id,
  name: 'Stream.webm',
  duration: 70,
  height: 180,
  width: 320,
  has_audio: true,
  media_url: path + '/media',
};
const farm = HEART + path + '/clip-farm';
const batchId = 'b'.repeat(32),
  scan = farm + '/' + batchId;

function candidate(key: string, title: string, start: number): Candidate {
  const end = start + 20;
  return {
    id: key.repeat(32),
    start,
    end,
    peak: start + 8,
    title,
    category: 'trigger',
    ai: false,
    score: 95,
    reason: 'Matched the requested phrase',
    signals: ['hey chat'],
    warnings: [],
    scenes: [{ start, end, regions: {} }],
    spec: null,
    status: 'pending',
    revision: 0,
    files: null,
  };
}

async function openScan(page: Page, resume = false) {
  await mockHeart(page);
  const batch: Batch = {
    id: batchId,
    created_at: new Date().toISOString(),
    settings: startConfig(source.duration, 0),
    language: 'en',
    methods: [],
    total_windows: 1,
    ai_windows: 0,
    warnings: [],
    cue_count: 2,
    cues: [
      { start: 7, end: 9, text: 'Hey chat!' },
      { start: 37, end: 40, text: 'Hey chat, listen!' },
    ],
    clips: [candidate('a', 'Opening joke', 5), candidate('c', 'Late reaction', 35)],
  };
  const history = [{ id: batch.id, count: batch.clips.length, created_at: batch.created_at }];
  await page.route(HEART + sources, (route) => route.fulfill({ json: { sources: [source] } }));
  await page.route(HEART + path, (route) => route.fulfill({ json: source }));
  await page.route(farm + '*', (route) => route.fulfill({ json: { batch, history, last: null } }));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  if (!resume) await page.getByLabel('Recent recordings', { exact: true }).selectOption(id);
  await page.locator('.sve-library').getByRole('button', { name: 'Clip Farm', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Clip Farm', exact: true });
  await expect(dialog.getByRole('button', { name: 'Review · 2 left' })).toBeEnabled();
  return { batch, dialog };
}

async function reopen(page: Page) {
  await page.reload();
  await page.locator('.sve-library').getByRole('button', { name: 'Clip Farm' }).click();
}

function subtitle(name: string) {
  return {
    name,
    mimeType: 'text/plain',
    buffer: Buffer.from('1\n00:00:06,000 --> 00:00:08,000\nSpójrzcie tutaj!\n'),
  };
}

test('a scan in progress reopens with the original criteria and subtitle file', async ({ page }) => {
  const { dialog } = await openScan(page);
  await dialog.getByRole('button', { name: 'Scan', exact: true }).click();
  await dialog.getByLabel('Min seconds').fill('9');
  await dialog.getByLabel('Trigger phrases', { exact: true }).fill('spójrzcie tutaj');
  await dialog.locator('select').filter({ hasText: 'Upload SRT' }).selectOption('file');
  await dialog.getByLabel('Timed subtitle file').setInputFiles(subtitle('mecz.srt'));
  await expect(dialog.getByText(/mecz.srt/)).toBeVisible();
  await reopen(page);
  await expect(dialog.getByLabel('Min seconds')).toHaveValue('9');
  await expect(dialog.getByLabel('Trigger phrases', { exact: true })).toHaveValue('spójrzcie tutaj');
  await expect(dialog.getByText(/mecz.srt/)).toBeVisible();

  await dialog.getByRole('button', { name: 'Review · 2 left' }).click();
  await reopen(page);
  await expect(dialog.getByRole('heading', { name: 'Opening joke' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Scan', exact: true }).click();
  await expect(dialog.getByLabel('Min seconds')).toHaveValue('9');
  await expect(dialog.getByLabel('Trigger phrases', { exact: true })).toHaveValue('spójrzcie tutaj');
  await expect(dialog.getByText(/mecz.srt/)).toBeVisible();
});

test('a rejected subtitle replacement cannot bring back the previous file', async ({ page }) => {
  const { dialog } = await openScan(page);
  await dialog.getByRole('button', { name: 'Scan', exact: true }).click();
  await dialog.locator('select').filter({ hasText: 'Upload SRT' }).selectOption('file');
  const picker = dialog.getByLabel('Timed subtitle file');
  await picker.setInputFiles(subtitle('first.srt'));
  await expect(dialog.getByText(/first.srt/)).toBeVisible();
  await picker.setInputFiles({ ...subtitle('incomplete.srt'), buffer: Buffer.from('unfinished') });
  await expect(dialog.getByRole('alert')).toContainText('No timed lines found');
  await reopen(page);
  await expect(dialog.getByRole('button', { name: 'Choose subtitle file' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Find clips' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Choose an SRT or WebVTT file');
});

test('two tabs recover their own subtitles for the same recording', async ({ page, context }) => {
  const { dialog } = await openScan(page);
  const other = await context.newPage();
  const { dialog: second } = await openScan(other, true);
  for (const [tab, panel, name] of [
    [page, dialog, 'first.srt'],
    [other, second, 'second.srt'],
  ] as const) {
    await panel.getByRole('button', { name: 'Scan', exact: true }).click();
    await panel.locator('select').filter({ hasText: 'Upload SRT' }).selectOption('file');
    await panel.getByLabel('Timed subtitle file').setInputFiles(subtitle(name));
    await expect(panel.getByText(name, { exact: false })).toBeVisible();
    await reopen(tab);
    await expect(panel.getByText(name, { exact: false })).toBeVisible();
  }
  await reopen(page);
  await expect(dialog.getByText(/first.srt/)).toBeVisible();
});

test('an uncommitted clip layout survives refresh but never overrides a new revision', async ({ page }) => {
  const { dialog, batch } = await openScan(page);
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  await dialog.locator('.cf-list button').last().click();
  await button('Layout').click();
  await button('Two cameras').click();
  await reopen(page);
  await expect(button('Two cameras')).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.locator('.cf-list button[aria-current=true]')).toContainText('Late reaction');
  batch.clips[1].revision++;
  await reopen(page);
  await expect(dialog.locator('.cf-list button[aria-current=true]')).toContainText('Opening joke');
  await dialog.locator('.cf-list button').last().click();
  await button('Layout').click();
  await expect(button('Two cameras')).toHaveAttribute('aria-pressed', 'false');
});

test('A and R advance the review and only the accepted revision reaches export', async ({ page }) => {
  const { batch, dialog } = await openScan(page);
  const [first, second] = batch.clips;
  for (const clip of batch.clips) {
    await page.route(scan + '/clips/' + clip.id, (route) => {
      const { status, revision, spec } = route.request().postDataJSON();
      Object.assign(clip, { status, revision: revision + 1, spec });
      return route.fulfill({ json: clip });
    });
  }
  await expect(dialog.getByRole('heading', { name: first.title })).toBeVisible();
  await page.keyboard.press('a');
  await expect(dialog.getByRole('heading', { name: second.title })).toBeVisible();
  await page.keyboard.press('r');
  await expect(dialog.getByRole('heading', { name: '1 accepted · 1 rejected' })).toBeVisible();
  expect(first).toMatchObject({
    status: 'accepted',
    revision: 1,
    spec: { start: first.start, end: first.end },
  });
  expect(second.status).toBe('rejected');
  await expect(dialog.getByText(second.title)).toHaveCount(0);

  const job = { id: 'e'.repeat(32), kind: 'studio_video_farm', status: 'queued' };
  await page.route(scan + '/export', (route) => route.fulfill({ json: job }));
  await page.route(HEART + '/api/jobs/' + job.id, (route) => {
    first.files = { job: job.id, srt: true };
    return route.fulfill({ json: { ...job, status: 'complete', result: { batch_id: batch.id, count: 1 } } });
  });
  const exported = page.waitForRequest(scan + '/export');
  await dialog.getByRole('button', { name: 'Export 1 clip' }).click();
  expect((await exported).postDataJSON()).toEqual({ revisions: { [first.id]: 1 } });
  for (const name of ['MP4', 'SRT']) {
    await expect(dialog.getByRole('link', { name })).toHaveAttribute(
      'href',
      scan + '/files/' + first.id + '/' + name.toLowerCase()
    );
  }
});

test('Find by phrase searches saved captions without starting another transcription', async ({ page }) => {
  const { dialog } = await openScan(page);
  await dialog.getByRole('button', { name: 'Scan', exact: true }).click();
  await dialog.getByRole('button', { name: 'Find by phrase' }).click();
  const phrases = dialog.getByLabel('Trigger phrases', { exact: true });
  await expect(phrases).toBeFocused();
  await phrases.fill('   ');
  await dialog.getByRole('button', { name: 'Find clips' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Enter at least one phrase');
  await phrases.fill('hey chat, listen');
  await page.route(farm, (route) => route.fulfill({ json: { id: 'f'.repeat(32), status: 'queued' } }));
  const rescan = page.waitForRequest(farm);
  await dialog.getByRole('button', { name: 'Find clips' }).click();
  expect((await rescan).postDataJSON()).toMatchObject({
    categories: ['trigger'],
    triggers: ['hey chat', 'listen'],
    transcribe: false,
    reuse_captions: batchId,
    captions: [],
  });
});
