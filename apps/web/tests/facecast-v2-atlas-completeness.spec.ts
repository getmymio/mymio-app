import { expect, test } from '@playwright/test';
import { effectAssetIdsV2 } from '../../live/facecast-v2/effectPromptBuilderV2';
import { styleRegistryV2 } from '../../live/facecast-v2/styleRegistryV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';

test('the local atlas for each Facecast V2 style has distinct visible artwork in every tile', async ({ page }) => {
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  const styles = styleRegistryV2.map(({ id }) => id);
  const atlases = await page.evaluate(async styles => {
    const canvas = document.createElement('canvas');
    const brush = canvas.getContext('2d', { willReadFrequently: true })!;
    const results = [];
    for (const style of styles) {
      const [metadata, texture] = await Promise.all([
        fetch(`./art/effects/${style}.json`),
        fetch(`./art/effects/${style}.png`),
      ]);
      if (!metadata.ok || !texture.ok) throw new Error(`Could not load the bundled ${style} effects atlas.`);
      const { sprites } = await metadata.json() as { sprites: Record<string, [number, number, number, number]> };
      const bitmap = await createImageBitmap(await texture.blob());
      try {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        brush.drawImage(bitmap, 0, 0);
        const tiles = Object.entries(sprites).map(([id, [x, y, width, height]]) => {
          const pixels = brush.getImageData(x, y, width, height).data;
          let signature = 2166136261, visible = 0, transparent = 0;
          let left = width, right = -1, top = height, bottom = -1;
          for (let i = 0; i < pixels.length; i += 4) {
            const alpha = pixels[i + 3];
            if (alpha === 0) transparent++;
            if (alpha >= 16) {
              const px = (i / 4) % width, py = Math.floor(i / 4 / width);
              left = Math.min(left, px);
              right = Math.max(right, px);
              top = Math.min(top, py);
              bottom = Math.max(bottom, py);
              visible++;
            }
            for (let channel = 0; channel < 4; channel++) signature = Math.imul(signature ^ pixels[i + channel], 16777619);
          }
          return {
            id,
            signature: `${width}x${height}:${signature}`,
            visibleRatio: visible / (width * height),
            transparentRatio: transparent / (width * height),
            widthRatio: (right - left + 1) / width,
            heightRatio: (bottom - top + 1) / height,
          };
        });
        results.push({ style, tiles });
      } finally {
        bitmap.close();
      }
    }
    return results;
  }, styles);

  const shapesByAsset = new Map(effectAssetIdsV2.map(id => [id as string, new Set<string>()]));
  for (const { style, tiles } of atlases) {
    expect(tiles.map(({ id }) => id).sort(), style).toEqual([...effectAssetIdsV2].sort());
    expect(new Set(tiles.map(({ signature }) => signature)).size, style).toBe(tiles.length);
    for (const tile of tiles) {
      const artwork = `${style}/${tile.id}`;
      expect.soft(tile.visibleRatio, artwork).toBeGreaterThan(.01);
      expect.soft(tile.transparentRatio, artwork).toBeGreaterThan(.005);
      expect.soft(tile.widthRatio, artwork).toBeGreaterThan(.5);
      expect.soft(tile.heightRatio, artwork).toBeGreaterThan(.5);
      shapesByAsset.get(tile.id)!.add(tile.signature);
    }
  }
  for (const [asset, signatures] of shapesByAsset) expect(signatures.size, asset).toBe(styles.length);
});
