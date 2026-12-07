import { expect, test, type Locator } from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const v2 = prefix + '/facecast-v2/index.html';

function frame(canvas: Locator) {
  return canvas.evaluate(node => (node as HTMLCanvasElement).toDataURL());
}

test('the expression preview has independent winks and leaves the stream canvas alone', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(v2 + '?tab=avatar');
  const stage = page.locator('#facecast-canvas');
  await expect(stage).toHaveAttribute('data-bundled-avatar', 'HANA');
  const stageBefore = await frame(stage);
  await page.getByText('Expression preview', { exact: true }).click();
  const preview = page.getByRole('img', { name: 'Private expression preview' });
  await expect(preview).toBeVisible();
  const still = await frame(preview);
  const expression = page.getByRole('combobox', { name: 'Expression', exact: true });
  const intensity = page.getByRole('slider', { name: 'Intensity' });
  await expression.selectOption('Wink left');
  const left = await frame(preview);
  expect(left).not.toBe(still);
  await expression.selectOption('Wink right');
  expect(await frame(preview)).not.toBe(left);
  await expression.selectOption('Surprised');
  expect(await frame(preview)).not.toBe(still);
  await intensity.press('Home');
  expect(await frame(preview)).toBe(still);
  await intensity.press('End');
  await page.getByRole('button', { name: 'Play expression', exact: true }).click();
  await expect(page.getByText('Surprised shown as a still preview.')).toBeVisible();
  expect(await frame(stage)).toBe(stageBefore);
  await page.getByRole('button', { name: 'Reset preview', exact: true }).click();
  expect(await frame(preview)).toBe(still);
  const directionalFrames = new Set([still]);
  for (const movement of ['Turn left', 'Turn right', 'Look up', 'Look down']) {
    await expression.selectOption(movement);
    directionalFrames.add(await frame(preview));
  }
  expect(directionalFrames.size).toBe(5);
  await page.getByRole('tab', { name: 'Tracking', exact: true }).click();
  await page.getByText('Head, face and hands', { exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Follow head turns, nods, and tilt' })).toBeChecked();
  const strength = page.getByRole('slider', { name: /Facial expression strength/ });
  await expect(strength).toHaveValue('100');
  await strength.press('End');
  await expect(strength).toHaveValue('150');
  await page.goto(v2 + '?tab=tracking');
  await page.getByText('Head, face and hands', { exact: true }).click();
  await expect(strength).toHaveValue('150');
  await page.getByRole('checkbox', { name: 'Track eyebrows, smiles and lip shapes' }).uncheck();
  await expect(strength).toBeHidden();
  await page.goto(v2 + '?view=output');
  await expect(page.getByText('Expression preview', { exact: true })).toHaveCount(0);
});

test('Tracking opens private gesture previews without changing the live avatar', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(prefix + '/facecast-v2/index.html?tab=tracking');
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
  const stage = () => page.locator('#facecast-canvas').evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  const before = await stage();
  await page.getByText('Head, face and hands', { exact: true }).click();
  await page.getByRole('button', { name: 'Preview hand gestures' }).click();
  await expect(page.getByRole('tab', { name: 'Avatar', exact: true })).toHaveAttribute('aria-selected', 'true');
  const choice = page.getByRole('combobox', { name: 'Expression', exact: true });
  const preview = page.getByRole('img', { name: 'Private expression preview' });
  const frame = () => preview.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  const rendered = new Set<string>();
  await expect(choice).toHaveValue('Open palms');
  rendered.add(await frame());
  for (const label of ['Point', 'Pinch', 'Fist']) {
    await choice.selectOption({ label });
    rendered.add(await frame());
  }
  expect(rendered.size).toBe(4);
  expect(await stage()).toBe(before);
});

test('playing a hand gesture bends the fingers before holding the pose', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(v2 + '?tab=avatar');
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
  await page.getByText('Expression preview', { exact: true }).click();
  const preview = page.getByRole('img', { name: 'Private expression preview' });
  await page.getByRole('combobox', { name: 'Expression', exact: true }).selectOption('Fist');
  const fist = await frame(preview);
  await page.clock.install();
  await page.getByRole('button', { name: 'Play expression', exact: true }).click();
  await page.clock.runFor(290);
  expect(await frame(preview)).not.toBe(fist);
  await page.clock.runFor(230);
  expect(await frame(preview)).toBe(fist);
});

test('laughing, yawning and sighing animate the face through the expression', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(v2 + '?tab=avatar');
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
  await page.getByText('Expression preview', { exact: true }).click();
  const preview = page.getByRole('img', { name: 'Private expression preview' });
  const expression = page.getByRole('combobox', { name: 'Expression', exact: true });
  await page.clock.install();
  for (const label of ['Laughing', 'Yawn', 'Sigh']) {
    await expression.selectOption(label);
    await page.getByRole('button', { name: 'Play expression', exact: true }).click();
    await page.clock.runFor(300);
    const early = await frame(preview);
    await page.clock.runFor(400);
    expect(await frame(preview), label).not.toBe(early);
  }
});

test('Warm Cartoon and Basil show the same expressions in a true 28-pixel preview', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let style = 'ANIME_LIVE2D';
  await page.route('**/api/facecast/v2/effects-style', route => {
    if (route.request().method() === 'PUT') style = route.request().postDataJSON().style;
    return route.fulfill({ json: { style } });
  });
  await page.goto(v2 + '?tab=avatar');
  await page.getByRole('button', { name: 'Art styles', exact: true }).click();
  await page.getByText('Expression preview', { exact: true }).click();
  const sample = page.getByRole('img', { name: '28 by 28 pixel expression preview', exact: true });
  const expression = page.getByRole('combobox', { name: 'Expression', exact: true });
  await expect(sample).toBeHidden();

  const stills = new Set<string>();
  for (const [name, id] of [['Warm Cartoon', 'CARTOON_EMOTE'], ['Basil', 'BASIL']]) {
    if (name === 'Basil') await page.getByRole('button', { name: 'Characters', exact: true }).click();
    await page.getByRole('button', { name, exact: true }).click();
    await page.getByRole('button', { name: 'Use bundled avatar', exact: true }).click();
    await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', id);
    await expect(sample).toBeVisible();
    const size = await sample.evaluate((node: HTMLCanvasElement) => {
      const rect = node.getBoundingClientRect();
      return [node.width, node.height, rect.width, rect.height];
    });
    expect(size).toEqual([28, 28, 28, 28]);
    await expect.poll(() => sample.evaluate((node: HTMLCanvasElement) => node.getContext('2d')!
      .getImageData(0, 0, 28, 28).data.filter((value, index) => index % 4 === 3 && value > 128).length))
      .toBeGreaterThan(175);
    const neutral = await frame(sample);
    stills.add(neutral);
    const states = new Set([neutral]);
    for (const state of ['Wink left', 'Wink right', 'Speaking', 'Turn left']) {
      await expression.selectOption(state);
      states.add(await frame(sample));
    }
    expect(states.size).toBe(5);
  }
  expect(stills.size).toBe(2);
  await page.getByRole('button', { name: 'Art styles', exact: true }).click();
  await page.getByRole('button', { name: 'Japanese Anime', exact: true }).click();
  await page.getByRole('button', { name: 'Use bundled avatar', exact: true }).click();
  await expect(sample).toBeHidden();
});

test('head demos preview individual and combined axes before easing back to centre', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(v2 + '?tab=avatar');
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
  await page.getByText('Expression preview', { exact: true }).click();
  const preview = page.getByRole('img', { name: 'Private expression preview' });
  const motion = page.getByRole('group', { name: 'Head motion' });
  const still = await frame(preview);
  await page.clock.install();
  const poses = new Set<string>();
  for (const name of ['Turn side to side', 'Nod up and down', 'Tilt side to side', 'Combined head motion']) {
    await motion.getByRole('button', { name, exact: true }).click();
    await page.clock.runFor(720);
    const first = await frame(preview);
    expect(first).not.toBe(still);
    poses.add(first);
    await page.clock.runFor(780);
    const second = await frame(preview);
    expect(second).not.toBe(first);
    expect(second).not.toBe(still);
    await page.clock.runFor(1420);
    expect(await frame(preview)).toBe(still);
  }
  expect(poses.size).toBe(4);

  await motion.getByRole('button', { name: 'Tilt side to side' }).click();
  await page.clock.runFor(700);
  expect(await frame(preview)).not.toBe(still);
  await motion.getByRole('button', { name: 'Center head', exact: true }).click();
  await page.clock.runFor(300);
  expect(await frame(preview)).toBe(still);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await motion.getByRole('button', { name: 'Combined head motion' }).click();
  await expect(page.getByText('Combined head motion shown as a still preview.')).toBeVisible();
  const reduced = await frame(preview);
  expect(reduced).not.toBe(still);
  await page.clock.runFor(2600);
  expect(await frame(preview)).toBe(reduced);
  await motion.getByRole('button', { name: 'Center head', exact: true }).click();
  expect(await frame(preview)).toBe(still);
});
