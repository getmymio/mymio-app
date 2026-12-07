import { styleRegistryV2, type StyleId } from './styleRegistryV2.js';

export interface EffectStyleProfile {
  label: string;
  description: string;
  ink: string;
  accent: string;
  palette: readonly [string, string, string, string];
  trail: 'speed-lines' | 'ink-lines' | 'glow' | 'smear' | 'motion-blur' | 'sticker' | 'depth' | 'pixels' | 'dots';
  particle: 'sparkle' | 'ink' | 'gloss' | 'cloud' | 'soft' | 'badge' | 'orb' | 'pixel' | 'heart' | 'puff';
  impact: 'lens-flare' | 'ink-strobe' | 'gloss-fade' | 'comic-puff' | 'volumetric' | 'sticker' | 'depth' | 'pixel-flash' | 'blossom' | 'puff';
  outline: number;
  glow: number;
  steps: number;
  fps: number;
  flight: 'cubic' | 'stepped' | 'elastic' | 'gravity' | 'perspective' | 'linear';
  wearable: 'spring' | 'snap' | 'ease' | 'elastic';
  easing: readonly [number, number, number, number];
  perspective: readonly [number, number];
  recoil: number;
  shadow: number;
  saturation: number;
  contrast: number;
}

const profiles = {
  ANIME_LIVE2D: {
    ink: '#292237', accent: '#fbd394', palette: ['#fff6e0', '#ffcc92', '#e99bc1', '#8f9bea'],
    trail: 'speed-lines', particle: 'sparkle', impact: 'lens-flare', outline: 2, glow: 8,
    steps: 0, fps: 0, flight: 'cubic', wearable: 'spring', easing: [.22, .61, .36, 1],
    perspective: [.86, 1.06], recoil: 1.02, shadow: 2, saturation: 1.13, contrast: 1.06,
  },
  MANGA_INK: {
    ink: '#161514', accent: '#fff7e8', palette: ['#fffaf0', '#ceccc3', '#77736d', '#211e1c'],
    trail: 'ink-lines', particle: 'ink', impact: 'ink-strobe', outline: 2, glow: 0,
    steps: 12, fps: 0, flight: 'stepped', wearable: 'snap', easing: [0, 0, 1, 1],
    perspective: [.94, 1.04], recoil: 1.22, shadow: 0, saturation: .08, contrast: 1.44,
  },
  MANHWA_WEBTOON: {
    ink: '#1f263c', accent: '#b9edec', palette: ['#fbf6ff', '#b1edff', '#c0abf0', '#edbfe0'],
    trail: 'glow', particle: 'gloss', impact: 'gloss-fade', outline: 1, glow: 17,
    steps: 0, fps: 0, flight: 'cubic', wearable: 'ease', easing: [.4, .02, .39, 1],
    perspective: [.62, 1.1], recoil: .84, shadow: 4, saturation: .99, contrast: 1.04,
  },
  CARTOON_EMOTE: {
    ink: '#3a2730', accent: '#ffcb54', palette: ['#fff2a9', '#ff8669', '#ef79bc', '#59c8af'],
    trail: 'smear', particle: 'cloud', impact: 'comic-puff', outline: 4, glow: 0,
    steps: 0, fps: 0, flight: 'elastic', wearable: 'elastic', easing: [.34, 1.56, .64, 1],
    perspective: [.78, 1.09], recoil: 1.3, shadow: 7, saturation: 1.28, contrast: 1.12,
  },
  SEMI_REALISTIC: {
    ink: '#29251f', accent: '#e3bd8b', palette: ['#f9e8cd', '#c88e63', '#8ca8b8', '#78615c'],
    trail: 'motion-blur', particle: 'soft', impact: 'volumetric', outline: 0, glow: 8,
    steps: 0, fps: 0, flight: 'gravity', wearable: 'spring', easing: [.42, 0, .69, 1],
    perspective: [.70, 1.07], recoil: 1.2, shadow: 10, saturation: .77, contrast: 1.04,
  },
  MASCOT_BADGE: {
    ink: '#24304a', accent: '#fbefab', palette: ['#fff8da', '#f9ce61', '#ef8271', '#57b6ad'],
    trail: 'sticker', particle: 'badge', impact: 'sticker', outline: 5, glow: 0,
    steps: 0, fps: 0, flight: 'cubic', wearable: 'elastic', easing: [.24, .67, .36, 1],
    perspective: [.9, 1.12], recoil: 1.08, shadow: 4, saturation: 1.2, contrast: 1.14,
  },
  STYLIZED_3D: {
    ink: '#20273b', accent: '#a9d2e7', palette: ['#ebf5fb', '#accae3', '#ffc99e', '#a396da'],
    trail: 'depth', particle: 'orb', impact: 'depth', outline: 0, glow: 6,
    steps: 0, fps: 0, flight: 'perspective', wearable: 'spring', easing: [.37, .12, .64, 1],
    perspective: [.2, 1.35], recoil: 1.09, shadow: 13, saturation: 1.06, contrast: 1.04,
  },
  CHIBI_PIXEL: {
    ink: '#252037', accent: '#c5f1a2', palette: ['#f7f0b3', '#ff98a7', '#a3d69a', '#70a2e2'],
    trail: 'pixels', particle: 'pixel', impact: 'pixel-flash', outline: 1, glow: 0,
    steps: 0, fps: 15, flight: 'linear', wearable: 'snap', easing: [0, 0, 1, 1],
    perspective: [.86, 1], recoil: 1, shadow: 0, saturation: 1.22, contrast: 1.11,
  },
  KAWAII_JAPANESE: {
    ink: '#573551', accent: '#ef96b3', palette: ['#fff4d7', '#ffadc5', '#a4dbc7', '#b4aaf0'],
    trail: 'speed-lines', particle: 'heart', impact: 'blossom', outline: 2, glow: 0,
    steps: 0, fps: 0, flight: 'elastic', wearable: 'spring', easing: [.26, .46, .38, 1.03],
    perspective: [.87, 1.04], recoil: .90, shadow: 2, saturation: 1.05, contrast: 1.02,
  },
  KAWAII_KOREAN: {
    ink: '#68516d', accent: '#e7a986', palette: ['#fff9e9', '#ffd4bb', '#d6c6eb', '#f1cf7e'],
    trail: 'dots', particle: 'puff', impact: 'puff', outline: 2, glow: 0,
    steps: 0, fps: 0, flight: 'elastic', wearable: 'ease', easing: [.27, .69, .43, 1],
    perspective: [.83, 1.05], recoil: .84, shadow: 2, saturation: .92, contrast: 1.02,
  },
} as const satisfies Record<StyleId, Omit<EffectStyleProfile, 'label' | 'description'>>;

export const effectStyleRegistryV2 = Object.fromEntries(styleRegistryV2.map(style => [style.id, {
  label: style.name,
  description: style.description,
  ...profiles[style.id],
}])) as Record<StyleId, EffectStyleProfile>;

export function isEffectStyleId(value: unknown): value is StyleId {
  return typeof value === 'string' && Object.hasOwn(effectStyleRegistryV2, value);
}

const unit = (value: number) => Math.min(1, Math.max(0, value));

function cubic(value: number, first: number, second: number) {
  const inverse = 1 - value;
  return 3 * inverse * inverse * value * first + 3 * inverse * value * value * second + value ** 3;
}

function ease(value: number, [x1, y1, x2, y2]: EffectStyleProfile['easing']) {
  let left = 0, right = 1;
  for (let i = 0; i < 9; i++) {
    const middle = (left + right) / 2;
    if (cubic(middle, x1, x2) < value) left = middle;
    else right = middle;
  }
  return cubic((left + right) / 2, y1, y2);
}

/** Artwork sampling only. Queue and collision handlers use the original clock. */
export function effectMotionV2(profile: EffectStyleProfile, progress: number, elapsedSeconds: number) {
  const raw = unit(progress);
  const sampled = raw < 1 && profile.fps && elapsedSeconds > 0
    ? raw * (Math.floor(elapsedSeconds * profile.fps) / (elapsedSeconds * profile.fps))
    : raw;
  const t = raw === 1 ? 1 : profile.steps ? Math.floor(sampled * profile.steps) / profile.steps : sampled;
  const eased = t === 0 || t === 1 ? t : ease(t, profile.easing);
  const perspective = profile.flight === 'perspective' ? t ** 1.8 : t;
  const scale = profile.perspective[0] + (profile.perspective[1] - profile.perspective[0]) * perspective;
  const squash = profile.flight === 'elastic' ? (eased - t) * .46 : 0;
  const wave = Math.sin(t * Math.PI);
  return {
    progress: profile.flight === 'gravity' ? t : unit(eased),
    scale,
    stretchX: 1 + squash,
    stretchY: 1 - squash * .62,
    rotation: profile.flight === 'perspective' ? t * 1.28 : 0,
    glow: profile.glow * wave,
    blur: profile.trail === 'glow' ? 2.8 * (1 - t) : profile.trail === 'motion-blur' ? 1.6 * wave : 0,
  };
}

export function effectWearableV2(profile: EffectStyleProfile, progress: number): number {
  const t = unit(progress);
  if (t === 0 || t === 1) return t;
  if (profile.wearable === 'snap') {
    const steps = profile.steps || 8;
    return Math.floor(t * steps) / steps;
  }
  if (profile.wearable === 'spring') return 1 - Math.cos(3 * Math.PI * t) * Math.exp(-5.2 * t);
  return ease(t, profile.wearable === 'elastic' ? [.34, 1.56, .64, 1] : profile.easing);
}
