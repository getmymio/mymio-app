import { expect, test } from '@playwright/test';
import type { AppearanceStudioBridgeV2 } from '../../live/facecast-v2/appearanceStudioV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const avatar = `${prefix}/facecast-v2/index.html?tab=avatar`;

test('V2 designer saves the full shared avatar rig controls', async ({ page }) => {
  await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({
    json: { style: route.request().method() === 'PUT' ? route.request().postDataJSON().style : 'ANIME_LIVE2D' },
  }));
  await page.goto(avatar);
  await page.getByRole('button', { name: 'Design an avatar', exact: true }).click();
  const designer = page.getByRole('dialog', { name: 'Design an avatar' });
  const bodies = designer.getByRole('group', { name: 'Starting body' });
  await expect(bodies.getByRole('radio')).toHaveCount(6);
  for (const label of ['Woman', 'Man', 'Androgynous', 'Petite', 'Spectral', 'Broad']) {
    await bodies.getByRole('radio', { name: label, exact: true }).check();
  }

  const missingOptions = await designer.evaluate(root => {
    const bridge = (window as unknown as Window & { MymioFacecastV2: AppearanceStudioBridgeV2 }).MymioFacecastV2;
    return Array.from(root.querySelectorAll<HTMLSelectElement>('[data-part]')).flatMap(select => {
      const values = new Set(Array.from(select.options, option => option.value));
      const key = select.dataset.part!;
      return bridge.getStudioPartOptions(key).filter(value => !values.has(value)).map(value => `${key}: ${value}`);
    });
  });
  expect(missingOptions).toEqual([]);

  await designer.getByText('Face placement', { exact: true }).click();
  for (const [name, key] of [
    ['Eye position', 'End'], ['Eyebrow position', 'Home'], ['Nose position', 'End'],
    ['Mouth position', 'Home'], ['Ear position', 'End'],
  ]) {
    await designer.getByRole('slider', { name, exact: true }).press(key);
  }
  await designer.getByText('Accessories', { exact: true }).click();
  await designer.getByRole('combobox', { name: 'First accessory' }).selectOption('bovine-wide-horns');
  await designer.getByRole('combobox', { name: 'Second accessory' }).selectOption('gill-slits');

  await designer.getByText('Animal anatomy', { exact: true }).click();
  for (const [name, value] of [
    ['Muzzle shape', 'bovine'], ['Coat texture', 'scales'], ['Coat markings', 'rings'],
    ['Tail', 'tentacles'], ['Wings or fins', 'flippers'], ['Paws and feet', 'hooves'],
  ]) {
    await designer.getByRole('combobox', { name, exact: true }).selectOption(value);
  }

  await designer.getByText('Armour and weapons', { exact: true }).click();
  const weaponSide = designer.getByRole('combobox', { name: 'Weapon side' });
  await expect(weaponSide).toBeDisabled();
  await designer.getByRole('combobox', { name: 'Class armour' }).selectOption('death-knight');
  await designer.getByRole('combobox', { name: 'Weapon', exact: true }).selectOption('bone-scythe');
  await weaponSide.selectOption('left');

  await designer.getByText('Companion', { exact: true }).click();
  const companionSide = designer.getByRole('combobox', { name: 'Companion side' });
  await expect(companionSide).toBeDisabled();
  await designer.getByRole('combobox', { name: 'Companion animal' }).selectOption('reindeer');
  await companionSide.selectOption('left');
  await designer.getByRole('button', { name: 'Save and use' }).click();
  await expect(designer).toBeHidden();

  await page.reload();
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-avatar-art-style', 'ANIME_LIVE2D');
  const saved = await page.evaluate(() => (window as unknown as Window & { MymioFacecastV2: AppearanceStudioBridgeV2 })
    .MymioFacecastV2.getStudioAppearance()?.parts);
  expect(saved).toMatchObject({
    body: 'broad', eyeY: 100, browY: -100, noseY: 100, mouthY: -100, earY: 100,
    feature: 'bovine-wide-horns', feature2: 'gill-slits', muzzle: 'bovine', coat: 'scales', markings: 'rings',
    tail: 'tentacles', wings: 'flippers', paws: 'hooves', classArmor: 'death-knight', weapon: 'bone-scythe',
    weaponSide: 'left', pet: 'reindeer', petSide: 'left',
  });
});
