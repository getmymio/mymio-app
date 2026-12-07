import { expect, test } from '@playwright/test';
import { appearancePresetsV2, type AppearanceDesignV2 } from '../../live/facecast-v2/appearancePresetsV2';
import appearanceOptions from '../../live/facecast-v2/appearanceStyleOptionsV2.json';
import type { AppearanceStudioBridgeV2 } from '../../live/facecast-v2/appearanceStudioV2';
import { styleRegistryV2 } from '../../live/facecast-v2/styleRegistryV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';

test('the desktop designer frames its starting bodies and custom outfits', async ({ page }) => {
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  await expect(page.getByRole('region', { name: 'Avatar art styles' })).toBeVisible();
  const portraits = styleRegistryV2.flatMap(({ id: style }) => {
    const options = appearanceOptions[style];
    const palette = options.palettes[0];
    return Object.values(appearancePresetsV2[style]).flatMap(preset => {
      const design: AppearanceDesignV2 = { ...preset, style };
      const outfit: AppearanceDesignV2 = {
        ...design,
        parts: { ...design.parts, clothes: design.parts.clothes === 'armor' ? 'jacket' : 'armor' },
        colors: { ...design.colors, secondary: palette.outfit, accent: palette.trim },
        art: { finish: options.finishes[1].id, pattern: options.patterns[1].id },
      };
      return [{ variant: 'Starter', design }, { variant: 'Custom outfit', design: outfit }];
    });
  });

  const sampled = await page.evaluate(portraits => {
    const { MymioFacecastV2: bridge } = window as unknown as Window & { MymioFacecastV2: AppearanceStudioBridgeV2 };
    const canvas = document.createElement('canvas');
    const brush = canvas.getContext('2d', { willReadFrequently: true })!;
    const poses = [
      { label: 'centered', pose: {} },
      { label: 'tilt left', pose: { turn: -.72, nod: .35, lean: -.24 } },
      { label: 'tilt right', pose: { turn: .72, nod: .35, lean: .24 } },
      { label: 'look up', pose: { nod: -.83 } },
      { label: 'look down', pose: { nod: .83 } },
    ];
    const results = [];
    for (const { variant, design } of portraits) {
      for (const [width, height] of [[80, 80], [256, 256], [420, 360]]) {
        canvas.width = width;
        canvas.height = height;
        for (const { label, pose } of width === 420 ? poses : poses.slice(0, 1)) {
          bridge.paintStudioAppearance(design, canvas, pose);
          const pixels = brush.getImageData(0, 0, width, height).data;
          let opaque = 0, border = 0;
          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              if (pixels[(y * width + x) * 4 + 3] < 128) continue;
              opaque++;
              if (x === 0 || x === width - 1 || y === 0 || y === height - 1) border++;
            }
          }
          results.push({ name: `${design.name} / ${variant} / ${width}×${height} / ${label}`, opaqueRatio: opaque / (width * height), border });
        }
      }
    }
    return results;
  }, portraits);

  expect(sampled).toHaveLength(portraits.length * 7);
  for (const { name, opaqueRatio, border } of sampled) {
    expect.soft(opaqueRatio, name).toBeGreaterThan(.05);
    expect.soft(border, name).toBe(0);
  }
});
