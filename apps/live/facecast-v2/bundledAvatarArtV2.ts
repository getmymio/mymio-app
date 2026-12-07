import type { AppearanceArtV2 } from './appearancePresetsV2.js';
import type {StyleId} from './styleRegistryV2.js';

type Brush = CanvasRenderingContext2D;
type Stop = readonly [number, string];
type Wash =
  | {kind: 'linear'; direction: readonly [number, number, number, number]; stops: readonly Stop[]}
  | {kind: 'radial'; centre: readonly [number, number]; radius: number; stops: readonly Stop[]}
  | {kind: 'dots' | 'dither'; ink: string};

type ArtStyle = {
  grade: string;
  washes: readonly Wash[];
  edge?: {ink: string; width: number; lower?: number};
  pixel?: number;
};

// The fills, lighting and ink treatments ship with V2. The painter supplies
// the user's local rig at its original pose and stage coordinates.
export const bundledAvatarArtV2 = {
  ANIME_LIVE2D: {
    grade: 'saturate(1.12) contrast(1.08)',
    edge: {ink: '#2b2038bc', width: 1.2},
    washes: [
      {kind: 'linear', direction: [.18, .05, .77, .87], stops: [
        [0, '#fff0ce6b'], [.25, '#fff2cc21'], [.37, '#ffedc700'],
        [.41, '#fff1d633'], [.473, '#fff1d62e'], [.474, '#ffffff00'],
        [.68, '#9e699500'], [1, '#49356359'],
      ]},
    ],
  },
  MANGA_INK: {
    grade: 'grayscale(1) contrast(1.44)',
    edge: {ink: '#171519', width: 2.1},
    washes: [
      {kind: 'linear', direction: [0, 0, 1, 1], stops: [
        [0, '#fff1d332'], [.49, '#fff1d30d'], [.51, '#241b2300'], [1, '#241b234c'],
      ]},
      {kind: 'dots', ink: '#261e2449'},
    ],
  },
  MANHWA_WEBTOON: {
    grade: 'saturate(1.08) contrast(1.015) brightness(1.04)',
    edge: {ink: '#b4bdfa5e', width: 2.6},
    washes: [
      {kind: 'radial', centre: [.34, .24], radius: .81, stops: [
        [0, '#e9faff5c'], [.43, '#daf9ff16'], [1, '#626aaa50'],
      ]},
      {kind: 'linear', direction: [0, 0, 1, .25], stops: [
        [0, '#a9dcff6c'], [.38, '#a9dcff00'], [.61, '#f2acdf00'], [1, '#f2acdf64'],
      ]},
    ],
  },
  CARTOON_EMOTE: {
    grade: 'saturate(1.4) contrast(1.15)',
    edge: {ink: '#382332', width: 4.2, lower: 1.7},
    washes: [
      {kind: 'linear', direction: [0, .16, 1, .72], stops: [
        [0, '#ffcd5832'], [.464, '#ffcd5820'], [.465, '#54314e00'],
        [.63, '#54314e00'], [.631, '#54314e36'], [1, '#54314e36'],
      ]},
    ],
  },
  SEMI_REALISTIC: {
    grade: 'saturate(.73) contrast(1.09) brightness(.99)',
    washes: [
      {kind: 'radial', centre: [.35, .16], radius: .90, stops: [
        [0, '#ffe1ac82'], [.24, '#ffe1ac35'], [.53, '#ffd6a200'], [1, '#2318239c'],
      ]},
      {kind: 'linear', direction: [.03, .68, .93, .37], stops: [
        [0, '#72959d2a'], [.36, '#72959d00'], [.70, '#b37c5000'], [1, '#b37c5036'],
      ]},
    ],
  },
  MASCOT_BADGE: {
    grade: 'saturate(1.27) contrast(1.28)',
    edge: {ink: '#fff4d8', width: 6.8, lower: .8},
    washes: [
      {kind: 'linear', direction: [.16, .22, .78, .71], stops: [
        [0, '#ffe29b48'], [.43, '#ffe29b23'], [.431, '#181c3506'],
        [.61, '#181c3506'], [.611, '#181c354e'], [1, '#181c354e'],
      ]},
    ],
  },
  STYLIZED_3D: {
    grade: 'saturate(1.01) contrast(1.045)',
    edge: {ink: '#9bcbf94d', width: 2.8},
    washes: [
      {kind: 'radial', centre: [.39, .19], radius: .76, stops: [
        [0, '#fff7d776'], [.36, '#fff1d53c'], [.69, '#5962831a'], [1, '#3337578a'],
      ]},
      {kind: 'linear', direction: [.12, .32, .86, .80], stops: [
        [0, '#8bceff56'], [.38, '#8bceff00'], [.75, '#5f7f9900'], [1, '#6a789e44'],
      ]},
      {kind: 'radial', centre: [.80, .69], radius: .31, stops: [[0, '#eaa6b146'], [1, '#eaa6b100']]},
    ],
  },
  CHIBI_PIXEL: {
    grade: 'saturate(1.51) contrast(1.24)',
    edge: {ink: '#23213a', width: 3.6},
    pixel: 4,
    washes: [
      {kind: 'linear', direction: [0, 0, .81, 1], stops: [
        [0, '#ffe4914e'], [.487, '#ffe49119'], [.488, '#68356623'], [1, '#68356662'],
      ]},
      {kind: 'dither', ink: '#242b3a35'},
    ],
  },
  KAWAII_JAPANESE: {
    grade: 'saturate(1.04) brightness(1.045)',
    edge: {ink: '#674463b3', width: 1.7},
    washes: [
      {kind: 'radial', centre: [.40, .24], radius: .76, stops: [
        [0, '#fff4d738'], [.44, '#fff4d719'], [1, '#a688d32d'],
      ]},
    ],
  },
  KAWAII_KOREAN: {
    grade: 'saturate(.94) contrast(.98) brightness(1.06)',
    edge: {ink: '#68516db0', width: 2.1},
    washes: [
      {kind: 'linear', direction: [.18, .06, .86, .93], stops: [
        [0, '#fff3ce45'], [.55, '#f8c4a91a'], [1, '#aa8ac943'],
      ]},
    ],
  },
} as const satisfies Record<StyleId, ArtStyle>;

type Buffers = {art?: Brush; grade?: Brush; outline?: Brush};
const stage: Buffers = {};
const thumbnail: Buffers = {};
const textures = new Map<string,HTMLCanvasElement>();

function scratch(buffers: Buffers, name: keyof Buffers, width: number, height: number): Brush {
  const art = buffers[name] ??= document.createElement('canvas').getContext('2d')!;
  if (art.canvas.width !== width || art.canvas.height !== height) {
    art.canvas.width = width;
    art.canvas.height = height;
  }
  art.clearRect(0,0,width,height);
  art.beginPath();
  return art;
}

function texture(ink: string, spacing: number, pixel: boolean) {
  const key = ink + ':' + spacing + ':' + pixel;
  const cached = textures.get(key);
  if (cached) return cached;
  const tile = document.createElement('canvas');
  tile.width = tile.height = spacing * 2;
  const brush = tile.getContext('2d')!;
  brush.fillStyle = ink;
  if (pixel) {
    brush.fillRect(0,0,1,1);
    brush.fillRect(spacing,spacing,1,1);
  } else {
    const radius = spacing*.225;
    brush.beginPath();
    brush.arc(spacing*.5,spacing*.5,radius,0,Math.PI*2);
    brush.moveTo(spacing*1.5+radius,spacing*1.5);
    brush.arc(spacing*1.5,spacing*1.5,radius,0,Math.PI*2);
    brush.fill();
  }
  textures.set(key,tile);
  return tile;
}

function shade(brush: Brush, washes: readonly Wash[], textureStrength: number) {
  const {width,height} = brush.canvas;
  brush.save();
  brush.globalCompositeOperation = 'source-atop';
  for (const wash of washes) {
    const textureWash = wash.kind === 'dots' || wash.kind === 'dither';
    brush.globalAlpha = textureWash ? Math.min(1, textureStrength) : 1;
    if (wash.kind === 'linear' || wash.kind === 'radial') {
      let ramp: CanvasGradient;
      if (wash.kind === 'linear') {
        const [x0,y0,x1,y1] = wash.direction;
        ramp = brush.createLinearGradient(x0*width,y0*height,x1*width,y1*height);
      } else {
        const [x,y] = wash.centre;
        ramp = brush.createRadialGradient(x*width,y*height,0,x*width,y*height,wash.radius*Math.max(width,height));
      }
      for (const [stop,ink] of wash.stops) ramp.addColorStop(stop,ink);
      brush.fillStyle = ramp;
    } else {
      const pixel = wash.kind === 'dither';
      const spacing = pixel ? 2 : Math.max(2,Math.min(7,Math.round(height/110)));
      brush.fillStyle = brush.createPattern(texture(wash.ink,spacing,pixel),'repeat') ?? wash.ink;
    }
    brush.fillRect(0,0,width,height);
    if (textureWash && textureStrength > 1) {
      brush.globalAlpha = textureStrength - 1;
      brush.fillRect(0,0,width,height);
    }
  }
  brush.restore();
}

function inkEdge(buffers: Buffers, image: HTMLCanvasElement, target: Brush, edge: NonNullable<ArtStyle['edge']>, pixel: boolean) {
  // Rasterize the edge at a bounded resolution. Only the alpha silhouette
  // goes behind the subject, so there is no whole-character shift or blur.
  const width = Math.max(1,Math.round(image.width*(pixel ? 1 : .625)));
  const height = Math.max(1,Math.round(image.height*(pixel ? 1 : .625)));
  const outline = scratch(buffers,'outline',width,height);
  const scale = Math.min(width/1280,height/720);
  const radius = Math.max(pixel ? 1 : .55,edge.width*scale);
  const lower = (edge.lower ?? 0)*scale;
  outline.save();
  outline.imageSmoothingEnabled = !pixel;
  for (let side=0;side<8;side++) {
    const angle = side*Math.PI/4;
    outline.drawImage(image,Math.cos(angle)*radius,Math.sin(angle)*radius+lower,width,height);
  }
  outline.globalCompositeOperation = 'source-in';
  outline.fillStyle = edge.ink;
  outline.fillRect(0,0,width,height);
  outline.restore();
  target.drawImage(outline.canvas,0,0,target.canvas.width,target.canvas.height);
}

export function renderBundledAvatarV2(style: StyleId, brush: Brush, paint: (target: Brush) => void, appearance?: AppearanceArtV2): void {
  const profile: ArtStyle = bundledAvatarArtV2[style];
  const {width,height} = brush.canvas;
  if (!width || !height) return;
  const finish = appearance?.finish;
  const pixels = style === 'CHIBI_PIXEL' ? (finish === 'chunky-pixels' ? 7 : finish === 'fine-pixels' ? 2 : profile.pixel) : profile.pixel;
  const scale = pixels
    ? Math.min(1,1280/width,720/height)/pixels
    : Math.min(1,960/width,540/height);
  // Separate preview and OBS buffers prevent galleries from reallocating the
  // full stage surface. Neither buffer keeps any canvases from old sessions.
  const buffers = width>512 || height>512 ? stage : thumbnail;
  const art = scratch(buffers,'art',Math.max(1,Math.round(width*scale)),Math.max(1,Math.round(height*scale)));
  art.save();
  try {
    paint(art);
  } finally {
    art.restore();
  }
  const textureStrength = (appearance?.intensity ?? 50)/50;
  if (finish !== 'flat-fill') shade(art,profile.washes,textureStrength);
  const grade = scratch(buffers,'grade',art.canvas.width,art.canvas.height);
  if ('filter' in grade) grade.filter = finish === 'flat-fill' ? 'saturate(1.2)' : profile.grade;
  grade.drawImage(art.canvas,0,0);

  brush.save();
  try {
    brush.imageSmoothingEnabled = !pixels;
    const edge = finish === 'diary-sticker' ? {ink:'#fff5ee',width:6.8} : profile.edge;
    const outlineScale = (.4 + .012*(appearance?.outline ?? 50))*(finish === 'bold-outline' ? 1.4 : 1);
    if (edge) inkEdge(buffers,art.canvas,brush,{...edge,width:edge.width*outlineScale},Boolean(pixels));
    brush.drawImage(grade.canvas,0,0,width,height);
  } finally {
    brush.restore();
  }
}
