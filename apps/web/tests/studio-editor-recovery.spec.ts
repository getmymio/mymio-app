import { expect, test, type Page } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';
import { mockSeekableStudioAudio } from './studio-media-fixture';

const path = '/api/studio/video/sources';
const first = 'a'.repeat(32),
  second = 'b'.repeat(32);
const recordings = [first, second].map((id) => ({
  id,
  name: id[0] + '.mov',
  duration: 40,
  width: 320,
  height: 180,
  has_audio: true,
  media_url: path + '/' + id + '/media',
}));
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
async function launch(page: Page, resume = false) {
  await mockHeart(page);
  await mockSeekableStudioAudio(page, path + '/*/media', 40);
  await page.route(HEART + path, (route) => route.fulfill({ json: { sources: recordings } }));
  for (const source of recordings)
    await page.route(HEART + path + '/' + source.id, (route) => route.fulfill({ json: source }));
  await page.route(HEART + path + '/*/versions', (r) => r.fulfill({ json: { versions: [] } }));
  await page.goto('/studio/editor/?tool=video');
  if (resume) return;
  await page.getByLabel('Recent recordings', { exact: true }).selectOption(first);
  await page.getByText('Exact times', { exact: true }).click();
}
test('unfinished trim, cursor, undo and recovery copy survive reload independently of named versions', async ({
  page,
}) => {
  await launch(page);
  await page.getByLabel('Out point', { exact: true }).fill('12');
  await button(page, 'Add to edit').click();
  await button(page, 'Trim cut 1').click();
  const title = page.getByRole('textbox', { name: 'Cut name' });
  await title.fill('Otwarcie — mojego filmu');
  await page.getByLabel('Out point', { exact: true }).fill('11.5');
  await page.locator('.sve-monitor video').evaluate((el) => {
    (el as HTMLVideoElement).currentTime = 4;
  });
  await expect(page.getByLabel('Source time')).toContainText('0:04');
  await page.reload();
  await expect(title).toHaveValue('Otwarcie — mojego filmu');
  await expect(page.getByLabel('Out point', { exact: true })).toHaveValue('11.5');
  await expect(page.getByLabel('Source time')).toContainText('0:04');
  await expect(button(page, 'Undo')).toBeEnabled();
  await button(page, 'Save cut').click();
  await expect(page.locator('.sve-cuts')).toContainText('Otwarcie');
  await expect(button(page, 'Saved versions')).toContainText('· Saved');
  await button(page, 'Saved versions').click();
  await button(page, 'Recover previous edit').click();
  await button(page, 'Restore autosave').click();
  await expect(page.locator('.sve-cuts')).toContainText('Cut 1');
});
test('setup and input points stay with each recording and never dispatch an action', async ({ page }) => {
  await launch(page);
  const inPoint = page.getByLabel('In point', { exact: true });
  const recent = page.getByLabel('Recent recordings', { exact: true });
  const brief = page.getByLabel(/What should the clips focus on/);
  await inPoint.fill('3');
  await tab(page, 'Tools').click();
  await button(page, 'Make an edit draft').click();
  await page.getByText('Customize highlights', { exact: true }).click();
  await brief.fill('A final punchline');
  await page.keyboard.press('Escape');
  await recent.selectOption(second);
  await page.getByText('Exact times', { exact: true }).click();
  await expect(inPoint).toHaveValue('0:00');
  await tab(page, 'Tools').click();
  await button(page, 'Make an edit draft').click();
  await page.getByText('Customize highlights', { exact: true }).click();
  await expect(brief).toHaveValue('');
  await page.keyboard.press('Escape');
  await recent.selectOption(first);
  await expect(inPoint).toHaveValue('3');
  await page.reload();
  await expect(tab(page, 'Tools')).toHaveAttribute('aria-selected', 'true');
  await button(page, 'Make an edit draft').click();
  await page.getByText('Customize highlights', { exact: true }).click();
  await expect(brief).toHaveValue('A final punchline');
});
test('a stale editor tab can recover its own version without replacing the shared timeline', async ({ page, context }) => {
  await launch(page);
  await expect(button(page, 'Saved versions')).toContainText('· Saved');
  const other = await context.newPage();
  await launch(other, true);
  await expect(other.getByLabel('Out point', { exact: true })).toBeVisible();
  await page.getByLabel('Out point', { exact: true }).fill('12');
  await button(page, 'Add to edit').click();
  await expect(page.locator('.sve-cuts')).toContainText('0:12');
  await expect(button(page, 'Saved versions')).toContainText('· Saved');
  await other.getByLabel('Out point', { exact: true }).fill('21');
  await button(other, 'Add to edit').click();
  await expect(other.getByText(/Another tab changed this edit/)).toBeVisible();
  await other.reload();
  await expect(other.locator('.sve-cuts')).toContainText('0:21');
  await page.reload();
  await expect(page.locator('.sve-cuts')).toContainText('0:12');
});
test('a browser quota failure can recover the timeline from IndexedDB', async ({ page }) => {
  await launch(page);
  await page.evaluate((id) => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('mymio:studio-video:v1:') && key.endsWith(id))
        throw new DOMException('Full', 'QuotaExceededError');
      set.call(this, key, value);
    };
  }, first);
  await page.getByLabel('Out point', { exact: true }).fill('10');
  await button(page, 'Add to edit').click();
  await expect(button(page, 'Saved versions')).toContainText('Saved locally');
  await page.reload();
  await expect(page.locator('.sve-cuts')).toContainText('Cut 1');
});
