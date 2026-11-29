import {expect, test, type Page} from '@playwright/test';
import {mockLiveExtras} from './live-extras-fixture';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '';
const walkthrough = (page: Page) => page.locator('dialog[open][aria-labelledby="screen-walkthrough-title"]');

async function checkAndClose(page: Page, tourId: string) {
  const dialog = walkthrough(page);
  await expect(dialog.locator('.screen-tour')).toHaveAttribute('data-tour', tourId);
  await expect(dialog.locator('.streamer-story-stage[data-beat]')).toBeVisible();
  await dialog.getByRole('button', {name: 'Close walkthrough', exact: true}).click();
  await expect(dialog).toHaveCount(0);
}

async function replay(page: Page, tourId: string) {
  await page.getByRole('button', {name: 'Show me how', exact: true}).click();
  await checkAndClose(page, tourId);
}

test('each first queue view opens its own storyboard while held alerts remain private', async ({page}) => {
  const live = await mockLiveExtras(page, {automaticGuides: true});
  await page.goto(prefix + '/streamer/?tab=queue');
  await checkAndClose(page, 'streamer-queue');

  const selector = page.getByRole('combobox', {name: 'Queue view'});
  for (const [view, tourId] of [
    ['pending', 'streamer-queue-pending'],
    ['all', 'streamer-queue-activity'],
    ['audio', 'streamer-voice-errors'],
  ]) {
    await selector.focus();
    await selector.selectOption(view);
    await checkAndClose(page, tourId);
    await expect(selector).toHaveValue(view);
  }

  await selector.selectOption('pending');
  // Wait past the first-visit delay to distinguish a revisit from an automatic opening.
  await page.waitForTimeout(650);
  await expect(walkthrough(page)).toHaveCount(0);
  await replay(page, 'streamer-queue-pending');
  expect(live.items.filter(item => item.status === 'held')).toHaveLength(2);
  expect(live.requests).toEqual([]);
  expect(live.donations).toEqual([]);
});

test('changing the canvas content opens its own first-visit guide directly from the overlay tab', async ({page}) => {
  const live = await mockLiveExtras(page, {automaticGuides: true});
  await page.goto(prefix + '/streamer/?tab=overlay');
  await checkAndClose(page, 'streamer-overlay');

  const selector = page.getByRole('combobox', {name: 'Show in preview'});
  for (const [content, tourId] of [
    ['donation', 'streamer-canvas-donation'],
    ['reply', 'streamer-canvas-reply'],
  ]) {
    await selector.focus();
    await selector.selectOption(content);
    await checkAndClose(page, tourId);
    await expect(selector).toHaveValue(content);
  }

  await selector.selectOption('donation');
  await page.waitForTimeout(650);
  await expect(walkthrough(page)).toHaveCount(0);
  await replay(page, 'streamer-canvas-donation');
  expect(live.requests).toEqual([]);
  expect(live.donations).toEqual([]);
});

test('Dashboard help follows the most recently opened task and returns to the previous open task on close', async ({page}) => {
  const live = await mockLiveExtras(page);
  await page.goto(prefix + '/streamer/?tab=dashboard');

  await page.getByRole('button', {name: 'New goal', exact: true}).click();
  const goalName = page.getByRole('textbox', {name: 'Goal name'});
  await goalName.fill('New microphone');
  await replay(page, 'streamer-goal');

  const widgets = page.getByRole('region', {name: 'OBS stream widgets'});
  const latest = widgets.locator('summary').filter({hasText: 'Latest supporter'});
  const total = widgets.locator('summary').filter({hasText: 'Contribution total'});
  await latest.click();
  await replay(page, 'streamer-dashboard-recent-supporter');
  await total.click();
  await expect(widgets.locator('details[open]')).toHaveCount(2);
  await replay(page, 'streamer-dashboard-contribution-total');

  const testForm = page.locator('details.sd-sandbox');
  await page.getByRole('button', {name: 'Set up test alert', exact: true}).click();
  await expect(testForm).toHaveJSProperty('open', true);
  await replay(page, 'streamer-obs-test');
  await testForm.locator('summary').first().click();
  await replay(page, 'streamer-dashboard-contribution-total');

  await total.click();
  await replay(page, 'streamer-dashboard-recent-supporter');
  await latest.click();
  await replay(page, 'streamer-goal');
  await expect(goalName).toHaveValue('New microphone');
  expect(live.requests).toEqual([]);
  expect(live.donations).toEqual([]);
});
