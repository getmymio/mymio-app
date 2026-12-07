import { expect, test, type BrowserContext, type Locator } from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const avatarPage = `${prefix}/facecast-v2/index.html?tab=avatar`;

async function stubStyle(context: BrowserContext) {
  await context.route('**/api/facecast/v2/effects-style', route =>
    route.fulfill({ json: { style: 'ANIME_LIVE2D' } }));
}

async function sampleAvatar(canvas: Locator) {
  return canvas.evaluate((node: HTMLCanvasElement) => {
    const context = node.getContext('2d')!;
    const background = [...context.getImageData(10, 10, 1, 1).data];
    const keyed = background[0] === 0 && background[1] === 255 && background[2] === 0;
    const face = context.getImageData(512, 280, 256, 176).data;
    let colours = 0;
    let samples = 0;
    for (let i = 0; i < face.length; i += 28) {
      const red = face[i], green = face[i + 1], blue = face[i + 2];
      // Ignore transparency and residual anti-aliased outlines over chroma key green.
      if (face[i + 3] < 240 || (keyed && green > red && green > blue)) continue;
      colours += Math.max(red, green, blue) - Math.min(red, green, blue);
      samples++;
    }
    return { background, chroma: samples > 100 ? colours / samples : 255 };
  });
}

test('Facecast V2 colour controls update the preview, survive reload, and reset together', async ({ page, context }) => {
  await stubStyle(context);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(avatarPage);

  const stage = page.locator('#facecast-canvas');
  const controls = page.locator('.v2-colour-controls');
  const filter = controls.getByRole('combobox', { name: 'Colour filter' });
  const reset = controls.getByRole('button', { name: 'Reset colour & lighting' });
  await expect(stage).toHaveAttribute('data-bundled-avatar', 'HANA');
  await expect(filter).toBeHidden();
  await controls.getByText('Colour & lighting', { exact: true }).click();
  await expect(filter.locator('option')).toHaveText([
    'Original', 'Warm', 'Cool', 'Monochrome', 'Soft pastel', 'Vivid', 'Sepia', 'Noir',
  ]);
  await expect(reset).toBeDisabled();
  const original = await sampleAvatar(stage);
  expect(original.chroma).toBeGreaterThan(4);
  expect(original.background).toEqual([0, 0, 0, 0]);

  await filter.selectOption('monochrome');
  await expect.poll(async () => (await sampleAvatar(stage)).chroma).toBeLessThan(2);
  const adjustments = [
    ['Brightness', 'End', '100', '+100'],
    ['Contrast', 'Home', '-100', '-100'],
    ['Gamma', 'End', '250', '2.50'],
    ['Shadows', 'End', '100', '+100'],
    ['Hue', 'Home', '-180', '-180°'],
    ['Saturation', 'End', '100', '+100'],
  ] as const;
  for (const [name, key, value, readout] of adjustments) {
    const slider = controls.getByRole('slider', { name, exact: true });
    await slider.press(key);
    await expect(slider).toHaveValue(value);
    await expect(slider).toHaveAttribute('aria-valuetext', readout);
  }

  await page.reload();
  await controls.getByText('Colour & lighting', { exact: true }).click();
  await expect(filter).toHaveValue('monochrome');
  for (const [name, , value] of adjustments) {
    await expect(controls.getByRole('slider', { name, exact: true })).toHaveValue(value);
  }
  await reset.click();
  await expect(filter).toHaveValue('original');
  for (const [name] of adjustments) {
    await expect(controls.getByRole('slider', { name, exact: true })).toHaveValue(name === 'Gamma' ? '100' : '0');
  }
  await expect(reset).toBeDisabled();
  await expect.poll(async () => (await sampleAvatar(stage)).chroma).toBeGreaterThan(4);
});

test('OBS loads the published avatar colours without tinting the chroma key background', async ({ page, context, browser }) => {
  let output: Record<string, unknown> | null = null;
  async function exposeOutput(profile: BrowserContext) {
    await profile.route('**/api/facecast/v2/output', route => {
      if (route.request().method() === 'PUT') output = route.request().postDataJSON().output;
      return route.fulfill({ json: { output, revision: output ? 'published-colour' : null } });
    });
  }

  await stubStyle(context);
  await exposeOutput(context);
  await page.goto(avatarPage);
  const stage = page.locator('#facecast-canvas');
  await expect(stage).toHaveAttribute('data-bundled-avatar', 'HANA');
  const controls = page.locator('.v2-colour-controls');
  await controls.getByText('Colour & lighting', { exact: true }).click();
  await controls.getByRole('combobox', { name: 'Colour filter' }).selectOption('monochrome');
  await controls.getByRole('slider', { name: 'Gamma', exact: true }).press('ArrowRight');
  await page.getByRole('tab', { name: 'Output', exact: true }).click();
  await page.getByRole('combobox', { name: 'Background', exact: true }).selectOption('green');
  await page.getByRole('button', { name: 'Use in OBS', exact: true }).click();
  await expect(page.locator('#output-status')).toContainText('Avatar saved for OBS');
  expect(output).toMatchObject({ background: 'green', avatarColour: { filter: 'monochrome', gamma: 101 } });
  const outputUrl = await page.getByRole('textbox', { name: 'OBS Browser Source URL' }).inputValue();

  const obs = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await stubStyle(obs);
    await exposeOutput(obs);
    const capture = await obs.newPage();
    await capture.goto(outputUrl);
    const canvas = capture.locator('#facecast-canvas');
    await expect(canvas).toHaveAttribute('data-bundled-avatar', 'HANA');
    await expect.poll(async () => (await sampleAvatar(canvas)).chroma).toBeLessThan(2);
    expect((await sampleAvatar(canvas)).background).toEqual([0, 255, 0, 255]);
  } finally {
    await obs.close();
  }
});
