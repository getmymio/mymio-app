import {styleRegistryV2, type StyleId} from './styleRegistryV2.js';

const partDefaults = {
  body: 'androgynous', head: 'oval', face: 'human', neckWidth: 0, neckLength: 0,
  eye: 'almond', eyeY: 0, brow: 'soft', browY: 0,
  nose: 'straight', noseY: 0, lip: 'natural', mouthY: 0, cheekShape: 'balanced', cheek: 'plain',
  hair: 'swept', beard: 'none', ear: 'human', earY: 0, feature: 'none', feature2: 'none',
  muzzle: 'none', coat: 'smooth', markings: 'none', tail: 'none', wings: 'none', paws: 'none',
  clothes: 'hoodie', classArmor: 'none', weapon: 'none', weaponSide: 'right', pet: 'none', petSide: 'right',
};

const colorDefaults = {
  primary: '#e2be9c',
  secondary: '#424c5e',
  accent: '#81c5b7',
  hair: '#392e37',
  eyes: '#7eacc3',
  detail: '#a85f70',
};

type Parts = typeof partDefaults;
type Colors = typeof colorDefaults;

export type AvatarDesignV1 = {
  name?: string;
  base?: string;
  speciesStyle?: string;
  parts?: Partial<Parts>;
  colors?: Partial<Colors>;
  features?: Partial<Record<'eyes' | 'mouth' | 'accessory', string>>;
};

const presetHints: Record<string, Partial<Parts>> = {
  default: {hair: 'short'},
  presenter: {ear: 'small', clothes: 'jacket'},
  mara: {body: 'female', head: 'heart', hair: 'long', cheek: 'freckles', feature: 'glasses', clothes: 'jacket'},
  sol: {body: 'male', head: 'square', hair: 'curls', beard: 'stubble', clothes: 'suit'},
  fox: {head: 'feline', face: 'fae', ear: 'fox', hair: 'mane', nose: 'muzzle', lip: 'muzzle', cheek: 'stripes',
    beard: 'whiskers', clothes: 'tunic', coat: 'short-fur', muzzle: 'canine', tail: 'plume', paws: 'feline'},
  robot: {head: 'square', face: 'robotic', eye: 'pixel', lip: 'pixel', nose: 'none', ear: 'mechanical', hair: 'bald',
    feature: 'visor', clothes: 'armor'},
  ghost: {body: 'spectral', face: 'spirit', head: 'long', ear: 'none', lip: 'pout', hair: 'tendrils',
    feature: 'moon', clothes: 'robes'},
  vela: {body: 'female', face: 'elven', head: 'angular', ear: 'long', brow: 'arched', hair: 'long', feature: 'crystal', clothes: 'robes'},
  ripple: {body: 'petite', head: 'round', face: 'reptilian', ear: 'fin', eye: 'round', nose: 'button', cheek: 'scales',
    hair: 'bald', clothes: 'tunic'},
};

const legacyPalettes: Record<string, Partial<Colors>> = {
  presenter: {primary: '#c88970', secondary: '#377078', accent: '#ffe498'},
  mara: {primary: '#d19473', secondary: '#754e68', accent: '#ffc58b', hair: '#542f41', eyes: '#8d9964', detail: '#ab5d65'},
  sol: {primary: '#ad7763', secondary: '#526478', accent: '#ffc36a', hair: '#302b35', eyes: '#829383', detail: '#995d55'},
  fox: {primary: '#e77e50', secondary: '#ffe3bb', accent: '#4ab9a5', hair: '#8e422f', detail: '#ffe0ae'},
  robot: {primary: '#90abd6', secondary: '#23354e', accent: '#b8f1c7', eyes: '#9df3c4', detail: '#4f80ac'},
  ghost: {primary: '#b2a4e9', secondary: '#ebe2ff', accent: '#adf0dc', hair: '#8580be', eyes: '#b4f4ec'},
  vela: {primary: '#b79ed8', secondary: '#504270', accent: '#fce19d', hair: '#423e63', eyes: '#9ba582', detail: '#866caa'},
  ripple: {primary: '#7fbbad', secondary: '#cee3b7', accent: '#ffa174', eyes: '#f6cb93', detail: '#547a75'},
};

const layerRecipes = {
  preview: 'One complete, assembled chest-up avatar in neutral pose, with both eyes open and the mouth resting closed. Show the character at straight-on 0° yaw, pitch and roll. Do not include hands or the companion. This image is the alignment anchor for the rig.',
  base: 'Only the chest-up torso, shoulders, outfit or armour, visible tail, wings or fins and equipped gear. End at the shared neck seam with a clean capped collar or neck stump. Keep the torso at its original anchor coordinates and remove the head, hands, pet and all unrelated pixels.',
  head: 'Only the isolated head in a straight-on neutral pose, including ears, hair or mane, facial hair, cheek markings, nose and special accessories. Keep the full head and neck seam in their original anchor coordinates. Preserve clean skin or coat where the swappable eyes and mouth overlay the head. Remove the torso, shoulders, hands and pet.',
  eyes_open: 'Only the two open eye regions including original pupils, lashes and eyelids. Preserve each side at its original coordinates. Return transparent pixels outside the two regions so the renderer can blink each side independently. Keep the eyebrows isolated for their own plate.',
  eyes_closed: 'Only the two closed eye regions including the closed lids and eyelashes. Use the exact same regions as the open eyes. Do not resize, recenter or include either eyebrow.',
  brows: 'Only the left and right eyebrows with transparent space between them. Keep each brow attached to its original coordinates in the neutral reference. Leave eyes, eyelids, hair and skin transparent so the renderer can raise each eyebrow independently.',
  mouth_closed: 'Only the closed, relaxed mouth expression and the adjoining muzzle or beak where the mouth moves. Use the original nose and central mouth anchor. Leave the rest transparent.',
  mouth_open: 'Only the open speaking mouth and the immediately adjoining muzzle or beak. Keep the corners and center aligned to the resting mouth. Leave the rest transparent.',
  smile: 'Only the smiling mouth state and the immediately adjoining muzzle or beak. Keep the center aligned to the resting mouth. Leave the rest transparent.',
  frown: 'Only the frowning mouth state and the immediately adjoining muzzle or beak. Lower both corners using the original lip width, materials and color while holding the center and skin boundary in their registered coordinates. Leave the rest transparent.',
  rounded_mouth: 'Only the rounded O-shaped mouth state and the immediately adjoining muzzle or beak. Keep the center aligned to the resting mouth. Leave the rest transparent.',
  tongue_out: 'Only the playful tongue-out mouth state and the immediately adjoining muzzle or beak. Keep the center aligned to the resting mouth. Leave the rest transparent.',
  hand_left: 'One isolated anatomical left hand, paw or claw. Use the character’s skin or coat and matching cuff. Center the palm with visible separated digits in a relaxed open pose ready for a pinch. Remove all other body parts.',
  hand_right: 'One isolated anatomical right hand, paw or claw. Match the silhouette, materials, palm scale and wrist position of the left hand plate. Center the palm with visible separated digits in a relaxed open pose ready for a pinch. Remove all other body parts.',
  pet: 'Only the companion species specified in the character section, facing forwards and centered in a full-body neutral pose. Keep the character’s style and lighting, with clean edges for translation and gesture interaction. Remove the main avatar. Skip this asset when the design has no companion.',
} as const;

export type LayerId = keyof typeof layerRecipes;

export const avatarArtFilesV2 = {
  preview: 'preview.webp', base: 'base.png', head: 'head.png', eyes_open: 'eyesOpen.png', eyes_closed: 'eyesClosed.png',
  brows: 'brows.png', mouth_closed: 'mouthClosed.png', mouth_open: 'mouthOpen.png', smile: 'mouthSmile.png',
  frown: 'mouthFrown.png', rounded_mouth: 'mouthRound.png', tongue_out: 'mouthTongue.png',
  hand_left: 'handLeft.png', hand_right: 'handRight.png', pet: 'pet.png',
} as const satisfies Record<LayerId, string>;

function safeStyle(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[a-z0-9]+(?:[ -][a-z0-9]+)*$/i.test(value) && value.length <= 60
    ? value.replaceAll('-', ' ')
    : fallback;
}

function safePosition(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(-100, Math.min(100, Math.round(value))) : fallback;
}

function normalizeParts(design: AvatarDesignV1): Parts {
  const preset = design.base && Object.hasOwn(presetHints, design.base) ? presetHints[design.base] : undefined;
  const source = {...preset, ...design.parts};
  const features = design.features;
  if (!design.parts && features) {
    const legacyEyes: Record<string, string> = {wide: 'round', soft: 'sleepy', pixel: 'pixel'};
    const legacyMouths: Record<string, string> = {smile: 'smile', small: 'pout', pixel: 'pixel'};
    source.eye = legacyEyes[features.eyes ?? ''] ?? source.eye;
    source.lip = legacyMouths[features.mouth ?? ''] ?? source.lip;
    if (features.accessory === 'star') source.feature = 'crystal';
    if (features.accessory === 'headset' || features.accessory === 'none') source.feature = features.accessory;
  }
  const normalize = <Key extends keyof Parts>(key: Key): Parts[Key] => {
    const fallback = partDefaults[key];
    return (typeof fallback === 'number' ? safePosition(source[key], fallback) : safeStyle(source[key], fallback)) as Parts[Key];
  };
  return Object.fromEntries((Object.keys(partDefaults) as (keyof Parts)[]).map(key => [key, normalize(key)])) as Parts;
}

function normalizeColors(design: AvatarDesignV1): Colors {
  const palette = design.base && Object.hasOwn(legacyPalettes, design.base) ? legacyPalettes[design.base] : undefined;
  const validColor = (key: keyof Colors) => {
    const value = design.colors?.[key];
    return (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : palette?.[key] ?? colorDefaults[key]).toUpperCase();
  };
  return Object.fromEntries((Object.keys(colorDefaults) as (keyof Colors)[]).map(key => [key, validColor(key)])) as Colors;
}

function offset(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

/**
 * Build one release-time artwork brief. Pass the resolved parts and palette
 * for a modular preset and use the same snapshot throughout the rig.
 */
export function buildPromptV2(
  design: AvatarDesignV1 | string | null | undefined,
  style: StyleId,
  layer: LayerId,
): string {
  const variant = styleRegistryV2.find(entry => entry.id === style);
  if (!variant || !Object.hasOwn(layerRecipes, layer)) throw new RangeError('Choose a supported Facecast style and layer.');
  const source = typeof design === 'string' ? {base: design} : design ?? {};
  const parts = normalizeParts(source);
  const colors = normalizeColors(source);
  const species = safeStyle(source.speciesStyle, source.base === 'fox' ? 'fox' : parts.face);
  const independent = layer === 'hand_left' || layer === 'hand_right' || layer === 'pet';
  const reference = layer === 'preview'
    ? 'Keep the forehead, mouth center and upper chest visible for the controls and accessories. Keep the 1024px neutral master as the rig reference and derive the gallery thumbnail from it.'
    : independent
      ? 'Use the neutral character master as a color, material and lighting reference for this independent sprite.'
      : layer === 'base' || layer === 'head'
        ? 'Use the neutral character master as the required anchor for the torso and head, with an overlapping jaw-to-collar join and a common neck pivot.'
        : 'Use the registered head and neutral character master as the required anchors. The eye, eyebrow and mouth layers share the exact same origin and scale.';
  const lock = layer !== 'preview' && !independent
    ? '\n- Always lock canvas, scale, orientation, seam and landmark coordinates to the reference. Do not crop, resize, translate, regenerate unrelated details or recenter an isolated part. Preserve the exact artwork and make unrelated pixels transparent.'
    : '';

  return `SYSTEM DIRECTIVE: MYMIO FACECAST V2 — MODULAR PNGTUBER & VTUBER ASSET GENERATOR

Prepare one production-ready image for the selected layer before packaging Mymio Facecast. Bundle the completed styles and rigs with the app. Use the result in local playback, with every style ready when users open Avatar Studio.

[1. CANVAS, TRANSPARENCY & RIG ISOLATION]
- Canvas: 1024x1024px (1:1 square), centered with an 18% safety margin on all sides so head rotation, tilt, bounce and hand gestures never clip.
- Background: pure transparent alpha channel (alpha = 0 outside the requested artwork). No backdrop, checkerboard, drop shadows, particles, text or detached glow halos.
- Target Layer: ${layer}
- Packaged file: ${avatarArtFilesV2[layer]}.
- ${layerRecipes[layer]}
- Shared neck settings: neckWidth=${offset(parts.neckWidth)}, neckLength=${offset(parts.neckLength)}. Positive neck values widen or lengthen the neck. Feature positions are relative offsets from the neutral preset on a -100 to +100 scale, with positive values moving the feature upward.
- ${reference}${lock}

[2. ART STYLE SPECIFICATION: ${variant.id}]
${variant.description}
- Readability Rule: maintain crisp silhouette separation, clean internal line hierarchy and high-contrast facial features at both 1280x720 stream resolution and 32x32px thumbnails.

[3. CHARACTER SPECIFICATION (FROM V1 CREATOR STATE)]
- Body & Species: ${parts.body}, ${species}, head shape: ${parts.head}, face type: ${parts.face}.
- Eyes & Brows: ${parts.eye} eyes at ${offset(parts.eyeY)}, ${parts.brow} eyebrows at ${offset(parts.browY)}.
- Nose, Mouth & Cheeks: ${parts.nose} nose at ${offset(parts.noseY)}, ${parts.lip} mouth at ${offset(parts.mouthY)}, ${parts.cheekShape} cheek shape, markings: ${parts.cheek}.
- Hair & Ears: ${parts.hair} hair, facial hair: ${parts.beard}, ${parts.ear} ears at ${offset(parts.earY)}.
- Special Features: ${parts.feature}, ${parts.feature2}.
- Animal Anatomy: muzzle: ${parts.muzzle}, coat: ${parts.coat} (${parts.markings}), tail: ${parts.tail}, wings/fins: ${parts.wings}, paws: ${parts.paws}.
- Apparel & Gear: ${parts.clothes} / ${parts.classArmor}, equipped gear: ${parts.weapon} on the ${parts.weaponSide} side.
- Companion: ${parts.pet}, default position: ${parts.petSide}.

[4. 6-CHANNEL APP COLOUR BINDING]
- Skin / Coat Base: ${colors.primary}
- Primary Outfit / Armor: ${colors.secondary}
- Accents, Trim & Rim Light: ${colors.accent} (paint a crisp continuous rim-light edge along the relevant outer contour, contained within the artwork).
- Hair / Mane / Fur: ${colors.hair}
- Eye Irises: ${colors.eyes}
- Facial Details / Markings / Blush: ${colors.detail}

[5. INTERACTION & TRACKING CONSTRAINTS]
- Keep the forehead, mouth center and upper chest unobstructed so viewer throwables, splashes, hats, glasses and wardrobe overlays composite accurately at the existing hit coordinates.
- Keep the line weight, lighting direction, hair geometry and hex colours identical across all rig layers. Draw only the selected pose or asset on this canvas.`;
}
