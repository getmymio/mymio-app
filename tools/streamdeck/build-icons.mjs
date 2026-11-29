import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const directory = new URL('./local.mymio.launchpad.sdPlugin/images/', import.meta.url);
await mkdir(directory, { recursive: true });
const brand = await readFile(new URL('../../apps/live/public/icon.svg', import.meta.url), 'utf8');
const waveform = 'M16 26v12M24 19v26M32 13v38M40 22v20M48 27v10';
const svg = (content) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${content}</svg>`;
const white = svg(`<path d="${waveform}" stroke="#ffffff" stroke-width="5" stroke-linecap="round"/>`);
const key = svg(`<rect width="64" height="64" rx="15" fill="#1b1d21"/>
  <path d="${waveform}" transform="translate(9.6 1.6) scale(.7)" stroke="#ef957f" stroke-width="4" stroke-linecap="round"/>`);

for (const [name, image, size] of [['plugin', brand, 256], ['category', white, 28], ['action', white, 20], ['key', key, 72]]) {
  for (const scale of [1, 2]) {
    const filename = `${name}${scale === 2 ? '@2x' : ''}.png`;
    await sharp(Buffer.from(image), { density: 300 }).resize(size * scale).png()
      .toFile(fileURLToPath(new URL(filename, directory)));
  }
}
