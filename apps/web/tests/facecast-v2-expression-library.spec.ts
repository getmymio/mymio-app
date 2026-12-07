import { expect, test, type Locator } from '@playwright/test';
import { appearancePresetsV2, type AppearanceDesignV2 } from '../../live/facecast-v2/appearancePresetsV2';
import bundledCharacters from '../../live/facecast-v2/bundledCharacters.json';
import { faceExpressionGroupsV2, type FaceChannelsV2 } from '../../live/facecast-v2/faceExpressionsV2';
import { styleRegistryV2 } from '../../live/facecast-v2/styleRegistryV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const standaloneRigs = ['MANGA_INK', 'MANHWA_WEBTOON', 'CARTOON_EMOTE', 'SEMI_REALISTIC', 'STYLIZED_3D', 'CHIBI_PIXEL'];
const rigIds = [...standaloneRigs, ...bundledCharacters.map(({ id }) => id)];
const cases: { id: string; design?: AppearanceDesignV2 }[] = [
  ...rigIds.map(id => ({ id })),
  ...styleRegistryV2.map(({ id: style }) => ({
    id: `Studio ${style}`,
    design: { style, ...appearancePresetsV2[style].female },
  })),
];
const labels = ['Big grin', 'Shocked', 'Disappointed', 'Skeptical', 'Sleepy', 'Tongue out'];
const tonguePose = faceExpressionGroupsV2.flatMap(([, entries]) => entries)
  .find(({ label }) => label === 'Tongue out')!.pose;

function stageFace(stage: Locator) {
  return stage.evaluate(async (canvas: HTMLCanvasElement) => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const copy = document.createElement('canvas');
    copy.width = 256;
    copy.height = 200;
    const probe = copy.getContext('2d', { willReadFrequently: true })!;
    probe.drawImage(canvas, 384, 108, 512, 400, 0, 0, copy.width, copy.height);
    const rgba = probe.getImageData(0, 0, copy.width, copy.height).data;
    return rgba.reduce((hash, value) => Math.imul(hash ^ value, 16777619), 2166136261);
  });
}

for (const { id, design } of cases) {
  test(`${id} renders distinct face expressions in the private preview`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const style = design?.style ?? bundledCharacters.find(avatar => avatar.id === id)?.style ?? id;
    await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({ json: { style } }));
    await page.addInitScript(({ id, design }) => {
      localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({
        art: design ? 'studio' : `bundled-${id}`, idle: 0,
      }));
      if (design) localStorage.setItem('mymio.facecast.appearance.v2', JSON.stringify(design));
    }, { id, design });
    await page.goto(`${prefix}/facecast-v2/index.html?tab=avatar`);
    const stage = page.locator('#facecast-canvas');
    if (design) await expect(stage).toHaveAttribute('data-avatar-art-style', design.style);
    else await expect(stage).toHaveAttribute('data-bundled-avatar', id);
    await page.getByText('Expression preview', { exact: true }).click();
    const choice = page.getByRole('combobox', { name: 'Expression', exact: true });
    const preview = page.getByRole('img', { name: 'Private expression preview', exact: true });
    for (const [group, entries] of faceExpressionGroupsV2) {
      const options = choice.locator(`optgroup[label="${group}"] option`);
      await expect(options).toHaveText(entries.map(({ label }) => label));
    }
    const stageBefore = await stageFace(stage);

    const { smallestChange, tonguePixels } = await preview.evaluate((node, { labels, tonguePose }) => {
      const canvas = node as HTMLCanvasElement;
      const picker = canvas.closest('details')!.querySelector('select')!;
      // Read a cropped copy so the preview's canvas does not change its rendering mode.
      const sample = document.createElement('canvas');
      sample.width = Math.round(canvas.width * .60);
      sample.height = Math.round(canvas.height * .73);
      const probe = sample.getContext('2d', { willReadFrequently: true })!;
      function facePixels(source: HTMLCanvasElement) {
        probe.clearRect(0, 0, sample.width, sample.height);
        probe.drawImage(source, -Math.round(canvas.width * .20), -Math.round(canvas.height * .09));
        return probe.getImageData(0, 0, sample.width, sample.height).data;
      }

      function difference(before: Uint8ClampedArray, after: Uint8ClampedArray) {
        let pixels = 0;
        for (let index = 0; index < before.length; index += 4) {
          if (before[index + 3] < 100 || after[index + 3] < 100) continue;
          const change = Math.abs(before[index] - after[index]) + Math.abs(before[index + 1] - after[index + 1])
            + Math.abs(before[index + 2] - after[index + 2]);
          if (change > 40) pixels++;
        }
        return pixels;
      }

      const frames = [facePixels(canvas)];
      for (const label of labels) {
        picker.value = label;
        picker.dispatchEvent(new Event('change', { bubbles: true }));
        frames.push(facePixels(canvas));
      }
      let smallestChange = Infinity;
      for (let index = 1; index < frames.length; index++) {
        for (let previous = 0; previous < index; previous++) {
          smallestChange = Math.min(smallestChange, difference(frames[previous], frames[index]));
        }
      }

      const bridge = (window as Window & { MymioFacecastV2?: {
        paintExpressionPreview(pose: Partial<FaceChannelsV2>, canvas: HTMLCanvasElement): void;
      } }).MymioFacecastV2!;
      const tongueCanvas = document.createElement('canvas');
      tongueCanvas.width = canvas.width;
      tongueCanvas.height = canvas.height;
      bridge.paintExpressionPreview({ ...tonguePose, tongue: 0 }, tongueCanvas);
      const tucked = facePixels(tongueCanvas);
      bridge.paintExpressionPreview(tonguePose, tongueCanvas);
      return { smallestChange, tonguePixels: difference(tucked, facePixels(tongueCanvas)) };
    }, { labels, tonguePose });

    expect(smallestChange).toBeGreaterThan(24);
    expect(tonguePixels).toBeGreaterThan(2);
    await expect(choice).toHaveValue('Tongue out');
    await page.getByRole('button', { name: 'Play expression', exact: true }).click();
    await expect(page.getByText('Tongue out shown as a still preview.', { exact: true })).toBeVisible();
    expect(await stageFace(stage)).toBe(stageBefore);
  });
}
