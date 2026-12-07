type StyleMetadata = {
  id: Uppercase<string>;
  name: string;
  badge: string;
  bestFor: string;
  thumbnailCrop: `${number}% ${number}%`;
  description: string;
};

export const styleRegistryV2 = [
  {
    id: 'ANIME_LIVE2D',
    name: 'Japanese Anime',
    badge: 'Anime',
    bestFor: 'Expressive full-size avatars',
    thumbnailCrop: '50% 34%',
    description: 'High-detail Japanese VTuber illustration with razor-sharp clean ink lineart, large expressive eyes with multilayered glossy iris reflections, smooth cel shading blended with soft airbrush gradients, finely separated hair locks with specular highlights, and dynamic outfit folds.',
  },
  {
    id: 'KAWAII_JAPANESE',
    name: 'Japanese Kawaii',
    badge: 'Japanese Kawaii',
    bestFor: 'Soft, expressive reactions',
    thumbnailCrop: '50% 32%',
    description: 'Japanese kawaii stationery illustration with rounded chibi silhouettes, bright open eyes, rosy cheeks, and soft candy-coloured cel shading. Clean linework and small floral or animal details keep expressions clear at stream size.',
  },
  {
    id: 'KAWAII_KOREAN',
    name: 'Korean Kawaii',
    badge: 'Korean Kawaii',
    bestFor: 'Playful reactions and cosy streams',
    thumbnailCrop: '50% 32%',
    description: 'Korean diary-sticker illustration with pudgy mascot proportions, airy peach and lavender tones, warm butter-yellow accents, and soft plum linework. Rounded memo shapes, cloud silhouettes, and simple faces read clearly at stream size.',
  },
  {
    id: 'MANGA_INK',
    name: 'Crisp Manga',
    badge: 'Ink',
    bestFor: 'Strong linework on busy streams',
    thumbnailCrop: '50% 36%',
    description: 'Black-and-white Japanese manga illustration with tapered G-pen lines, printed screentone and cheek hatching, sharp eye highlights, and large graphic wedges of ink and paper.',
  },
  {
    id: 'MANHWA_WEBTOON',
    name: 'Korean Webtoon',
    badge: 'Manhwa',
    bestFor: 'Polished portrait-driven streams',
    thumbnailCrop: '50% 30%',
    description: 'Polished Korean vertical-comic rendering with luminous softly shaded skin, sleek semi-anime proportions, glossy hair strands, and cinematic rim lighting confined to the character.',
  },
  {
    id: 'CARTOON_EMOTE',
    name: 'Warm Cartoon',
    badge: 'Emote',
    bestFor: 'Expressions readable at 28 × 28 px',
    thumbnailCrop: '50% 34%',
    description: 'Warm, emote-friendly cartoon art with bold dark outer contours, vibrant flat colour fills, sharp high-contrast shadow cuts, and exaggerated expressions that stay recognisable at 28 by 28 pixels.',
  },
  {
    id: 'SEMI_REALISTIC',
    name: 'Streamer Portrait',
    badge: 'Semi-realistic',
    bestFor: 'Detailed faces and fabric',
    thumbnailCrop: '50% 31%',
    description: 'A stylized semi-realistic editorial painting with natural facial proportions, refined brushwork, sculpted facial planes, soft subsurface skin shading, tactile fabric, fur and metal, and dramatic warm studio rim lighting.',
  },
  {
    id: 'MASCOT_BADGE',
    name: 'Esports Mascot',
    badge: 'Badge',
    bestFor: 'Badges and merch',
    thumbnailCrop: '50% 45%',
    description: 'Iconic esports character emblem with a thick silhouette outline, crisp cel-shaded colour blocks, high-impact graphic contrast, and logo-grade clarity. The character wears the chosen outfit and equipment without letters or badge frames.',
  },
  {
    id: 'STYLIZED_3D',
    name: 'Animated 3D',
    badge: '3D look',
    bestFor: 'Soft lighting and sculpted forms',
    thumbnailCrop: '50% 33%',
    description: 'A high-end animated-feature 3D character render with soft subsurface scattering, distinct matte, metallic and fabric materials, studio three-point lighting, and smooth bevelled geometry, composed as a 2D sprite for the rig.',
  },
  {
    id: 'CHIBI_PIXEL',
    name: 'Chibi Pixel',
    badge: 'Retro',
    bestFor: 'Playful avatars and small overlays',
    thumbnailCrop: '50% 42%',
    description: 'Expressive chibi proportions with an enlarged head relative to the shoulders, crisp hand-placed pixel details, a restrained retro palette, and stepped silhouette edges.',
  },
] as const satisfies readonly StyleMetadata[];

export type StyleId = typeof styleRegistryV2[number]['id'];
