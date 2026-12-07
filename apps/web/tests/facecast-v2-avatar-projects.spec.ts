import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { AvatarProjectBridge } from '../../live/facecast-v2/avatarProjectsV2';
import { styleRegistryV2 } from '../../live/facecast-v2/styleRegistryV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const editor = `${prefix}/facecast-v2/index.html?tab=avatar`;

test.beforeEach(async ({ page }) => {
  await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({
    json: { style: route.request().method() === 'PUT' ? route.request().postDataJSON().style : 'ANIME_LIVE2D' },
  }));
});

test('V2 opens all legacy choices separately and round-trips a saved design as portable JSON', async ({ page }) => {
  const legacy = Array.from({ length: 24 }, (_, index) => ({
    id: `user-${(index + 1).toString(16).padStart(24, '0')}`, name: `Legacy avatar ${index + 1}`, base: 'presenter',
    parts: { body: 'spectral', face: 'spirit', browY: 15, feature: 'halo', feature2: 'scar', pet: 'cat', petSide: 'left' },
    colors: { primary: '#809eb1', secondary: '#344951', accent: '#89c6ae', hair: '#384d53' },
  }));
  await page.addInitScript(data => {
    localStorage.setItem('mymio.facecast.avatars.v1', JSON.stringify(data));
  }, legacy);
  await page.goto(editor);
  const gallery = page.getByRole('region', { name: 'Avatar art styles' });
  const library = page.getByRole('dialog', { name: 'My avatars' });
  const designer = page.getByRole('dialog', { name: 'Design an avatar' });
  const importFile = library.getByLabel('Import avatar JSON');
  await gallery.getByRole('button', { name: 'My avatars' }).click();
  await library.getByText('Open a Facecast V1 design', { exact: true }).click();
  const v1 = library.getByRole('combobox', { name: 'V1 design' });
  await expect(v1.locator('optgroup[label="V1 saved avatars"] option')).toHaveCount(24);
  expect(await v1.locator('optgroup[label="V1 built-in presets"] option').count()).toBeGreaterThanOrEqual(67);
  expect(await page.evaluate(() => {
    const bridge = (window as unknown as Window & { MymioFacecastV2: AvatarProjectBridge }).MymioFacecastV2;
    return bridge.getLegacyStudioChoices().presets.filter(({ id }) => !bridge.getLegacyStudioPreset(id, 'ANIME_LIVE2D'));
  })).toEqual([]);
  await v1.selectOption(legacy.at(-1)!.id);
  await library.getByRole('button', { name: 'Open in designer' }).click();
  await expect(designer.getByRole('radio', { name: 'Spectral', exact: true })).toBeChecked();
  await expect(designer.getByLabel('Avatar name')).toHaveValue('Legacy avatar 24');
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await expect(designer).toBeHidden();

  await gallery.getByRole('button', { name: 'My avatars' }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'), library.getByRole('button', { name: 'Export JSON' }).click(),
  ]);
  const contents = await readFile((await download.path())!, 'utf8');
  expect(JSON.parse(contents)).toMatchObject({
    format: 'mymio.facecast-avatar', version: 3,
    design: { style: 'ANIME_LIVE2D', name: 'Legacy avatar 24', parts: legacy.at(-1)!.parts, colors: legacy.at(-1)!.colors },
  });
  expect(download.suggestedFilename()).toBe('Legacy avatar 24.facecast.json');

  await importFile.setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{bad') });
  await expect(library.getByRole('status')).toHaveText('Facecast could not read this JSON file.');
  await importFile.setInputFiles({ name: 'design.facecast.json', mimeType: 'application/json', buffer: Buffer.from(contents) });
  await expect(designer.getByLabel('Avatar name')).toHaveValue('Legacy avatar 24 (2)');
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await expect(designer).toBeHidden();
  await page.reload();
  await gallery.getByRole('button', { name: 'My avatars' }).click();
  await expect(library.getByRole('combobox', { name: 'Saved avatar' }).locator('option')).toHaveCount(2);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('mymio.facecast.avatars.v1')!))).toEqual(legacy);

  const originalFile = { format: 'mymio.facecast-avatar', version: 1, design: {
    name: 'Original creator export', base: 'presenter', colors: legacy[0].colors,
    features: { eyes: 'wide', mouth: 'small', accessory: 'headset' },
  } };
  await importFile.setInputFiles({ name: 'old.facecast.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(originalFile)) });
  await expect(designer.getByLabel('Avatar name')).toHaveValue(originalFile.design.name);
  await designer.getByText('Accessories', { exact: true }).click();
  await expect(designer.getByRole('combobox', { name: 'First accessory' })).toHaveValue('headset');
  await designer.getByRole('button', { name: 'Cancel', exact: true }).click();
});

test('a personal draft can be compared in all art styles before changing the live design', async ({ page }) => {
  await page.goto(editor);
  const gallery = page.getByRole('region', { name: 'Avatar art styles' });
  const stage = page.locator('#facecast-canvas');
  await expect(stage).toHaveAttribute('data-bundled-avatar', 'HANA');
  await gallery.getByRole('button', { name: 'Design an avatar', exact: true }).click();
  const designer = page.getByRole('dialog', { name: 'Design an avatar' });
  await designer.getByLabel('Avatar name').fill('My comparison draft');
  await designer.getByLabel('Custom skin tone').fill('#b67b5a');
  await designer.getByRole('combobox', { name: 'Hair style' }).selectOption('waves');
  await designer.getByRole('button', { name: 'Compare styles' }).click();
  const compare = page.getByRole('dialog', { name: 'Compare art styles' });
  const images = await compare.getByRole('group', { name: 'Style previews' }).locator('canvas').evaluateAll(cards => {
    const blank = document.createElement('canvas');
    blank.width = blank.height = 180;
    return cards.map(card => (card as HTMLCanvasElement).toDataURL() !== blank.toDataURL()
      ? (card as HTMLCanvasElement).toDataURL() : null);
  });
  expect(new Set(images).size).toBe(styleRegistryV2.length);
  expect(images).not.toContain(null);
  await compare.getByRole('button', { name: 'Crisp Manga', exact: true }).click();
  await expect(stage).toHaveAttribute('data-bundled-avatar', 'HANA');
  await compare.getByRole('button', { name: 'Customize selected style' }).click();
  await expect(designer.getByRole('combobox', { name: 'Art style' })).toHaveValue('MANGA_INK');
  await expect(designer.getByLabel('Avatar name')).toHaveValue('My comparison draft');
  await expect(designer.getByLabel('Custom skin tone')).toHaveValue('#b67b5a');
  await expect(designer.getByRole('combobox', { name: 'Hair style' })).toHaveValue('waves');
  await designer.getByLabel('Custom skin tone').fill('#88624c');
  await designer.getByRole('button', { name: 'Compare styles' }).click();
  await compare.getByRole('button', { name: 'Korean Webtoon', exact: true }).click();
  await compare.getByRole('button', { name: 'Customize selected style' }).click();
  await expect(designer.getByRole('combobox', { name: 'Art style' })).toHaveValue('MANHWA_WEBTOON');
  await expect(designer.getByLabel('Custom skin tone')).toHaveValue('#88624c');
  await expect(stage).toHaveAttribute('data-bundled-avatar', 'HANA');
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await expect(stage).toHaveAttribute('data-avatar-art-style', 'MANHWA_WEBTOON');
});
