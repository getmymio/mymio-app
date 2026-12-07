import { expect, test } from '@playwright/test';
import bundledCharacters from '../../live/facecast-v2/bundledCharacters.json';

const root = (process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live') + '/facecast-v2';
const rigIds = ['MANGA_INK', 'MANHWA_WEBTOON', 'CARTOON_EMOTE', 'SEMI_REALISTIC', 'STYLIZED_3D', 'CHIBI_PIXEL',
  ...bundledCharacters.map(({ id }) => id)];

test('bundled avatars and designer styles open, round, widen and close their mouths', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({
    json: { style: route.request().method() === 'PUT' ? route.request().postDataJSON().style : 'ANIME_LIVE2D' },
  }));
  await page.goto(root + '/index.html?tab=avatar');
  await page.getByText('Expression preview', { exact: true }).click();
  const picker = page.getByRole('combobox', { name: 'Expression', exact: true });
  await picker.selectOption('Wide vowel');
  await expect(picker).toHaveValue('Wide vowel');
  const results = await page.evaluate(async ({ rigs, module }) => {
    type Pose = { jaw?: number; mouthWide?: number; lipPress?: number; pucker?: number };
    const { appearancePresetsV2 } = await import(module);
    const bridge = (window as unknown as { MymioFacecastV2: {
      useBundledAvatar(id: string): Promise<void>;
      applyStudioAppearance(design: object): Promise<void>;
      paintExpressionPreview(pose: Pose, canvas: HTMLCanvasElement): void;
    } }).MymioFacecastV2;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 400;
    const copy = document.createElement('canvas');
    copy.width = 250;
    copy.height = 132;
    const ctx = copy.getContext('2d', { willReadFrequently: true })!;
    function sample(pose: Pose) {
      bridge.paintExpressionPreview(pose, canvas);
      ctx.clearRect(0, 0, copy.width, copy.height);
      ctx.drawImage(canvas, -195, -165);
      return ctx.getImageData(0, 0, copy.width, copy.height).data;
    }
    function difference(first: Uint8ClampedArray, second: Uint8ClampedArray) {
      let changed = 0;
      for (let i = 0; i < first.length; i += 4) {
        if (first[i + 3] < 140 || second[i + 3] < 140) continue;
        if (Math.abs(first[i] - second[i]) + Math.abs(first[i + 1] - second[i + 1]) + Math.abs(first[i + 2] - second[i + 2]) > 30) changed++;
      }
      return changed;
    }
    function measure(id: string) {
      const rest = sample({});
      const opened = sample({ jaw: .72 });
      return {
        id, opened: difference(rest, opened), pressed: difference(rest, sample({ jaw: .72, lipPress: 1 })),
        rounded: difference(opened, sample({ jaw: .72, pucker: .95 })),
        wide: difference(opened, sample({ jaw: .72, mouthWide: .95 })),
      };
    }
    const measured = [];
    for (const id of rigs) {
      await bridge.useBundledAvatar(id);
      measured.push(measure(id));
    }
    for (const style of Object.keys(appearancePresetsV2)) {
      await bridge.applyStudioAppearance({ ...appearancePresetsV2[style].female, style });
      measured.push(measure('Designer ' + style));
    }
    return measured;
  }, { rigs: rigIds, module: root + '/modules/appearancePresetsV2.js' });
  expect(results).toHaveLength(28);
  for (const result of results) {
    expect(result.opened, `${result.id} open mouth`).toBeGreaterThan(30);
    expect(result.pressed, `${result.id} lip closure`).toBeLessThan(result.opened * .80);
    expect(result.rounded, `${result.id} rounded mouth`).toBeGreaterThan(15);
    expect(result.wide, `${result.id} wider mouth`).toBeGreaterThan(10);
  }
});

test('uploaded mouth layers respond to talk shapes and lip closure', async ({ page }) => {
  await page.goto(root + '/index.html?tab=avatar');
  await page.getByRole('button', { name: 'Use PNG layers', exact: true }).click();
  const images = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d')!;
    function draw(x: number, y: number, w: number, h: number, color: string) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
      ctx.fill();
      return canvas.toDataURL().split(',')[1];
    }
    return [draw(128, 124, 103, 108, '#df9668'), draw(128, 162, 31, 4, '#461d28'), draw(128, 169, 28, 14, '#461d28')];
  });
  for (const [index, label] of ['Base', 'Mouth closed', 'Mouth open'].entries()) {
    await page.getByLabel(label + ' PNG', { exact: true }).setInputFiles({
      name: `layer-${index}.png`, mimeType: 'image/png', buffer: Buffer.from(images[index], 'base64'),
    });
    await expect(page.locator('#layer-status')).toHaveText(`Loaded ${label}.`);
  }
  await page.getByText('Expression preview', { exact: true }).click();
  const menu = page.getByRole('combobox', { name: 'Expression', exact: true });
  const preview = page.getByRole('img', { name: 'Private expression preview' });
  const renders = new Set<string>();
  for (const label of ['Speaking', 'Wide vowel', 'Rounded vowel', 'Press lips together']) {
    await menu.selectOption(label);
    renders.add(await preview.evaluate((node: HTMLCanvasElement) => node.toDataURL()));
  }
  expect(renders.size).toBe(4);
  const [closed, open] = await page.evaluate(() => window.eval(`
    (() => {
      const brush = document.createElement('canvas').getContext('2d');
      return [0,1].map(jaw => {
        brush.resetTransform();
        applyPngHeadPose(brush,{turn:.72,nod:.58,lean:-.30,jaw},350,420);
        const {a,b,c,d,e,f}=brush.getTransform();
        return [a,b,c,d,e,f];
      });
    })()
  `) as [number[], number[]]);
  expect(closed).not.toEqual([1, 0, 0, 1, 0, 0]);
  expect(open).toEqual(closed);
});
