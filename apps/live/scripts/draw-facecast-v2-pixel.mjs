import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { chibiPixelLayers } from '../facecast-v2/art-source/avatar-chibi-pixel.mjs';
import { odiPixelLayers } from '../facecast-v2/art-source/avatar-odi-pixel.mjs';
import { PIXEL_GRID } from '../facecast-v2/art-source/pixel-sprite.mjs';

const output = fileURLToPath(new URL('../public/facecast-v2/art/avatars/', import.meta.url));
const rigLayers = new Map([['CHIBI_PIXEL', chibiPixelLayers], ['ODI', odiPixelLayers]]);
const raw = { width: PIXEL_GRID, height: PIXEL_GRID, channels: 4 };
const portraitLayers = ['head', 'brows', 'eyesOpen', 'mouthClosed'];
const ids = process.argv.length > 2 ? process.argv.slice(2) : [...rigLayers.keys()];

function raster(sprite) {
  return sharp(sprite.data, { raw });
}

for (const id of ids) {
  const build = rigLayers.get(id);
  if (!build) throw new Error(`Unknown pixel avatar "${id}".`);
  const layers = build();
  const directory = join(output, id);
  await mkdir(directory, { recursive: true });
  for (const [name, sprite] of Object.entries(layers)) {
    await raster(sprite).resize(1024, 1024, { kernel: 'nearest' }).png().toFile(join(directory, name + '.png'));
  }
  await raster(layers.handLeft).flop().resize(1024, 1024, { kernel: 'nearest' }).png()
    .toFile(join(directory, 'handRight.png'));

  const portrait = await raster(layers.base)
    .composite(portraitLayers.map(name => ({ input: layers[name].data, raw })))
    .raw().toBuffer();
  await sharp(portrait, { raw }).resize(256, 256, { kernel: 'nearest' }).webp({ lossless: true })
    .toFile(join(directory, 'preview.webp'));
}
