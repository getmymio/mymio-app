import { expect, test, type Page } from '@playwright/test';

const facecast = `${process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live'}/facecast-v2/index.html`;

test('V2 OBS keeps the configured frame-rate target across browser profiles', async ({ page, browser }) => {
  let output: { fps?: number } | null = null;
  let revision = 0;
  let olderHeart = true;
  const setup = async (browserPage: Page) => {
    await browserPage.route('**/api/facecast/v2/effects-style', route =>
      route.fulfill({ json: { style: 'ANIME_LIVE2D' } }));
    await browserPage.route('**/api/facecast/v2/output', route => {
      if (route.request().method() === 'PUT') {
        const requested = route.request().postDataJSON().output;
        if (olderHeart && requested.fps) return route.fulfill({ status: 422, json: {
          detail: 'Choose a valid avatar and output settings in Facecast, then publish again.',
        } });
        output = requested;
        revision++;
      }
      return route.fulfill({ json: { output, revision: String(revision) } });
    });
    await browserPage.routeWebSocket(/\/ws\/(events|facecast\/v2\/tracking)\?/, socket => {
      socket.send(JSON.stringify({ type: 'tracking_status', active: false }));
    });
  };

  await setup(page);
  await page.goto(`${facecast}?tab=output`);
  await page.getByLabel('Frame rate target').selectOption('60');
  await page.getByRole('button', { name: 'Use in OBS' }).click();
  await expect(page.locator('#output-status')).toContainText('Copy the avatar URL above to use 60 FPS');
  expect(output).toBeNull();

  const outputLink = page.getByLabel('OBS Browser Source URL');
  const linkedUrl = await outputLink.inputValue();
  expect(JSON.parse(new URLSearchParams(new URL(linkedUrl).hash.slice(1)).get('avatar')!).fps).toBe(60);
  const profile = await browser.newContext();
  try {
    const obs = await profile.newPage();
    await setup(obs);
    await obs.goto(linkedUrl);
    await expect(obs.locator('#preview-spec')).toContainText('60 FPS');

    olderHeart = false;
    await page.getByRole('button', { name: 'Use in OBS' }).click();
    await expect(page.locator('#output-status')).toContainText('Avatar saved for OBS');
    expect(output).toMatchObject({ fps: 60 });
    const sharedUrl = await outputLink.inputValue();
    expect(new URL(sharedUrl).hash).toBe('');
    await obs.goto(sharedUrl);
    await expect(obs.locator('#preview-spec')).toContainText('60 FPS');

    await page.getByLabel('Frame rate target').selectOption('30');
    await page.getByRole('button', { name: 'Use in OBS' }).click();
    await expect(page.locator('#output-status')).toContainText('Avatar saved for OBS');
    expect(output).not.toHaveProperty('fps');
    await obs.reload();
    await expect(obs.locator('#preview-spec')).toContainText('30 FPS');
  } finally {
    await profile.close();
  }
});
