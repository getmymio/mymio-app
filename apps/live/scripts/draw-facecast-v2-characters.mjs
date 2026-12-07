import {mkdir, readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import sharp from 'sharp';
import {originalCharacterRigs} from '../facecast-v2/art-source/avatar-original-characters.mjs';

const output = fileURLToPath(new URL('../public/facecast-v2/art/avatars/', import.meta.url));

async function render(defs, art, size, pixel) {
  const grid = pixel ? 64 : size;
  const edges = pixel ? ' shape-rendering="crispEdges"' : '';
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${grid}" height="${grid}" viewBox="0 0 256 256"${edges}><defs>${defs}</defs>${art}</svg>`);
  const image = sharp(svg);
  if (!pixel) return image;
  return sharp(await image.png().toBuffer()).resize(size,size,{kernel:'nearest'});
}

const catalog = JSON.parse(await readFile(new URL('../facecast-v2/bundledCharacters.json', import.meta.url), 'utf8'));
const activeCharacters = new Set(catalog.map(({id}) => id));
const rigs=originalCharacterRigs().filter(({id}) => activeCharacters.has(id));
const requested=new Set(process.argv.slice(2));
const accessories=new Set(['handLeft','handRight','pet']);
for (const id of requested) {
  if (!rigs.some(rig=>rig.id===id)) throw new Error(`Unknown Facecast character "${id}".`);
}
for (const {id,layers,defs,pixel} of rigs) {
  if (requested.size && !requested.has(id)) continue;
  // These complete rigs have separate portrait and accessory generators.
  if (id==='NORI' || id==='ODI' || id==='BASIL') continue;
  const authoredPortrait=id!=='YUNA';
  const directory=join(output,id);
  await mkdir(directory,{recursive:true});
  for (const [name,art] of Object.entries(layers)) {
    if (!authoredPortrait && !accessories.has(name)) continue;
    const image = await render(defs,art,1024,pixel);
    await image.png({compressionLevel:9}).toFile(join(directory,name+'.png'));
  }
  if (!authoredPortrait) continue;
  const portrait=layers.base+layers.head+layers.brows+layers.eyesOpen+layers.mouthClosed;
  const preview = await render(defs,portrait,256,pixel);
  await preview.webp({quality:92,alphaQuality:100}).toFile(join(directory,'preview.webp'));
}
