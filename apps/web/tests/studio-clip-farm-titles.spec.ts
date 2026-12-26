import { expect, test } from '@playwright/test';
import { initialSpec, startConfig, type Candidate } from '../src/lib/studio-clip-farm';
import { HEART, mockHeart } from './heart-fixture';

test('rename an exported clip, restore the suggestion and keep review shortcuts outside the input', async ({ page }) => {
  await mockHeart(page);
  const sources = '/api/studio/video/sources';
  const id = 'a'.repeat(32);
  const path = sources + '/' + id;
  const farm = HEART + path + '/clip-farm';
  const source = { id, name: 'Game.webm', duration: 70, height: 180, width: 320,
    has_audio: true, media_url: path + '/media' };
  const settings = startConfig(source.duration, 0);
  const title = 'A last second save';
  const clip: Candidate = {
    id: 'b'.repeat(32), start: 5, end: 25, peak: 12, title, suggested_title: title,
    score: 85, ai: false, category: 'clutch', reason: 'Matched the caption', signals: ['one hp'],
    warnings: [], scenes: [{ start: 5, end: 25, regions: {} }], spec: null,
    status: 'accepted', revision: 1, files: { job: 'd'.repeat(32), srt: false },
  };
  clip.spec = initialSpec(clip, settings, settings.format, settings.layout);
  const batch = { id: 'c'.repeat(32), clips: [clip], settings, created_at: new Date().toISOString(),
    cue_count: 0, ai_windows: 0, total_windows: 0, methods: [], language: 'en', warnings: [] };
  const history = [{ id: batch.id, created_at: batch.created_at, count: 1 }];
  await page.route(HEART + sources, route => route.fulfill({ json: { sources: [source] } }));
  await page.route(HEART + path, route => route.fulfill({ json: source }));
  await page.route(farm + '*', route => route.fulfill({ json: { batch, history, last: null } }));
  const updates: unknown[] = [];
  await page.route(farm + '/' + batch.id + '/clips/' + clip.id, route => {
    const data = route.request().postDataJSON();
    updates.push(data);
    Object.assign(clip, data, { revision: data.revision + 1 });
    return route.fulfill({ json: clip });
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  await page.getByLabel('Recent recordings', { exact: true }).selectOption(id);
  await page.locator('.sve-library').getByRole('button', { name: 'Clip Farm', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Clip Farm', exact: true });
  await dialog.getByRole('button', { name: /^Review ·/ }).click();
  const edit = dialog.getByRole('button', { name: 'Edit title' });
  const field = dialog.getByRole('textbox', { name: 'Clip title' });
  await edit.click();
  await expect(field).toHaveValue(title);
  await field.press('ControlOrMeta+a');
  await field.pressSequentially('Arara');
  await field.press('Escape');
  await expect(dialog.getByRole('heading', { name: title })).toBeVisible();
  expect(updates).toEqual([]);
  await edit.click();
  await field.fill('  Ostatnia   szansa!  ');
  await dialog.getByRole('button', { name: 'Save title' }).click();
  await expect(dialog.getByRole('heading', { name: 'Ostatnia szansa!' })).toBeVisible();
  expect(updates).toEqual([{ title: 'Ostatnia szansa!', status: 'accepted', revision: 1, spec: clip.spec }]);
  await edit.click();
  await dialog.getByRole('button', { name: 'Use suggestion' }).click();
  await expect(field).toHaveValue(title);
  await dialog.getByRole('button', { name: /^Exports ·/ }).click();
  await expect(dialog.locator('.cf-export-item')).toContainText(title);
  expect(updates[1]).toMatchObject({ title, revision: 2, status: 'accepted' });
});
