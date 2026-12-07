import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { basilEmoteLayers } from '../facecast-v2/art-source/avatar-basil-emote.mjs';
import { warmEmoteLayers } from '../facecast-v2/art-source/avatar-warm-emote.mjs';

const output = fileURLToPath(new URL('../public/facecast-v2/art/avatars/', import.meta.url));
const rigs = new Map([['CARTOON_EMOTE', warmEmoteLayers], ['BASIL', basilEmoteLayers]]);
const ids = process.argv.length > 2 ? process.argv.slice(2) : [...rigs.keys()];

function raster(art, size) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 256 256">${art}</svg>`;
  return sharp(Buffer.from(svg)).ensureAlpha();
}

for (const id of ids) {
  const draw = rigs.get(id);
  if (!draw) throw new Error(`Unknown Warm Cartoon avatar "${id}".`);
  const layers = draw();
  const directory = join(output, id);
  await mkdir(directory, { recursive: true });
  for (const [name, art] of Object.entries(layers)) {
    await raster(art, 1024).png().toFile(join(directory, name + '.png'));
  }
  await raster(layers.handLeft, 1024).flop().png().toFile(join(directory, 'handRight.png'));
  const portrait = layers.base + layers.head + layers.brows + layers.eyesOpen + layers.mouthClosed;
  await raster(portrait, 256).webp({ lossless: true }).toFile(join(directory, 'preview.webp'));
}
