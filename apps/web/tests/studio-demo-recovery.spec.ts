import { test, expect, type Page } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';

async function demo(page: Page) {
  await mockHeart(page);
  await page.route(HEART + '/api/studio/video/sources', (r) => r.fulfill({ json: { sources: [] } }));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  const open = page.getByRole('button', { name: 'Product demo', exact: true });
  await open.click();
  const view = page.getByRole('dialog', { name: 'Product demo', exact: true });
  const button = (name: string) => view.getByRole('button', { name, exact: true });
  const caption = view.getByLabel('Step caption');
  const autosaved = view.getByText(/^Autosaved ·/);
  return { open, view, button, caption, autosaved };
}

async function addScreen(page: Page, view: Awaited<ReturnType<typeof demo>>['view']) {
  const picture = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 480;
    c.height = 270;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#101020';
    ctx.fillRect(0, 0, c.width, c.height);
    return c.toDataURL().split(',')[1];
  });
  await view
    .getByLabel('Choose demo screenshots')
    .setInputFiles({ name: 'step.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
}

test('reopening a demo resumes the working copy separately from an explicit draft', async ({ page }) => {
  const { open, view, button, caption, autosaved } = await demo(page);
  await addScreen(page, view);
  await caption.fill('Original');
  await button('Save draft').click();
  await expect(view.getByText(/Project saved in this browser/)).toBeVisible();
  await caption.fill('Updated');
  await button('Story').click();
  await view.getByText('Suggest text with local AI').click();
  await view.getByLabel('What should viewers learn?').fill('Explain the price change');
  await button('Export').click();
  await view.getByLabel('Resolution').selectOption('1080');
  await button('Close dialog').click();
  await page.reload();
  await open.click();
  await expect(view.getByLabel('Resolution')).toHaveValue('1080');
  await button('Story').click();
  await expect(view.getByLabel('What should viewers learn?')).toHaveValue('Explain the price change');
  await button('Screens').click();
  await expect(caption).toHaveValue('Updated');
  await expect(autosaved).toBeVisible();
  await button('Open saved').click();
  await expect(caption).toHaveValue('Original');
  await view.getByText(/^Working copy ·/).click();
  page.once('dialog', (d) => d.accept());
  await button('Start a new demo').click();
  await expect(caption).toHaveCount(0);
  await button('Close dialog').click();
  await open.click();
  await expect(button('Open saved')).toBeVisible();
  await expect(caption).toHaveCount(0);
});

test('a second demo editor cannot silently overwrite a working copy', async ({ page, context }) => {
  const a = await demo(page);
  await addScreen(page, a.view);
  await a.caption.fill('Shared');
  await a.button('Close dialog').click();
  await a.open.click();
  await expect(a.caption).toHaveValue('Shared');
  const b = await demo(await context.newPage());
  await expect(b.caption).toHaveValue('Shared');
  await a.caption.fill('First');
  await a.button('Close dialog').click();
  await b.caption.fill('Second');
  await expect(b.view.getByRole('alert')).toContainText('Another tab changed');
  await a.open.click();
  await expect(a.caption).toHaveValue('First');
});
