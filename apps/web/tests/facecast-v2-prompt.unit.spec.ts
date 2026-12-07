import {expect, test} from '@playwright/test';
import {avatarArtFilesV2, buildPromptV2, type AvatarDesignV1, type LayerId} from '../../live/facecast-v2/promptBuilderV2';
import {styleRegistryV2} from '../../live/facecast-v2/styleRegistryV2';

test('every style can target each transparent rig asset', () => {
  const layers = Object.keys(avatarArtFilesV2) as LayerId[];
  expect(layers).toHaveLength(15);
  expect(new Set(styleRegistryV2.map(style => style.id)).size).toBe(styleRegistryV2.length);
  for (const {id, description} of styleRegistryV2) {
    for (const layer of layers) {
      const prompt = buildPromptV2(null, id, layer);
      expect(prompt).toContain(`Target Layer: ${layer}\n`);
      expect(prompt).toContain(`Packaged file: ${avatarArtFilesV2[layer]}`);
      expect(prompt).toContain(description);
      expect(prompt).toContain('pure transparent alpha channel');
      expect(prompt).not.toContain('{{');
    }
  }
});

test('the same V1 character and palette survive preview and locked asset prompts', () => {
  const design: AvatarDesignV1 = {
    base: 'tauren-moonwarden',
    speciesStyle: 'Tauren',
    parts: {
      body: 'female', face: 'bovine', neckWidth: 22, eyeY: -15, earY: 13, noseY: 10, mouthY: -6,
      feature: 'bovine-curled-horns', feature2: 'moon', clothes: 'robes', classArmor: 'druid',
      weapon: 'moon-staff', weaponSide: 'left', pet: 'shelf-elf', petSide: 'right',
    },
    colors: {
      primary: '#102030', secondary: '#203040', accent: '#304050', hair: '#405060', eyes: '#506070', detail: '#607080',
    },
  };
  const preview = buildPromptV2(design, 'CARTOON_EMOTE', 'preview');
  const mouth = buildPromptV2(design, 'CARTOON_EMOTE', 'rounded_mouth');
  expect(preview.split('[3. CHARACTER SPECIFICATION')[1]).toBe(mouth.split('[3. CHARACTER SPECIFICATION')[1]);
  for (const {id} of styleRegistryV2) {
    expect(buildPromptV2(design, id, 'preview').split('[3. CHARACTER SPECIFICATION')[1])
      .toBe(preview.split('[3. CHARACTER SPECIFICATION')[1]);
  }
  for (const expected of ['female, Tauren', 'neckWidth=+22', 'eyes at -15', 'ears at +13', 'nose at +10',
    'mouth at -6', 'bovine curled horns, moon', 'robes / druid', 'moon staff on the left', 'shelf elf', ...Object.values(design.colors!)]) {
    expect(mouth).toContain(expected);
  }
  expect(mouth).toContain('lock canvas, scale, orientation, seam and landmark coordinates');
  expect(mouth).toContain('positive values moving the feature upward');
});

test('original artwork options are converted when modular parts are absent', () => {
  const design = {base: 'fox', features: {eyes: 'wide', mouth: 'small', accessory: 'headset'}};
  const prompt = buildPromptV2(design, 'MANGA_INK', 'preview');
  expect(prompt).toContain('androgynous, fox');
  expect(prompt).toContain('round eyes');
  expect(prompt).toContain('pout mouth');
  expect(prompt).toContain('Special Features: headset, none');
  expect(prompt).toContain('muzzle: canine');
  expect(prompt).toContain('Skin / Coat Base: #E77E50');
  expect(prompt).toContain('Hair / Mane / Fur: #8E422F');
});

test('face layers keep their original alignment and independently tracked features', () => {
  const layer = (layer: LayerId) => buildPromptV2(null, 'MANGA_INK', layer);
  expect(layer('head')).toContain('a common neck pivot');
  expect(layer('eyes_closed')).toContain('Do not resize, recenter or include either eyebrow');
  expect(layer('brows')).toContain('raise each eyebrow independently');
  expect(layer('frown')).toContain('Lower both corners');
  expect(layer('pet')).toContain('Skip this asset when the design has no companion');
  expect(layer('hand_right')).toContain('palm scale and wrist position');
});
