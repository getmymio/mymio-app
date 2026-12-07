import type { StyleId } from './styleRegistryV2.js';

export type AppearanceBody = 'female' | 'male' | 'androgynous' | 'broad' | 'petite' | 'spectral';

export type AppearanceArtV2 = {
  finish?: string;
  detail?: string;
  lighting?: string;
  pattern?: string;
  outline?: number;
  intensity?: number;
};

export type AppearanceDesignV2 = {
  style: StyleId;
  name: string;
  parts: { body: AppearanceBody } & Record<string, string | number>;
  colors: Record<string, string>;
  art?: AppearanceArtV2;
};

export type AppearancePreset = Omit<AppearanceDesignV2, 'style'>;

export const appearancePresetsV2: Record<StyleId, Record<'female' | 'male', AppearancePreset>> = {
  ANIME_LIVE2D: {
    female: {
      name: 'Aki',
      parts: { body: 'female', face: 'human', head: 'heart', hair: 'long', eye: 'almond', brow: 'arched',
        nose: 'button', lip: 'bow', cheek: 'blush', clothes: 'jacket', feature: 'fox-clips' },
      colors: { primary: '#efd0b5', secondary: '#43335f', accent: '#e994a8', hair: '#633469', eyes: '#a564a8', detail: '#be6f89' },
    },
    male: {
      name: 'Rei',
      parts: { body: 'male', face: 'human', head: 'angular', hair: 'messy', eye: 'sharp', brow: 'thick',
        nose: 'straight', lip: 'natural', cheekShape: 'sculpted', clothes: 'track-jacket', feature: 'patch' },
      colors: { primary: '#a76648', secondary: '#204764', accent: '#ffad68', hair: '#382733', eyes: '#49848e', detail: '#9a4d50' },
    },
  },
  KAWAII_JAPANESE: {
    female: {
      name: 'Mikan',
      parts: { body: 'female', face: 'human', head: 'round', hair: 'braids', eye: 'round', brow: 'soft',
        nose: 'button', lip: 'smile', cheek: 'freckles', cheekShape: 'soft', ear: 'rabbit', neckLength: -18,
        clothes: 'fur-trimmed-coat', pet: 'cat' },
      colors: { primary: '#895238', secondary: '#e5aa83', accent: '#f9d87e', hair: '#362429', eyes: '#83624d', detail: '#af6160' },
    },
    male: {
      name: 'Suzu',
      parts: { body: 'male', face: 'human', head: 'round', hair: 'curls', eye: 'round', brow: 'wispy',
        nose: 'snub', lip: 'smile', cheek: 'blush', cheekShape: 'soft', ear: 'otter', neckLength: -18,
        clothes: 'patchwork-coat' },
      colors: { primary: '#d99872', secondary: '#6a9982', accent: '#f9cd69', hair: '#633e31', eyes: '#664f2c', detail: '#c56d6b' },
    },
  },
  KAWAII_KOREAN: {
    female: {
      name: 'Somi',
      parts: { body: 'female', face: 'human', head: 'round', hair: 'bob', eye: 'star', brow: 'soft',
        nose: 'button', lip: 'bow', cheek: 'dimple', cheekShape: 'soft', ear: 'bear', neckLength: -18,
        clothes: 'hoodie' },
      colors: { primary: '#dcaa88', secondary: '#a08bca', accent: '#f2d997', hair: '#5b4875', eyes: '#584876', detail: '#c78498' },
    },
    male: {
      name: 'Taeyang',
      parts: { body: 'male', face: 'human', head: 'round', hair: 'swept', eye: 'sleepy', brow: 'soft',
        nose: 'button', lip: 'smile', cheek: 'blush', cheekShape: 'soft', ear: 'floppy', neckLength: -16,
        clothes: 'collar', pet: 'dog' },
      colors: { primary: '#f2d2af', secondary: '#e6b4a2', accent: '#c8dbc7', hair: '#8b634b', eyes: '#796451', detail: '#c28279' },
    },
  },
  MANGA_INK: {
    female: {
      name: 'Nami',
      parts: { body: 'female', face: 'human', head: 'angular', hair: 'braids', eye: 'sharp', brow: 'straight',
        nose: 'broad', lip: 'full', cheekShape: 'high', clothes: 'coat', neckWidth: -8 },
      colors: { primary: '#986b56', secondary: '#35313d', accent: '#ded0bd', hair: '#222027', eyes: '#534549', detail: '#8d6264' },
    },
    male: {
      name: 'Jin',
      parts: { body: 'male', face: 'human', head: 'long', hair: 'swept', eye: 'sharp', brow: 'sharp',
        nose: 'aquiline', lip: 'natural', cheekShape: 'angular', clothes: 'collar', neckLength: -10 },
      colors: { primary: '#e9c9b0', secondary: '#d3c4ba', accent: '#625768', hair: '#302937', eyes: '#696171', detail: '#ad7e7d' },
    },
  },
  MANHWA_WEBTOON: {
    female: {
      name: 'Jisu',
      parts: { body: 'female', face: 'human', head: 'long', hair: 'short', eye: 'almond', brow: 'straight',
        nose: 'straight', lip: 'pout', cheekShape: 'high', neckLength: 15, clothes: 'coat', feature: 'round-glasses' },
      colors: { primary: '#d6a081', secondary: '#3d6077', accent: '#d5a3c3', hair: '#2c263a', eyes: '#527f88', detail: '#b16a82' },
    },
    male: {
      name: 'Minjun',
      parts: { body: 'male', face: 'human', head: 'long', hair: 'long', eye: 'almond', brow: 'wispy',
        nose: 'snub', lip: 'bow', cheekShape: 'sculpted', neckLength: 15, clothes: 'collar' },
      colors: { primary: '#b27d58', secondary: '#2e405f', accent: '#a6c9d6', hair: '#30252d', eyes: '#624b3f', detail: '#a06568' },
    },
  },
  CARTOON_EMOTE: {
    female: {
      name: 'Pip',
      parts: { body: 'female', face: 'human', head: 'round', hair: 'curls', eye: 'round', brow: 'thick',
        nose: 'snub', lip: 'smile', cheek: 'dimple', cheekShape: 'soft', neckLength: -18,
        clothes: 'hoodie', feature: 'round-glasses' },
      colors: { primary: '#b9764d', secondary: '#285c68', accent: '#fabe55', hair: '#452431', eyes: '#4f8e80', detail: '#c3616f' },
    },
    male: {
      name: 'Bo',
      parts: { body: 'male', face: 'human', head: 'square', hair: 'bob', eye: 'round', brow: 'arched',
        nose: 'broad', lip: 'full', cheek: 'freckles', cheekShape: 'soft', neckLength: -18, clothes: 'track-jacket' },
      colors: { primary: '#714534', secondary: '#ce6057', accent: '#eeb75f', hair: '#423044', eyes: '#b48153', detail: '#aa6870' },
    },
  },
  SEMI_REALISTIC: {
    female: {
      name: 'Nadia',
      parts: { body: 'female', face: 'human', head: 'oval', hair: 'shaved-sides', eye: 'almond', brow: 'soft',
        nose: 'aquiline', lip: 'full', cheekShape: 'sculpted', neckWidth: -12, clothes: 'jacket' },
      colors: { primary: '#65402f', secondary: '#3a5652', accent: '#c9a167', hair: '#25212a', eyes: '#6c805d', detail: '#985d61' },
    },
    male: {
      name: 'Adrian',
      parts: { body: 'male', face: 'human', head: 'oval', hair: 'short', beard: 'stubble', eye: 'sleepy', brow: 'straight',
        nose: 'straight', lip: 'natural', cheekShape: 'high', neckWidth: 6, clothes: 'suit', feature: 'square-glasses' },
      colors: { primary: '#bb8d73', secondary: '#3d404d', accent: '#bc9069', hair: '#594237', eyes: '#667359', detail: '#9e6967' },
    },
  },
  MASCOT_BADGE: {
    female: {
      name: 'Volt',
      parts: { body: 'female', face: 'human', head: 'angular', hair: 'mohawk', eye: 'sharp', brow: 'sharp',
        nose: 'broad', lip: 'pout', cheekShape: 'angular', clothes: 'armor', feature: 'scar' },
      colors: { primary: '#b6704d', secondary: '#29264c', accent: '#f2ae46', hair: '#593956', eyes: '#b48447', detail: '#a15464' },
    },
    male: {
      name: 'Vex',
      parts: { body: 'male', face: 'human', head: 'angular', hair: 'shaved-sides', eye: 'sharp', brow: 'thick',
        nose: 'straight', lip: 'full', cheekShape: 'angular', clothes: 'armor', feature: 'patch', feature2: 'headset' },
      colors: { primary: '#8a5a45', secondary: '#203b4e', accent: '#67d3b1', hair: '#222831', eyes: '#5b927d', detail: '#97626b' },
    },
  },
  STYLIZED_3D: {
    female: {
      name: 'Etta',
      parts: { body: 'female', face: 'human', head: 'oval', hair: 'curls', eye: 'round', brow: 'straight',
        nose: 'broad', lip: 'smile', cheekShape: 'soft', clothes: 'hoodie' },
      colors: { primary: '#a0684a', secondary: '#356866', accent: '#e5aa75', hair: '#35252a', eyes: '#a17847', detail: '#ab6266' },
    },
    male: {
      name: 'Mateo',
      parts: { body: 'male', face: 'human', head: 'round', hair: 'braids', eye: 'round', brow: 'arched',
        nose: 'button', lip: 'full', cheek: 'dimple', cheekShape: 'soft', clothes: 'jacket' },
      colors: { primary: '#e0ad85', secondary: '#55719b', accent: '#e5a17a', hair: '#563a36', eyes: '#957348', detail: '#ad6a6c' },
    },
  },
  CHIBI_PIXEL: {
    female: {
      name: 'Rue',
      parts: { body: 'female', face: 'human', head: 'square', hair: 'bob', eye: 'pixel', brow: 'straight',
        nose: 'button', lip: 'pixel', cheek: 'blush', neckLength: -20, clothes: 'track-jacket', feature: 'beanie' },
      colors: { primary: '#e8a382', secondary: '#524577', accent: '#f4be72', hair: '#4f3248', eyes: '#5c987e', detail: '#cf6a77' },
    },
    male: {
      name: 'Tao',
      parts: { body: 'male', face: 'human', head: 'square', hair: 'short', eye: 'pixel', brow: 'straight',
        nose: 'snub', lip: 'pixel', cheek: 'freckles', neckLength: -20, clothes: 'patchwork-coat', feature: 'cap' },
      colors: { primary: '#98603f', secondary: '#397474', accent: '#f3bf66', hair: '#3b2b3c', eyes: '#b98e55', detail: '#9c525d' },
    },
  },
};
