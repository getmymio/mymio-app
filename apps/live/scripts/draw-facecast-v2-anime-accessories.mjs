import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { animeAccessoryRig } from '../facecast-v2/art-source/avatar-anime-accessories.mjs';

const output = fileURLToPath(new URL('../public/facecast-v2/art/avatars/', import.meta.url));
const catalog = JSON.parse(await readFile(new URL('../facecast-v2/bundledCharacters.json', import.meta.url), 'utf8'));
const activeAnime = new Set(catalog.filter(({style}) => style === 'ANIME_LIVE2D').map(({id}) => id));
const ids = process.argv.length > 2 ? process.argv.slice(2) : [...activeAnime];
const rigs = ids.map(id => {
  const accessories = activeAnime.has(id) ? animeAccessoryRig(id) : null;
  if (!accessories) throw new Error(`Unknown anime avatar "${id}".`);
  return { id, accessories };
});

for (const { id, accessories } of rigs) {
  const folder = join(output, id);
  await mkdir(folder, { recursive: true });
  for (const [name, art] of Object.entries(accessories.layers)) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 256 256"><defs>${accessories.defs}</defs>${art}</svg>`;
    await sharp(Buffer.from(svg)).ensureAlpha().png({ compressionLevel: 9 }).toFile(join(folder, name + '.png'));
  }
}
