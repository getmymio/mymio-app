import { expect, test, type WebSocketRoute } from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const facecast = prefix + '/facecast-v2/index.html';

type Hand = {
  side: 'left' | 'right';
  x: number;
  y: number;
  angle: number;
  openness: number;
  pinch: number;
  opacity: number;
  thumbRight: boolean;
  tracked: boolean;
  observedPinch: number;
  fingers: [number, number, number, number, number];
};

type SpriteDraws = { left: number; right: number };

test('a cropped hand PNG publishes with its original proportions and colours', async ({ page }) => {
  let published: { layers: Record<string, string> } | undefined;
  await page.route('**/api/facecast/v2/output', async route => {
    if (route.request().method() === 'PUT') published = route.request().postDataJSON().output;
    await route.fulfill({ json: { output: published ?? null, revision: 'png-hand' } });
  });
  await page.goto(facecast + '?tab=avatar');
  const [base, hand] = await page.evaluate(() => {
    function png(width: number, height: number, colour: string) {
      const image = document.createElement('canvas');
      image.width = width;
      image.height = height;
      const ctx = image.getContext('2d')!;
      ctx.fillStyle = colour;
      ctx.fillRect(0, 0, width, height);
      return image.toDataURL().split(',')[1];
    }
    return [png(180, 160, '#283540'), png(36, 60, '#ca7a51')];
  });
  await page.getByRole('button', { name: 'Use PNG layers', exact: true }).click();
  await page.getByLabel('Base PNG', { exact: true }).setInputFiles({
    name: 'body.png', mimeType: 'image/png', buffer: Buffer.from(base, 'base64'),
  });
  await expect(page.locator('#layer-status')).toHaveText('Loaded Base.');
  await page.getByLabel('Left hand PNG', { exact: true }).setInputFiles({
    name: 'hand.png', mimeType: 'image/png', buffer: Buffer.from(hand, 'base64'),
  });
  await expect(page.locator('#layer-status')).toHaveText('Loaded Left hand.');
  await page.getByRole('tab', { name: 'Output', exact: true }).click();
  await page.getByRole('button', { name: 'Use in OBS', exact: true }).click();
  await expect(page.locator('#output-status')).toContainText('Avatar saved for OBS');
  const sprite = await page.evaluate(async source => {
    const image = await createImageBitmap(await (await fetch(source)).blob());
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    let covered = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] === 255) covered++;
    return { size: [image.width, image.height], covered, colour: [...ctx.getImageData(90, 80, 1, 1).data] };
  }, published!.layers.handLeft);
  expect(sprite).toEqual({ size: [180, 160], covered: 36 * 60, colour: [202, 122, 81, 255] });
});

test('Facecast V2 OBS draws matching palms and articulated fingers from the hand relay', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({ json: { style: 'ANIME_LIVE2D' } }));
  let relay: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws\/facecast\/v2\/tracking\?role=output$/, socket => {
    relay = socket;
    socket.send(JSON.stringify({ type: 'tracking_status', active: true }));
  });
  const avatar = { v: 1, avatar: 'bundled-HANA', background: 'transparent', color: '#17232f', size: 88, mirror: false };
  await page.goto(facecast + '?view=output#' + new URLSearchParams({ avatar: JSON.stringify(avatar) }));
  const stage = page.locator('#facecast-canvas');
  await expect(stage).toHaveAttribute('data-bundled-avatar', 'HANA');
  await expect.poll(() => Boolean(relay)).toBe(true);

  // Observe the two real bundled bitmaps at the output canvas, not in its preview.
  await stage.evaluate((canvas: HTMLCanvasElement) => {
    const paint = canvas.getContext('2d')!;
    const { left, right } = window.eval(`({
      left: bundledRig.layers.get('handLeft').bitmap,
      right: bundledRig.layers.get('handRight').bitmap
    })`) as { left: ImageBitmap; right: ImageBitmap };
    const draws = { left: 0, right: 0 };
    (window as Window & { facecastHandSpriteDraws?: SpriteDraws }).facecastHandSpriteDraws = draws;
    const drawImage = paint.drawImage;
    paint.drawImage = ((source: CanvasImageSource, ...coordinates: number[]) => {
      if (source === left) draws.left++;
      if (source === right) draws.right++;
      Reflect.apply(drawImage, paint, [source, ...coordinates]);
    }) as typeof paint.drawImage;
  });

  const pose = { eyes: [0, 0], brows: [0, 0], jaw: 0, lean: 0, turn: 0, nod: 0, smile: 0, pucker: 0,
    tongue: 0, duck: 0, face: true, pitch: 0 };

  async function sendHands(hands: Hand[], handsEnabled = true) {
    relay!.send(JSON.stringify({ type: 'pose', pose: { ...pose, hands, handsEnabled } }));
    await expect.poll(() => page.evaluate(() => window.eval(`({
      enabled: handTrackingReady(),
      hands: interactionTrackingHands(),
      painted: renderedPose?.hands ?? []
    })`))).toMatchObject({
      enabled: handsEnabled,
      hands,
      // Holding preserves the previous pixels. Its tracking flag updates in
      // the interaction state without waking an otherwise static canvas.
      painted: hands.map(({ tracked, observedPinch, ...visible }) => visible),
    });
  }

  function snapshot() {
    return stage.evaluate((canvas: HTMLCanvasElement) => {
      // Sample a copy so repeated reads cannot change the stream canvas's rasterization path.
      const copy = document.createElement('canvas');
      copy.width = 180;
      copy.height = 195;
      const paint = copy.getContext('2d', { willReadFrequently: true })!;
      return [110, 980].map(x => {
        paint.clearRect(0, 0, copy.width, copy.height);
        paint.drawImage(canvas, x, 245, copy.width, copy.height, 0, 0, copy.width, copy.height);
        const data = paint.getImageData(0, 0, copy.width, copy.height).data;
        let alpha = 0, opaque = 0, silhouette = 2166136261;
        for (let i = 3; i < data.length; i += 4) {
          alpha += data[i];
          if (data[i] > 180) opaque++;
          silhouette = Math.imul(silhouette ^ Number(data[i] > 180), 16777619);
        }
        return { alpha, opaque, silhouette };
      });
    });
  }

  await sendHands([], false);
  await expect(page.locator('#stage')).toHaveAttribute('data-tracking-relay', 'connected');
  const background = await snapshot();
  const left: Hand = { side: 'left', x: -1.13, y: .5, angle: 0, openness: .98, pinch: 0, opacity: 1,
    thumbRight: true, tracked: true, observedPinch: 0, fingers: [.94, .98, .98, .98, .98] };
  const right: Hand = { ...left, side: 'right', x: 1.13, thumbRight: false };
  await sendHands([left, right]);
  await expect.poll(() => page.evaluate(() => {
    const draws = (window as unknown as Window & { facecastHandSpriteDraws: SpriteDraws }).facecastHandSpriteDraws;
    return Math.min(draws.left, draws.right);
  })).toBeGreaterThan(0);
  const open = await snapshot();
  for (let i = 0; i < open.length; i++) expect(open[i].opaque).toBeGreaterThan(background[i].opaque + 400);

  // Holding the palm and pinch fixed on the left makes this a finger-only change.
  const point: Hand = { ...left, fingers: [.26, 1, .12, .16, .2] };
  const pinch: Hand = { ...right, pinch: .88, observedPinch: .96, fingers: [.32, .57, .64, .62, .54] };
  await sendHands([point, pinch]);
  const gestures = await snapshot();
  for (let i = 0; i < gestures.length; i++) {
    expect(gestures[i].opaque).toBeGreaterThan(background[i].opaque + 200);
    expect(gestures[i].silhouette).not.toBe(open[i].silhouette);
  }

  await sendHands([{ ...point, tracked: false }, pinch]);
  expect((await snapshot())[0].silhouette).toBe(gestures[0].silhouette);
  await sendHands([{ ...point, tracked: false, opacity: .25 }, pinch]);
  const faded = await snapshot();
  expect(faded[0].alpha).toBeGreaterThan(background[0].alpha + 1000);
  expect(faded[0].alpha).toBeLessThan(gestures[0].alpha);
  expect(faded[1].silhouette).toBe(gestures[1].silhouette);
  await sendHands([], false);
  expect(await snapshot()).toEqual(background);

  const mirrored = { ...avatar, mirror: true };
  await page.goto(facecast + '?view=output#' + new URLSearchParams({ avatar: JSON.stringify(mirrored) }));
  await expect.poll(() => page.evaluate(() => window.eval('settings.mirror'))).toBe(true);
  const mirroredBackground = await snapshot();
  await sendHands([left]);
  const mirroredHand = await snapshot();
  expect(mirroredHand[0]).toEqual(mirroredBackground[0]);
  expect(mirroredHand[1].opaque).toBeGreaterThan(mirroredBackground[1].opaque+400);
});
