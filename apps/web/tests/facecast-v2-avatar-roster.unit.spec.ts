import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { appearancePresetsV2 } from '../../live/facecast-v2/appearancePresetsV2';
import appearanceOptions from '../../live/facecast-v2/appearanceStyleOptionsV2.json';
import characters from '../../live/facecast-v2/bundledCharacters.json';
import { styleRegistryV2 } from '../../live/facecast-v2/styleRegistryV2';

const live = resolve(__dirname, '../../live');
const characterLayers = [
  'base', 'head', 'eyesOpen', 'eyesClosed', 'brows',
  'mouthClosed', 'mouthOpen', 'mouthSmile', 'mouthFrown', 'mouthRound', 'mouthTongue',
  'handLeft', 'handRight', 'pet',
];

test('the active V2 gallery ships distinct, complete avatar rigs', () => {
  const styles = new Set<string>(styleRegistryV2.map(style => style.id));
  const defaultRigs = ['MANGA_INK', 'MANHWA_WEBTOON', 'CARTOON_EMOTE', 'SEMI_REALISTIC', 'STYLIZED_3D', 'CHIBI_PIXEL'];
  expect(Object.fromEntries(characters.map(({ id, name, style }) => [id, { name, style }]))).toEqual({
    HANA: { name: 'Hana', style: 'ANIME_LIVE2D' },
    REN: { name: 'Ren', style: 'ANIME_LIVE2D' },
    MOCHI: { name: 'Mochi', style: 'KAWAII_JAPANESE' },
    KOMUGI: { name: 'Komugi', style: 'KAWAII_JAPANESE' },
    YUZU: { name: 'Yuzu', style: 'KAWAII_JAPANESE' },
    MAME: { name: 'Mame', style: 'KAWAII_JAPANESE' },
    BORI: { name: 'Bori', style: 'KAWAII_KOREAN' },
    DALKOM: { name: 'Dalkom', style: 'KAWAII_KOREAN' },
    NORI: { name: 'Nori', style: 'STYLIZED_3D' },
    YUNA: { name: 'Yuna', style: 'MANHWA_WEBTOON' },
    BASIL: { name: 'Basil', style: 'CARTOON_EMOTE' },
    ODI: { name: 'Odi', style: 'CHIBI_PIXEL' },
  });
  const illustratedStyles = new Set([...defaultRigs, ...characters.map(({ style }) => style)]);
  expect(illustratedStyles.size).toBe(9);
  expect([...illustratedStyles].every(style => styles.has(style))).toBe(true);
  expect(illustratedStyles.has('MASCOT_BADGE')).toBe(false);
  const rigIds = [...defaultRigs, ...characters.map(character => character.id)];
  const artwork = resolve(live, 'public/facecast-v2/art/avatars');
  expect(new Set(rigIds).size).toBe(rigIds.length);
  expect(readdirSync(artwork, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort())
    .toEqual([...rigIds].sort());

  const previews = new Set<string>();
  for (const id of rigIds) {
    const folder = resolve(artwork, id);
    const preview = readFileSync(resolve(folder, 'preview.webp'));
    expect(preview.subarray(8, 12).toString('ascii'), id).toBe('WEBP');
    previews.add(createHash('sha256').update(preview).digest('hex'));
    const mouthVariants = new Set<string>();
    for (const layer of characterLayers) {
      const png = readFileSync(resolve(folder, layer + '.png'));
      const label = id + '/' + layer;
      expect(png.subarray(0, 8).toString('hex'), label).toBe('89504e470d0a1a0a');
      expect([png.readUInt32BE(16), png.readUInt32BE(20), png[25]], label).toEqual([1024, 1024, 6]);
      if (layer.startsWith('mouth')) mouthVariants.add(createHash('sha256').update(png).digest('hex'));
    }
    expect(mouthVariants.size, id).toBe(6);
  }
  expect(previews.size).toBe(rigIds.length);
});

test('the custom avatar editor has distinct starting designs with valid artwork options', () => {
  const names = new Set<string>();
  for (const { id } of styleRegistryV2) {
    const options = appearanceOptions[id];
    const designs = appearancePresetsV2[id];
    expect(designs.female.colors, id).not.toEqual(designs.male.colors);
    for (const body of ['female', 'male'] as const) {
      const design = designs[body];
      const { name } = design;
      expect(names.has(name), name).toBe(false);
      names.add(name);
      expect(design.parts.body, name).toBe(body);
      for (const key of ['primary', 'secondary', 'accent', 'hair', 'eyes', 'detail']) {
        expect(design.colors[key], `${name} ${key}`).toMatch(/^#[a-f0-9]{6}$/i);
      }
      expect(options.finishes.map(({ id }) => id), name).toContain(design.art?.finish ?? 'default');
      expect(options.details.map(({ id }) => id), name).toContain(design.art?.detail ?? 'default');
      expect(options.lighting.map(({ id }) => id), name).toContain(design.art?.lighting ?? 'default');
      expect(options.patterns.map(({ id }) => id), name).toContain(design.art?.pattern ?? 'default');
    }
  }
});
