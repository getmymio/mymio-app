import { expect, test, type Locator } from '@playwright/test';
import appearanceOptions from '../../live/facecast-v2/appearanceStyleOptionsV2.json';
import { styleRegistryV2 } from '../../live/facecast-v2/styleRegistryV2';
import { appearancePresetsV2 } from '../../live/facecast-v2/appearancePresetsV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const v2 = `${prefix}/facecast-v2/index.html?tab=avatar`;

async function portraitFingerprint(canvas: Locator) {
  return canvas.evaluate((node: HTMLCanvasElement) => {
    const pixels = node.getContext('2d')!.getImageData(0, 0, node.width, node.height).data;
    let shown = 0, hash = 2166136261;
    for (let index = 0; index < pixels.length; index += 16) {
      if (pixels[index + 3] < 64) continue;
      shown++;
      for (let offset = 0; offset < 4; offset++) hash = Math.imul(hash ^ pixels[index + offset], 16777619);
    }
    return shown > 100 ? hash : 0;
  });
}

test('personal designs retain posed neck adjustments when reopened', async ({ page }) => {
  await page.route('**/api/facecast/v2/effects-style', route => {
    const style = route.request().method() === 'PUT' ? route.request().postDataJSON().style : 'ANIME_LIVE2D';
    return route.fulfill({ json: { style } });
  });
  await page.goto(v2);
  const gallery = page.getByRole('region', { name: 'Avatar art styles' });
  const designer = page.getByRole('dialog', { name: 'Design an avatar' });
  await gallery.getByRole('button', { name: 'Art styles', exact: true }).click();
  const styles = gallery.getByRole('group', { name: 'Available art styles' });
  await styles.getByRole('button', { name: 'Japanese Anime', exact: true }).click();
  await gallery.getByRole('button', { name: 'Design an avatar', exact: true }).click();
  await expect(designer.getByLabel('Custom skin tone')).toHaveValue(appearancePresetsV2.ANIME_LIVE2D.female.colors.primary);
  await designer.getByText('Neck fit', { exact: true }).click();
  const length = designer.getByRole('slider', { name: 'Neck length' });
  const width = designer.getByRole('slider', { name: 'Neck width' });
  const previewPose = designer.getByRole('combobox', { name: 'Preview head pose' });
  const preview = designer.locator('canvas');
  await expect.poll(() => portraitFingerprint(preview)).not.toBe(0);
  const neutral = await portraitFingerprint(preview);
  await previewPose.selectOption('right');
  await expect.poll(() => portraitFingerprint(preview)).not.toBe(neutral);
  const turned = await portraitFingerprint(preview);
  await length.press('End');
  await width.press('Home');
  await expect.poll(() => portraitFingerprint(preview)).not.toBe(turned);
  await expect(length).toHaveAttribute('aria-valuetext', 'Longer (100)');
  await expect(width).toHaveAttribute('aria-valuetext', 'Narrower (100)');
  await designer.getByLabel('Avatar name').fill('My edited avatar');
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await expect(designer).toBeHidden();

  await styles.getByRole('button', { name: 'Warm Cartoon', exact: true }).click();
  await gallery.getByRole('button', { name: 'Design an avatar', exact: true }).click();
  await designer.getByLabel('Avatar name').fill('My second avatar');
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await expect(designer).toBeHidden();

  await page.reload();
  const saved = gallery.getByLabel('Saved designs');
  await expect(saved.locator('option:checked')).toContainText('My second avatar');
  await saved.selectOption({ label: 'My edited avatar · Anime' });
  await expect(gallery.getByRole('status')).toHaveText('My edited avatar selected.');
  await gallery.getByRole('button', { name: 'Edit your design', exact: true }).click();
  await expect(designer.getByLabel('Avatar name')).toHaveValue('My edited avatar');
  await designer.getByText('Neck fit', { exact: true }).click();
  await expect(length).toHaveValue('100');
  await expect(width).toHaveValue('-100');
  await expect(previewPose).toHaveValue('center');
});

test('personal outfits remain independent and publish the chosen design', async ({ page }) => {
  let published: Record<string, unknown> | null = null;
  const style = 'KAWAII_KOREAN';
  await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({ json: { style } }));
  await page.route('**/api/facecast/v2/output', route => {
    if (route.request().method() === 'PUT') published = route.request().postDataJSON().output;
    return route.fulfill({ json: { output: published, revision: 'personal-outfit' } });
  });
  await page.goto(v2);
  const gallery = page.getByRole('region', { name: 'Avatar art styles' });
  const library = page.getByRole('dialog', { name: 'My avatars' });
  const designer = page.getByRole('dialog', { name: 'Design an avatar' });
  const starter = appearancePresetsV2[style].female;

  async function importDraft(name: string) {
    await gallery.getByRole('button', { name: 'My avatars', exact: true }).click();
    await library.getByLabel('Import avatar JSON').setInputFiles({
      name: 'personal-avatar.facecast.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({
        format: 'mymio.facecast-avatar', version: 3, design: { ...starter, style, name },
      })),
    });
    await expect(designer.getByLabel('Avatar name')).toHaveValue(name);
  }

  await importDraft('Original outfit');
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await expect(designer).toBeHidden();
  await importDraft('Weekend outfit');
  await designer.getByText('Style details', { exact: true }).click();
  const outfit = '#566ca4';
  const clothes = 'patchwork-coat';
  const lighting = 'back-light';
  const pattern = appearanceOptions[style].patterns[1].id;
  await designer.getByLabel('Clothing style').selectOption(clothes);
  await designer.getByLabel('Outfit color').fill(outfit);
  await designer.getByRole('combobox', { name: 'Lighting', exact: true }).selectOption(lighting);
  await designer.getByRole('combobox', { name: 'Outfit pattern', exact: true }).selectOption(pattern);
  await designer.getByText('Face and hair details', { exact: true }).click();
  await expect(designer.getByLabel('Lip shape')).toHaveValue(String(starter.parts.lip));
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await expect(designer).toBeHidden();

  await page.reload();
  const saved = gallery.getByLabel('Saved designs');
  const original = 'Original outfit · Korean Kawaii';
  const weekend = 'Weekend outfit · Korean Kawaii';
  await expect(saved.locator('option:checked')).toHaveText(weekend);
  await saved.selectOption({ label: original });
  await expect(gallery.getByRole('status')).toHaveText('Original outfit selected.');
  await saved.selectOption({ label: weekend });
  await expect(gallery.getByRole('status')).toHaveText('Weekend outfit selected.');
  await page.getByRole('tab', { name: 'Output', exact: true }).click();
  await page.getByRole('button', { name: 'Use in OBS', exact: true }).click();
  await expect(page.locator('#output-status')).toContainText('Avatar saved for OBS');
  expect(published).toMatchObject({
    avatar: 'studio', studioDesign: {
      name: 'Weekend outfit', style, parts: { clothes, lip: starter.parts.lip },
      colors: { secondary: outfit }, art: { lighting, pattern },
    },
  });
});

test('all V2 styles preview both bodies with independently mixed features', async ({ page }) => {
  await page.goto(v2);
  await page.getByRole('button', { name: 'Design an avatar', exact: true }).click();
  const designer = page.getByRole('dialog', { name: 'Design an avatar' });
  const stylePicker = designer.getByRole('combobox', { name: 'Art style' });
  const preview = designer.locator('canvas');
  const woman = designer.getByRole('radio', { name: 'Woman' });
  const man = designer.getByRole('radio', { name: 'Man', exact: true });

  await expect(stylePicker.locator('option')).toHaveCount(styleRegistryV2.length);
  await expect.poll(() => portraitFingerprint(preview)).not.toBe(0);
  let signature = await portraitFingerprint(preview);

  for (const style of styleRegistryV2) {
    if (await stylePicker.inputValue() !== style.id) {
      await stylePicker.selectOption(style.id);
      await expect.poll(() => portraitFingerprint(preview)).not.toBe(signature);
      signature = await portraitFingerprint(preview);
    }
    await man.check();
    await expect.poll(() => portraitFingerprint(preview)).not.toBe(signature);
    signature = await portraitFingerprint(preview);
    await woman.check();
    await expect.poll(() => portraitFingerprint(preview)).not.toBe(signature);
    signature = await portraitFingerprint(preview);
  }

  await designer.getByRole('button', { name: 'Very deep', exact: true }).click();
  await expect(designer.getByLabel('Custom skin tone')).toHaveValue('#38251f');
  await designer.getByRole('combobox', { name: 'Hair style' }).selectOption('locs');
  await designer.getByText('Face and hair details', { exact: true }).click();
  await designer.getByRole('combobox', { name: 'Eye shape' }).selectOption('monolid');
  await designer.getByRole('combobox', { name: 'Nose shape' }).selectOption('broad');
  await man.check();
  await stylePicker.selectOption('MASCOT_BADGE');
  await expect(designer.getByLabel('Custom skin tone')).toHaveValue('#38251f');
  await expect(designer.getByRole('combobox', { name: 'Hair style' })).toHaveValue('locs');
  await expect(designer.getByRole('combobox', { name: 'Eye shape' })).toHaveValue('monolid');
  await expect(designer.getByRole('combobox', { name: 'Nose shape' })).toHaveValue('broad');

  await designer.getByRole('button', { name: 'Cancel' }).click();
  await expect(designer).toBeHidden();
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
});

test('a custom style and palette can be reopened and edited', async ({ page }) => {
  await page.route('**/api/facecast/v2/effects-style', route => {
    const style = route.request().method() === 'PUT' ? route.request().postDataJSON().style : 'KAWAII_JAPANESE';
    return route.fulfill({ json: { style } });
  });
  await page.goto(v2);
  await page.getByRole('button', { name: 'Design an avatar', exact: true }).click();
  const designer = page.getByRole('dialog', { name: 'Design an avatar' });
  await designer.getByRole('combobox', { name: 'Art style' }).selectOption('KAWAII_KOREAN');
  await designer.getByRole('radio', { name: 'Man', exact: true }).check();
  await designer.getByLabel('Custom skin tone').fill('#806154');
  await designer.getByText('Style details', { exact: true }).click();
  const koreanArt = appearanceOptions.KAWAII_KOREAN;
  const finish = designer.getByLabel('Artwork finish');
  const detail = designer.getByLabel('Drawn detail');
  const lighting = designer.getByRole('combobox', { name: 'Lighting', exact: true });
  const pattern = designer.getByRole('combobox', { name: 'Outfit pattern', exact: true });
  const outline = designer.getByRole('slider', { name: 'Outline thickness' });
  const accents = designer.getByRole('slider', { name: koreanArt.accentLabel });
  await finish.selectOption(koreanArt.finishes[1].id);
  await detail.selectOption(koreanArt.details[1].id);
  await lighting.selectOption('side-light');
  await pattern.selectOption(koreanArt.patterns[1].id);
  await outline.press('End');
  await accents.press('Home');
  await designer.getByLabel('Clothing style').selectOption('robes');
  await designer.getByLabel('Outfit color').fill('#325677');
  await designer.getByLabel('Trim color').fill('#dd9580');
  await designer.getByText('Face and hair details', { exact: true }).click();
  await designer.getByLabel('Cheek and lip color').fill('#bb655e');
  await designer.getByLabel('Art style').selectOption('MANGA_INK');
  await expect(finish).toHaveValue('default');
  await expect(outline).toHaveValue('50');
  await designer.getByLabel('Art style').selectOption('KAWAII_KOREAN');
  await expect(finish).toHaveValue(koreanArt.finishes[1].id);
  await expect(detail).toHaveValue(koreanArt.details[1].id);
  await expect(lighting).toHaveValue('side-light');
  await expect(pattern).toHaveValue(koreanArt.patterns[1].id);
  await designer.getByLabel('Avatar name').fill('My pastel studio look');
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await expect(designer).toBeHidden();
  await page.reload();
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-avatar-art-style', 'KAWAII_KOREAN');
  await page.getByRole('button', { name: 'Edit your design', exact: true }).click();
  await expect(designer.getByRole('combobox', { name: 'Art style' })).toHaveValue('KAWAII_KOREAN');
  await expect(designer.getByRole('radio', { name: 'Man', exact: true })).toBeChecked();
  await expect(designer.getByLabel('Custom skin tone')).toHaveValue('#806154');
  await expect(designer.getByLabel('Avatar name')).toHaveValue('My pastel studio look');
  await designer.getByText('Style details', { exact: true }).click();
  await expect(finish).toHaveValue(koreanArt.finishes[1].id);
  await expect(detail).toHaveValue(koreanArt.details[1].id);
  await expect(lighting).toHaveValue('side-light');
  await expect(pattern).toHaveValue(koreanArt.patterns[1].id);
  await expect(outline).toHaveValue('100');
  await expect(accents).toHaveValue('0');
  await expect(designer.getByLabel('Clothing style')).toHaveValue('robes');
  await expect(designer.getByLabel('Outfit color')).toHaveValue('#325677');
  await expect(designer.getByLabel('Trim color')).toHaveValue('#dd9580');
  await designer.getByText('Face and hair details', { exact: true }).click();
  await expect(designer.getByLabel('Cheek and lip color')).toHaveValue('#bb655e');
  await designer.getByRole('button', { name: 'Reset artwork settings' }).click();
  await expect(finish).toHaveValue('default');
  await expect(detail).toHaveValue('default');
  await expect(lighting).toHaveValue('default');
  await expect(pattern).toHaveValue('default');
  await expect(outline).toHaveValue('50');
  await expect(accents).toHaveValue('50');
  await expect(designer.getByLabel('Clothing style')).toHaveValue('robes');
});

test('every art style previews its finishes, details, lighting, patterns and palettes', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto(v2);
  await page.getByRole('button', { name: 'Design an avatar', exact: true }).click();
  const designer = page.getByRole('dialog', { name: 'Design an avatar' });
  await designer.getByText('Style details', { exact: true }).click();
  const stylePicker = designer.getByLabel('Art style');
  const finish = designer.getByLabel('Artwork finish');
  const detail = designer.getByLabel('Drawn detail');
  const lighting = designer.getByRole('combobox', { name: 'Lighting', exact: true });
  const pattern = designer.getByRole('combobox', { name: 'Outfit pattern', exact: true });
  const preview = designer.locator('canvas');

  await expect.poll(() => portraitFingerprint(preview)).not.toBe(0);
  let signature = await portraitFingerprint(preview);
  for (const { id } of styleRegistryV2) {
    if (await stylePicker.inputValue() !== id) {
      await stylePicker.selectOption(id);
      await expect.poll(() => portraitFingerprint(preview)).not.toBe(signature);
      signature = await portraitFingerprint(preview);
    }
    const options = appearanceOptions[id];
    await expect(finish.locator('option')).toHaveText(options.finishes.map(({ label }) => label));
    await expect(detail.locator('option')).toHaveText(options.details.map(({ label }) => label));
    await expect(lighting.locator('option')).toHaveText(options.lighting.map(({ label }) => label));
    await expect(pattern.locator('option')).toHaveText(options.patterns.map(({ label }) => label));
    await expect(designer.getByRole('slider', { name: options.accentLabel })).toHaveValue('50');
    for (const { id } of options.finishes.slice(1)) {
      await finish.selectOption(id);
      await expect.poll(() => portraitFingerprint(preview)).not.toBe(signature);
      signature = await portraitFingerprint(preview);
    }
    for (const { id } of options.details.slice(1)) {
      await detail.selectOption(id);
      await expect.poll(() => portraitFingerprint(preview)).not.toBe(signature);
      signature = await portraitFingerprint(preview);
    }
    for (const [control, values] of [[lighting, options.lighting], [pattern, options.patterns]] as const) {
      for (const { id } of values.slice(1)) {
        await control.selectOption(id);
        await expect.poll(() => portraitFingerprint(preview)).not.toBe(signature);
        signature = await portraitFingerprint(preview);
      }
    }
    for (const palette of options.palettes) {
      const swatch = designer.getByRole('button', { name: palette.label, exact: true });
      await swatch.click();
      await expect(swatch).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(() => portraitFingerprint(preview)).not.toBe(signature);
      signature = await portraitFingerprint(preview);
    }
  }
});

test('a Facecast V2 design retains its style and features in a separate OBS browser profile', async ({ page, browser }) => {
  let saved: Record<string, unknown> | null = null;
  await page.route('**/api/facecast/v2/effects-style', route =>
    route.fulfill({ json: { style: 'MASCOT_BADGE' } }));
  await page.route('**/api/facecast/v2/output', route => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON().output;
    return route.fulfill({ json: { output: saved, revision: 'shared-design' } });
  });
  await page.goto(v2);
  const gallery = page.getByRole('region', { name: 'Avatar art styles' });
  await gallery.getByRole('button', { name: 'Design an avatar' }).click();
  const designer = page.getByRole('dialog', { name: 'Design an avatar' });
  await designer.getByRole('combobox', { name: 'Art style' }).selectOption('MASCOT_BADGE');
  await designer.getByRole('radio', { name: 'Man', exact: true }).check();
  await designer.getByLabel('Custom skin tone').fill('#986d56');
  await designer.getByRole('combobox', { name: 'Hair style' }).selectOption('coils');
  await designer.getByText('Style details', { exact: true }).click();
  const mascotFinish = appearanceOptions.MASCOT_BADGE.finishes[1].id;
  const mascotDetail = appearanceOptions.MASCOT_BADGE.details[1].id;
  const mascotPattern = appearanceOptions.MASCOT_BADGE.patterns[1].id;
  await designer.getByLabel('Artwork finish').selectOption(mascotFinish);
  await designer.getByLabel('Drawn detail').selectOption(mascotDetail);
  await designer.getByRole('combobox', { name: 'Lighting', exact: true }).selectOption('back-light');
  await designer.getByRole('combobox', { name: 'Outfit pattern', exact: true }).selectOption(mascotPattern);
  await designer.getByRole('slider', { name: 'Outline thickness' }).press('End');
  await designer.getByLabel('Avatar name').fill('Studio Mascot');
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await page.getByRole('tab', { name: 'Output', exact: true }).click();
  await page.getByRole('button', { name: 'Use in OBS', exact: true }).click();
  await expect(page.locator('#output-status')).toContainText('Avatar saved for OBS');
  expect(saved).toMatchObject({
    avatar: 'studio',
    studioDesign: {
      style: 'MASCOT_BADGE', name: 'Studio Mascot', parts: { body: 'male', hair: 'coils' }, colors: { primary: '#986d56' },
      art: { finish: mascotFinish, detail: mascotDetail, lighting: 'back-light', pattern: mascotPattern, outline: 100 },
    },
  });
  expect(saved).not.toHaveProperty('layers');
  const outputUrl = await page.locator('#obs-url').inputValue();
  const output = await browser.newContext();
  try {
    await output.route('**/api/facecast/v2/output', route =>
      route.fulfill({ json: { output: saved, revision: 'shared-design' } }));
    await output.route('**/api/facecast/v2/effects-style', route =>
      route.fulfill({ json: { style: 'ANIME_LIVE2D' } }));
    const capture = await output.newPage();
    await capture.goto(outputUrl);
    const stage = capture.locator('#facecast-canvas');
    await expect(stage).toHaveAttribute('data-avatar-art-style', 'MASCOT_BADGE');
    await expect.poll(() => portraitFingerprint(stage)).not.toBe(0);
  } finally {
    await output.close();
  }
});
