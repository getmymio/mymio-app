import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import bundledCharacters from '../../live/facecast-v2/bundledCharacters.json';
import { styleRegistryV2, type StyleId } from '../../live/facecast-v2/styleRegistryV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const legacy = `${prefix}/facecast/index.html`;
const v2 = `${prefix}/facecast-v2/index.html`;
const galleryLeadRigs: Partial<Record<StyleId, string>> = {
  ANIME_LIVE2D: 'HANA', KAWAII_JAPANESE: 'MOCHI', KAWAII_KOREAN: 'BORI',
};
const galleryStyles = styleRegistryV2.filter(({ id }) => id !== 'MASCOT_BADGE');

test('the V2 gallery offers illustrated rigs in every style and character tile', async ({ page }) => {
  await page.goto(`${v2}?tab=avatar`);
  const gallery = page.getByRole('region', { name: 'Avatar art styles' });
  await gallery.getByRole('button', { name: 'Art styles', exact: true }).click();
  const styles = gallery.getByRole('group', { name: 'Available art styles' });
  await expect(styles.getByRole('button')).toHaveCount(9);
  await expect(styles.locator('button img')).toHaveCount(9);
  await expect(styles.locator('button canvas')).toHaveCount(0);
  await expect(styles.getByRole('button', { name: 'Esports Mascot', exact: true })).toHaveCount(0);
  await expect(gallery.getByRole('group', { name: 'Avatar looks' })).toHaveCount(0);
  await expect(gallery.getByRole('button', { name: 'Compare styles', exact: true })).toBeHidden();

  await gallery.getByRole('button', { name: 'Characters', exact: true }).click();
  const characters = gallery.getByRole('group', { name: 'Available characters' });
  await expect(characters.getByRole('button')).toHaveText(bundledCharacters.map(({ name }) => name));
  await expect(characters.locator('button img')).toHaveCount(12);
  await expect(characters.locator('button canvas')).toHaveCount(0);

  const filter = gallery.getByLabel('Filter characters by art style');
  const characterStyles = galleryStyles.filter(({ id }) => bundledCharacters.some(({ style }) => style === id));
  await expect(filter.locator('option')).toHaveText(['All art styles', ...characterStyles.map(({ name }) => name)]);
  for (const { id } of characterStyles) {
    await filter.selectOption(id);
    await expect(characters.getByRole('button')).toHaveText(
      bundledCharacters.filter(({ style }) => style === id).map(({ name }) => name),
    );
    await expect(characters.locator('button[aria-pressed="true"]:not([hidden])')).toHaveCount(1);
  }
  await filter.selectOption('');
  await expect(characters.getByRole('button')).toHaveCount(12);
});

const kawaiiGalleries = [
  ['Japanese Kawaii', 'KAWAII_JAPANESE', [
    ['Mochi', 'MOCHI', 'Rabbit'], ['Komugi', 'KOMUGI', 'Fox'], ['Yuzu', 'YUZU', 'Otter'], ['Mame', 'MAME', 'Panda'],
  ]],
  ['Korean Kawaii', 'KAWAII_KOREAN', [
    ['Bori', 'BORI', 'Dog'], ['Dalkom', 'DALKOM', 'Bear'],
  ]],
] as const;

for (const [styleName, styleId, rigs] of kawaiiGalleries) {
  test(`${styleName} has selectable rigs with matching companions`, async ({ page }) => {
    let style: StyleId = 'ANIME_LIVE2D';
    await page.route('**/api/facecast/v2/effects-style', route => {
      if (route.request().method() === 'PUT') style = route.request().postDataJSON().style;
      return route.fulfill({ json: { style } });
    });
    await page.goto(`${v2}?tab=avatar`);
    const gallery = page.getByRole('region', { name: 'Avatar art styles' });
    const stage = page.locator('#facecast-canvas');
    await expect(stage).toHaveAttribute('data-bundled-avatar', 'HANA');
    await gallery.getByRole('button', { name: 'Art styles', exact: true }).click();
    await gallery.getByRole('button', { name: styleName, exact: true }).click();
    const related = gallery.getByRole('group', { name: 'Matching avatars' });
    await expect(related.getByRole('button')).toHaveText(rigs.map(([name]) => `Preview ${name}`));
    await related.getByRole('button', { name: `Preview ${rigs[0][0]}`, exact: true }).click();

    const characters = gallery.getByRole('group', { name: 'Available characters' });
    const companion = page.getByRole('tab', { name: 'Companion', exact: true });
    const avatars = page.getByRole('tab', { name: 'Avatar', exact: true });
    const tap = page.getByRole('button', { name: 'Tap pet' });
    for (const [name, id, pet] of rigs) {
      await characters.getByRole('button', { name, exact: true }).click();
      await gallery.getByRole('button', { name: 'Use bundled avatar' }).click();
      await expect(stage).toHaveAttribute('data-bundled-avatar', id);
      await expect(page.locator('html')).toHaveAttribute('data-effect-style', styleId);
      await companion.click();
      if (id === rigs[0][1]) await page.getByText('Pet companion', { exact: true }).click();
      await tap.click();
      await expect(page.locator('#avatar-pet-status')).toHaveText(`${pet} reacted to your tap.`);
      await avatars.click();
    }
  });
}

test('Facecast V2 applies all styles and characters and publishes separately from V1', async ({ page, context, browser }) => {
  let style: StyleId = 'ANIME_LIVE2D';
  const imageRequests: string[] = [];
  const styleWrites: StyleId[] = [];
  const publications = new Map<string, Record<string, unknown>>();
  let olderHeart = false;
  let unfamiliarAvatar: string | null = null;

  async function connect(profile: BrowserContext) {
    await profile.route('**/api/facecast/v2/images', route => {
      imageRequests.push(route.request().method());
      return route.fulfill({ status: 410 });
    });
    await profile.route('**/api/facecast/v2/effects-style', route => {
      if (route.request().method() === 'PUT') {
        expect(route.request().headers()['x-mymio-launchpad']).toBe('1');
        const request = route.request().postDataJSON() as { style: StyleId };
        styleWrites.push(style = request.style);
      }
      return route.fulfill({ json: { style } });
    });
    await profile.route(/\/api\/facecast\/(v2\/)?output$/, route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() === 'PUT') {
        const { output } = route.request().postDataJSON();
        if (output.avatar === unfamiliarAvatar) {
          return route.fulfill({ status: 422, json: { detail: 'Choose an avatar in Facecast V2 or open Facecast V1 to publish that design.' } });
        }
        if (olderHeart && output.eyeFit) return route.fulfill({ status: 422, json: { detail: 'Unsupported output setting' } });
        publications.set(path, output);
      }
      const output = publications.get(path);
      return route.fulfill({ json: { output: output ?? null, revision: output ? 'saved-output' : null } });
    });
    await profile.route('**/api/avatar-interactions/settings', route => route.fulfill({ json: {
      enabled: false, donation_enabled: false, donation_min_amount: 0, twitch_rewards: {},
      cooldown_seconds: 3, outfit_seconds: 60,
    } }));
    await profile.routeWebSocket(/\/ws\/events(?:\?|$)/, socket => socket.send(JSON.stringify({
      type: 'connected', version: 2, avatar_interactions_enabled: false,
    })));
    await profile.routeWebSocket(/\/ws\/facecast\/(v2\/)?tracking\?role=output$/, socket => socket.send(JSON.stringify({
      type: 'tracking_status', active: false,
    })));
  }

  async function publish() {
    await page.getByRole('tab', { name: 'Output', exact: true }).click();
    await page.getByRole('button', { name: 'Use in OBS', exact: true }).click();
    await expect(page.locator('#output-status')).toContainText('Avatar saved for OBS');
  }

  function eyeRegion(page: Page) {
    return page.locator('#facecast-canvas').evaluate(canvas => {
      const data = (canvas as HTMLCanvasElement).getContext('2d')!.getImageData(510, 267, 260, 110).data;
      let fingerprint = 2166136261;
      for (const channel of data) fingerprint = Math.imul(fingerprint ^ channel, 16777619);
      return fingerprint;
    });
  }

  await connect(context);
  await page.goto(`${legacy}?tab=avatar`);
  await expect(page.getByRole('heading', { name: 'Avatar art styles' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create avatar' })).toBeVisible();
  await page.getByRole('button', { name: 'Use PNG layers' }).click();
  await expect(page.locator('#layer-editor')).toBeVisible();
  await page.getByRole('button', { name: 'Mara', exact: true }).click();
  await publish();
  expect(publications.get('/api/facecast/output')).toMatchObject({ avatar: 'mara' });
  await page.evaluate(() => localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({ art: 'robot' })));
  const oldV2Publication = { v: 1, avatar: 'robot', background: 'transparent', color: '#17232f', size: 88, mirror: false };
  publications.set('/api/facecast/v2/output', oldV2Publication);

  await page.goto(`${v2}?tab=avatar`);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const gallery = page.getByRole('region', { name: 'Avatar art styles' });
  await gallery.getByRole('button', { name: 'Art styles', exact: true }).click();
  const tiles = gallery.getByRole('group', { name: 'Available art styles' });
  await expect(tiles.getByRole('button')).toHaveCount(galleryStyles.length);
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
  await expect.poll(() => tiles.locator('img').evaluateAll(images =>
    images.filter(image => (image as HTMLImageElement).naturalWidth > 0).length)).toBe(galleryStyles.length);
  await expect(gallery.getByRole('button', { name: /generate/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Pixel', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create avatar' })).toHaveCount(0);
  await expect(page.locator('#sample-avatars')).toBeEmpty();
  await expect(page.locator('#avatar-feedback')).toContainText('Choose a Facecast V2 avatar');
  const spread = gallery.getByRole('slider', { name: 'Eye spread' });
  const height = gallery.getByRole('slider', { name: 'Eye height' });
  const fitPreview = () => gallery.getByLabel('Japanese Anime fitted avatar preview').evaluate(canvas => {
    const width = (canvas as HTMLCanvasElement).width;
    const height = (canvas as HTMLCanvasElement).height;
    const sample = document.createElement('canvas');
    sample.width = width;
    sample.height = height;
    const context = sample.getContext('2d', { willReadFrequently: true })!;
    const bridge = (window as unknown as Window & { MymioFacecastV2: {
      paintExpressionPreview(pose: { eyes?: number[] }, target: HTMLCanvasElement): void;
    }}).MymioFacecastV2;
    function frame(eyes?: number[]) {
      bridge.paintExpressionPreview({ eyes: eyes ?? [0, 0] }, sample);
      return context.getImageData(0, 0, width, height).data;
    }
    // A wink isolates each eye without depending on a specific iris palette.
    frame();
    const neutral = frame();
    const centers = [[1, 0], [0, 1]].map((wink, side) => {
      const closed = frame(wink);
      let sum = 0, horizontal = 0, vertical = 0;
      for (let y = 70; y < 150; y++) {
        for (let x = side * width / 2; x < (side + 1) * width / 2; x++) {
          const index = (y * width + x) * 4;
          const weight = Math.abs(closed[index] - neutral[index]) +
            Math.abs(closed[index + 1] - neutral[index + 1]) + Math.abs(closed[index + 2] - neutral[index + 2]);
          if (weight < 24) continue;
          horizontal += x * weight;
          vertical += y * weight;
          sum += weight;
        }
      }
      return { x: horizontal / sum, y: vertical / sum };
    });
    return { spread: centers[1].x - centers[0].x, height: (centers[0].y + centers[1].y) / 2 };
  });
  const initialEyes = await fitPreview();
  await expect(spread).toHaveValue('0');
  await spread.press('Home');
  await expect(spread).toHaveValue('-10');
  await expect.poll(async () => (await fitPreview()).spread).toBeLessThan(initialEyes.spread - 2);
  await height.press('End');
  await expect(height).toHaveValue('3');
  await expect.poll(async () => (await fitPreview()).height).toBeLessThan(initialEyes.height - 3);
  await gallery.getByRole('button', { name: 'Reset eye position' }).click();
  await expect(spread).toHaveValue('0');
  await expect(height).toHaveValue('0');
  await expect.poll(async () => {
    const reset = await fitPreview();
    return Math.max(Math.abs(reset.spread - initialEyes.spread), Math.abs(reset.height - initialEyes.height));
  }).toBeLessThan(1.5);
  await spread.press('Home');
  await page.getByRole('button', { name: 'Use PNG layers' }).click();
  await expect(page.locator('#layer-editor')).toBeVisible();
  await expect(gallery.locator('[data-v2="design"]')).toHaveText('PNG layers');
  await expect(spread).toBeHidden();

  const obsProfile = await browser.newContext();
  try {
    await connect(obsProfile);
    const obs = await obsProfile.newPage();
    await obs.emulateMedia({ reducedMotion: 'reduce' });
    const stableUrl = new URL(`${v2}?view=output`, page.url());
    await obs.goto(stableUrl.href);
    await expect(obs.locator('body')).toHaveClass(/is-output/);
    await expect(obs.locator('#capture-avatar-issue')).toContainText('publish it to update this source');
    await expect(obs.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
    await expect(obs.getByRole('heading', { name: 'Avatar art styles' })).toHaveCount(0);
    await expect.poll(() => obs.locator('#facecast-canvas').evaluate(canvas => {
      const paint = (canvas as HTMLCanvasElement).getContext('2d')!;
      return paint.getImageData(640, 500, 1, 1).data[3];
    })).toBeGreaterThan(0);
    const legacyLink = new URL(stableUrl);
    legacyLink.hash = new URLSearchParams({ avatar: JSON.stringify(oldV2Publication) }).toString();
    await obs.goto(legacyLink.href);
    await expect(obs.locator('#facecast-canvas')).toBeHidden();
    await expect(obs.getByRole('link', { name: 'Open Avatar Studio' })).toBeVisible();
    await obs.goto(stableUrl.href);

    const previews = new Set<string>();
    const matchingAvatars = gallery.getByRole('group', { name: 'Matching avatars' });
    for (const { id, name } of galleryStyles) {
      const previous = style;
      const previousWrites = styleWrites.length;
      await tiles.getByRole('button', { name, exact: true }).click();
      const names = bundledCharacters.filter(character => character.style === id).map(character => character.name);
      await expect(matchingAvatars.getByRole('button')).toHaveText(names.map(name => `Preview ${name}`));
      await expect(page.locator('html')).toHaveAttribute('data-effect-style', previous);
      expect(styleWrites).toHaveLength(previousWrites);
      await gallery.getByRole('button', { name: 'Use bundled avatar' }).click();
      await expect(gallery.getByRole('status')).toHaveText(`${name} avatar selected.`);
      await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', galleryLeadRigs[id] ?? id);
      await expect(page.locator('html')).toHaveAttribute('data-effect-style', id);
      await expect(spread).toHaveValue(id === 'ANIME_LIVE2D' ? '-10' : '0');
      previews.add(await gallery.getByLabel(`${name} fitted avatar preview`).evaluate(canvas =>
        (canvas as HTMLCanvasElement).toDataURL()));
    }
    expect(previews.size).toBe(galleryStyles.length);
    await spread.press('End');
    await height.press('Home');
    await page.reload();
    await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'CHIBI_PIXEL');
    await expect(spread).toHaveValue('10');
    await expect(height).toHaveValue('-3');
    await publish();
    expect(publications.get('/api/facecast/v2/output')).toMatchObject({
      avatar: 'bundled-CHIBI_PIXEL', eyeFit: { spread: 10, height: -3 },
    });
    expect(publications.get('/api/facecast/v2/output')).not.toHaveProperty('layers');
    await obs.reload();
    await expect(obs.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'CHIBI_PIXEL');
    await expect(obs.locator('#capture-avatar-issue')).toBeHidden();
    const adjustedEyes = await eyeRegion(obs);
    const neutralLink = new URL(obs.url());
    const neutralAvatar = { ...publications.get('/api/facecast/v2/output'), eyeFit: undefined };
    neutralLink.hash = new URLSearchParams({ avatar: JSON.stringify(neutralAvatar) }).toString();
    await obs.goto(neutralLink.href);
    await expect.poll(() => eyeRegion(obs)).not.toBe(adjustedEyes);
    const neutralEyes = await eyeRegion(obs);
    olderHeart = true;
    await publish();
    expect(publications.get('/api/facecast/v2/output')).toMatchObject({ avatar: 'bundled-CHIBI_PIXEL--eye-10--3' });
    expect(publications.get('/api/facecast/v2/output')).not.toHaveProperty('eyeFit');
    neutralLink.hash = '';
    await obs.goto(neutralLink.href);
    await expect(obs.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'CHIBI_PIXEL');
    await expect.poll(() => eyeRegion(obs)).not.toBe(neutralEyes);

    await page.getByRole('tab', { name: 'Avatar', exact: true }).click();
    await gallery.getByRole('button', { name: 'Preview Odi', exact: true }).click();
    const characters = gallery.getByRole('group', { name: 'Available characters' });
    await expect(characters.getByRole('button')).toHaveCount(bundledCharacters.length);
    await expect(characters.getByRole('button', { name: 'Odi', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(tiles).toBeHidden();
    const characterPreviews = new Set<string>();
    for (const { id, name, style: artStyle } of bundledCharacters) {
      const tile = characters.getByRole('button', { name, exact: true });
      await tile.click();
      await expect.poll(() => tile.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
      await gallery.getByRole('button', { name: 'Use bundled avatar' }).click();
      await expect(gallery.getByRole('status')).toHaveText(`${name} avatar selected.`);
      await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', id);
      await expect(page.locator('html')).toHaveAttribute('data-effect-style', artStyle);
      await expect(spread).toHaveValue(id === 'HANA' ? '-10' : '0');
      characterPreviews.add(await gallery.getByLabel(`${name} fitted avatar preview`).evaluate(canvas =>
        (canvas as HTMLCanvasElement).toDataURL()));
      if (id === 'REN') await spread.press('End');
    }
    expect(characterPreviews.size).toBe(bundledCharacters.length);
    await characters.getByRole('button', { name: 'Ren', exact: true }).click();
    await gallery.getByRole('button', { name: 'Use bundled avatar' }).click();
    await expect(spread).toHaveValue('10');
    await page.reload();
    await expect(characters.getByRole('button', { name: 'Ren', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(spread).toHaveValue('10');

    olderHeart = false;
    await publish();
    expect(publications.get('/api/facecast/v2/output')).toMatchObject({
      avatar: 'bundled-REN', eyeFit: { spread: 10, height: 0 },
    });
    await obs.reload();
    await expect(obs.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'REN');

    olderHeart = true;
    await publish();
    expect(publications.get('/api/facecast/v2/output')).toMatchObject({ avatar: 'bundled-REN--eye-10-0' });
    await obs.reload();
    await expect(obs.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'REN');

    olderHeart = false;
    await page.getByRole('tab', { name: 'Avatar', exact: true }).click();
    await gallery.getByRole('button', { name: 'Preview Japanese Anime', exact: true }).click();
    await expect(gallery.getByRole('group', { name: 'Matching avatars' }).getByRole('button')).toHaveText(['Preview Hana', 'Preview Ren']);
    await gallery.getByRole('button', { name: 'Preview Hana', exact: true }).click();
    await expect(characters.getByRole('button', { name: 'Hana', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await gallery.getByRole('button', { name: 'Use bundled avatar' }).click();
    await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');

    unfamiliarAvatar = 'bundled-HANA';
    await page.getByRole('tab', { name: 'Output', exact: true }).click();
    await page.getByRole('button', { name: 'Use in OBS', exact: true }).click();
    await expect(page.locator('#output-status')).toContainText('Copy the avatar URL above');
    const hanaLink = await page.getByRole('textbox', { name: 'OBS Browser Source URL', exact: true }).inputValue();
    await obs.goto(hanaLink);
    await expect(obs.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
    unfamiliarAvatar = null;
    await publish();
    expect(publications.get('/api/facecast/v2/output')).toMatchObject({ avatar: 'bundled-HANA' });

    await page.getByRole('tab', { name: 'Avatar', exact: true }).click();
    await characters.getByRole('button', { name: 'Ren', exact: true }).click();
    await gallery.getByRole('button', { name: 'Use bundled avatar' }).click();
    await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'REN');
    await publish();
    expect(publications.get('/api/facecast/v2/output')).toMatchObject({ avatar: 'bundled-REN' });
    await obs.goto(neutralLink.href);
    await expect(obs.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'REN');
  } finally {
    await obsProfile.close();
  }

  await page.goto(`${legacy}?tab=avatar`);
  await expect(page.getByRole('button', { name: 'Mara', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).not.toHaveAttribute('data-effect-style');
  expect(imageRequests).toHaveLength(0);
});
