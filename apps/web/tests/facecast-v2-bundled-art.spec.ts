import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {expect, test} from '@playwright/test';
import ts from 'typescript';
import {styleRegistryV2} from '../../live/facecast-v2/styleRegistryV2';

type Sample = {image: string; alpha: number[]; filter: string; smooth: boolean};
type TestWindow = Window & {bundledStyleSample: (style: string) => Sample};

test('shipped avatar styles preserve the local rig and render distinctly offline', async ({page}) => {
  const source = readFileSync(resolve(__dirname, '../../live/facecast-v2/bundledAvatarArtV2.ts'), 'utf8');
  const module = ts.transpile(source + `
    window.bundledStyleSample = style => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const brush = canvas.getContext('2d');
      renderBundledAvatarV2(style, brush, target => {
        const {width, height} = target.canvas;
        target.fillStyle = '#724ca8';
        target.fillRect(width*.16, height*.2, width*.68, height*.63);
        target.fillStyle = '#fcba79';
        target.fillRect(width*.19, height*.25, width*.28, height*.47);
        target.clearRect(width*.46, height*.43, width*.16, height*.24);
      });
      return {
        image: canvas.toDataURL(),
        alpha: [[0,0], [319,179], [170,90], [84,92], [232,97]].map(([x,y]) => brush.getImageData(x,y,1,1).data[3]),
        filter: brush.filter,
        smooth: brush.imageSmoothingEnabled,
      };
    };
  `, {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext});
  await page.addScriptTag({type: 'module', content: module});
  await page.waitForFunction(() => typeof (window as unknown as TestWindow).bundledStyleSample === 'function');

  const styles = styleRegistryV2.map(style => style.id);
  const output = await page.evaluate(ids => ids.map(id => {
    const sample = (window as unknown as TestWindow).bundledStyleSample;
    return {first: sample(id), second: sample(id)};
  }), styles);

  expect(styles).toHaveLength(10);
  expect(new Set(output.map(({first}) => first.image)).size).toBe(styles.length);
  for (const {first, second} of output) {
    expect(first).toEqual(second);
    expect(first.alpha).toEqual([0,0,0,255,255]);
    expect(first.filter).toBe('none');
    expect(first.smooth).toBe(true);
  }
});

test('expression previews draw the included rig companion or the matching style art', async ({page}) => {
  const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
  await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({json: {
    style: route.request().method() === 'PUT' ? route.request().postDataJSON().style : 'ANIME_LIVE2D',
  }}));
  await page.route('**/api/facecast/v2/effect-assets/*', route => route.fulfill({json: {assets: [], revisions: {}}}));
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  await expect(page.getByRole('region', {name: 'Avatar art styles'})).toBeVisible();

  const drawn = await page.evaluate(async () => {
    const bridge = (window as Window & {MymioFacecastV2?: {
      useBundledAvatar(id: string): Promise<void>;
      applyStudioAppearance(design: object, id: string): Promise<void>;
      paintExpressionPreview(pose: object, canvas: HTMLCanvasElement): void;
    }}).MymioFacecastV2!;
    const canvas = document.createElement('canvas');
    canvas.width = 420;
    canvas.height = 360;
    function drawsCompanion(sprite: ImageBitmap) {
      let drawn = false;
      const prototype = CanvasRenderingContext2D.prototype;
      const draw = prototype.drawImage;
      prototype.drawImage = function (image, ...coordinates: number[]) {
        if (image === sprite) drawn = true;
        Reflect.apply(draw, this, [image, ...coordinates]);
      };
      try {
        bridge.paintExpressionPreview({}, canvas);
      } finally {
        prototype.drawImage = draw;
      }
      return drawn;
    }
    const drawn: string[] = [];
    for (const id of ['MOCHI', 'SEMI_REALISTIC']) {
      await bridge.useBundledAvatar(id);
      const sprite = window.eval('avatarPngLayers(settings.art).get("pet").bitmap') as ImageBitmap;
      if (drawsCompanion(sprite)) drawn.push(id);
    }
    await bridge.applyStudioAppearance({
      style: 'ANIME_LIVE2D', name: 'Local preview', parts: {body: 'female', pet: 'cat'}, colors: {},
    }, 'pet-preview');
    await window.eval('effectRenderer.cache.setStyle("ANIME_LIVE2D")');
    const atlas = window.eval('effectRenderer.spriteSource("pet_cat")') as {image: ImageBitmap} | undefined;
    if (atlas && drawsCompanion(atlas.image)) drawn.push('ANIME_LIVE2D');
    return drawn;
  });
  expect(drawn).toEqual(['MOCHI', 'SEMI_REALISTIC', 'ANIME_LIVE2D']);
});

test('an open expression preview refreshes when local companion artwork finishes loading', async ({page}) => {
  const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
  let releaseArt!: () => void;
  const artReady = new Promise<void>(resolve => { releaseArt = resolve; });
  let selectedStyle = 'ANIME_LIVE2D';
  await page.route('**/api/facecast/v2/effects-style', route => {
    if (route.request().method() === 'PUT') selectedStyle = route.request().postDataJSON().style;
    return route.fulfill({json: {style: selectedStyle}});
  });
  await page.route('**/api/facecast/v2/effect-assets/*', route => route.fulfill({json: {assets: [], revisions: {}}}));
  await page.route('**/art/effects/MASCOT_BADGE.png', async route => {
    await artReady;
    await route.continue();
  });
  try {
    await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
    await expect(page.getByRole('region', {name: 'Avatar art styles'})).toBeVisible();
    await page.evaluate(async () => {
      const bridge = (window as Window & {MymioFacecastV2?: {
        applyStudioAppearance(design: object, id: string): Promise<void>;
      }}).MymioFacecastV2!;
      await bridge.applyStudioAppearance({
        style: 'MASCOT_BADGE', name: 'Local preview', parts: {body: 'female', pet: 'cat'}, colors: {},
      }, 'pet-preview');
    });
    await page.getByText('Expression preview', {exact: true}).click();
    const preview = page.getByRole('img', {name: 'Private expression preview'});
    await expect.poll(() => preview.evaluate((canvas: HTMLCanvasElement) =>
      canvas.getContext('2d')!.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3])).toBeGreaterThan(0);
    const fallback = await preview.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
    releaseArt();
    await expect.poll(() => preview.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL())).not.toBe(fallback);
  } finally {
    releaseArt();
  }
});
