import {mkdir, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import sharp from 'sharp';
import {editorialStyles} from '../facecast-v2/art-source/avatar-editorial-styles.mjs';
import {extraStyles} from '../facecast-v2/art-source/avatar-rendering-formats.mjs';

// The twelve images share a 256-unit drawing plane. Artwork is rasterized here
// for release, with the neck pivot fixed at (128, 169) in every style.
const output = fileURLToPath(new URL('../public/facecast-v2/art/avatars/', import.meta.url));
const noFill = 'none';
const openHands = 'M92 197C82 182 78 159 75 138C74 127 80 119 88 124L99 143L94 94C93 81 105 75 113 85L124 126L121 70C121 54 136 51 142 65L148 122L153 82C156 68 172 68 175 86L173 131L185 107C193 95 204 103 201 117L192 157C191 188 179 208 164 221H111Z';

const styles = {
  ANIME_LIVE2D: {
    ink: '#29283e', skin: '#efb093', skinLight: '#ffead7', skinShade: '#d48379', hair: '#254d62', hairLight: '#4b93ac', hairShade: '#172637',
    cloth: '#535b83', clothLight: '#899bc3', clothShade: '#292e4f', accent: '#fcbe69', iris: '#bf7841', line: 2.9, eye: [107.5, 41, 15, 16],
    face: 'M71 89C72 58 95 43 127 43C162 43 186 60 185 91L178 124C173 143 152 163 128 170C104 163 83 146 77 126Z',
    hairCut: 'M64 109C63 74 69 50 87 36C103 22 132 17 158 32L176 43L171 33L190 48L198 72L194 105L181 124L179 94L166 70L157 88L154 67L129 88L136 59L94 92L100 72L75 111Z',
    lock: 'M79 86C94 58 112 44 140 33C122 48 106 65 96 75L113 54C101 58 90 69 79 86ZM159 42Q179 53 188 72Q180 68 175 60Z',
    clothes: 'M24 231Q30 199 49 192L103 177L114 185L129 178L143 185L153 177L207 192Q225 197 232 231Z',
  },
  MANGA_INK: {
    ink: '#191923', skin: '#f2ece8', skinLight: '#fffdf3', skinShade: '#b9afb6', hair: '#34303e', hairLight: '#918a9d', hairShade: '#191723',
    cloth: '#ded4d4', clothLight: '#fff5e9', clothShade: '#9a8d98', accent: '#9d526a', iris: '#4f495e', line: 3.65, eye: [110, 40, 15, 8.5],
    face: 'M73 88Q72 56 101 48Q138 34 168 52Q188 67 183 103L174 128L157 153L128 170L106 158L83 134Z',
    hairCut: 'M63 110L62 75L69 55L84 38L109 25L137 21L161 29L184 37L193 48L197 71L195 100L177 117L179 84L164 67L160 86L143 63L136 82L126 61L111 78L86 90L75 116Z',
    lock: 'M76 78L96 53L128 34L144 36L105 53L97 65ZM161 37L178 47L187 63L170 50Z',
    clothes: 'M25 231L36 201L74 188L102 176L116 183L129 178L142 184L154 175L183 188L217 199L232 231Z',
    texture: 'hatch',
  },
  MANHWA_WEBTOON: {
    ink: '#302639', skin: '#e3b297', skinLight: '#ffead1', skinShade: '#be7c75', hair: '#2e485b', hairLight: '#607f95', hairShade: '#202033',
    cloth: '#3e5461', clothLight: '#697f87', clothShade: '#292735', accent: '#f3bd86', iris: '#ab6740', line: 2.15, eye: [109, 38, 15, 8],
    face: 'M76 86C77 60 92 45 124 43C155 42 180 52 182 81C183 108 175 139 158 151L134 168Q127 170 121 169L104 161L85 140Q74 115 76 86Z',
    hairCut: 'M66 110C59 81 65 53 86 33C103 20 117 23 132 28C155 20 179 29 190 47C200 62 193 98 181 121L177 107L178 86Q157 65 150 49C146 61 139 69 127 78Q103 87 93 81Q83 92 74 114Z',
    lock: 'M77 77C94 43 115 34 138 36C127 44 107 61 96 70L105 56ZM148 34C167 34 178 45 183 58C169 47 161 44 148 34Z',
    clothes: 'M23 231Q29 201 49 192L103 175L121 181L129 177L139 181L154 174L207 191Q223 198 233 231Z',
    texture: 'silk',
  },
  CARTOON_EMOTE: {
    ink: '#442c3c', skin: '#f1aa7d', skinLight: '#ffdcad', skinShade: '#e88d73', hair: '#29675c', hairLight: '#83be84', hairShade: '#244957',
    cloth: '#f0a050', clothLight: '#ffd071', clothShade: '#c16a52', accent: '#f96359', iris: '#94544b', line: 5, eye: [107, 41, 11.5, 18],
    face: 'M66 100C64 72 82 46 118 45C154 41 189 57 190 96L183 132Q180 151 157 164Q143 172 128 171Q100 173 78 150Q67 137 66 100Z',
    hairCut: 'M61 108Q51 80 65 59Q58 42 82 36Q97 18 120 29Q139 18 165 33Q190 31 199 59Q205 79 188 116L179 96L175 73Q158 82 142 62Q133 85 103 77Q92 96 81 78L71 108Z',
    lock: 'M72 72Q69 48 99 40Q117 30 128 38Q108 42 104 54Q89 52 72 72ZM151 38Q174 40 188 57Q181 58 174 54Z',
    clothes: 'M29 231Q34 207 49 197Q83 181 101 175Q128 191 154 175Q182 179 209 197Q223 208 227 231Z',
    flat: true,
  },
  SEMI_REALISTIC: {
    ink: '#4a323b', skin: '#ae735e', skinLight: '#f5c9a6', skinShade: '#764952', hair: '#304955', hairLight: '#667675', hairShade: '#221e27',
    cloth: '#62636d', clothLight: '#9b9892', clothShade: '#35343b', accent: '#b6ab79', iris: '#886c46', line: 1.7, eye: [108, 34.5, 13, 6.2],
    face: 'M80 85Q81 57 101 45Q130 37 153 46Q177 56 178 84Q179 103 174 125Q165 147 149 158Q135 171 128 169Q117 170 101 157Q85 145 78 122Q75 102 80 85Z',
    hairCut: 'M71 114L67 89Q66 72 76 51C91 26 116 22 148 27Q175 29 188 53Q194 78 183 98L179 105L178 86L174 66Q155 58 148 49Q129 63 109 65Q91 73 86 93L78 110Z',
    lock: 'M77 70Q86 40 122 35Q138 32 146 36Q100 40 77 70ZM152 33Q174 39 183 59Q170 49 158 44Z',
    clothes: 'M24 231Q28 209 44 200L93 180L107 174L128 181L149 174L162 179L213 198Q226 205 232 231Z',
    texture: 'silk',
  },
  MASCOT_BADGE: {
    ink: '#202437', skin: '#e5a478', skinLight: '#ffe0ad', skinShade: '#c27869', hair: '#30545b', hairLight: '#59ad91', hairShade: '#182c3c',
    cloth: '#3c5a60', clothLight: '#69a58a', clothShade: '#253745', accent: '#f2c268', iris: '#985f37', line: 5.65, eye: [107, 37, 14.5, 9],
    face: 'M70 89L83 60L107 47H152L177 62L185 88L179 124L170 143L147 160L128 170L107 159L88 145L77 126Z',
    hairCut: 'M65 114L59 77L68 55L89 30L128 21L164 29L194 50L197 77L185 114L175 100L178 75L157 54L151 72L138 56L109 75L83 76L78 104Z',
    lock: 'M74 77L91 47L130 34L150 41L119 48L99 61ZM165 42L184 55L186 69L170 54Z',
    clothes: 'M27 231L40 202L76 188L101 174L128 181L153 174L180 186L215 202L230 231Z',
    flat: true,
  },
  STYLIZED_3D: {
    ink: '#483241', skin: '#e2a278', skinLight: '#ffe2b9', skinShade: '#bf705f', hair: '#3b6b75', hairLight: '#84afac', hairShade: '#2a3b4b',
    cloth: '#605b85', clothLight: '#a597be', clothShade: '#373455', accent: '#f4bd78', iris: '#b77a42', line: 1.55, eye: [109, 39, 13, 12],
    face: 'M69 95Q69 48 126 42Q182 38 187 91L185 121Q181 149 152 163Q138 172 125 171Q105 172 85 155Q72 143 70 123Z',
    hairCut: 'M65 115Q52 102 62 63Q74 24 115 24Q138 18 157 32Q180 27 194 53Q205 77 188 112L179 105L180 78Q173 65 161 61Q154 76 140 75Q133 74 136 65Q111 86 89 73Q82 87 81 105Z',
    lock: 'M75 67C94 31 123 32 149 35C127 41 111 59 96 62L103 48Q87 53 75 67ZM158 40C172 36 188 47 191 61Q173 49 158 40Z',
    clothes: 'M27 231Q34 207 53 194L101 177L128 181L155 176L204 194Q223 204 230 231Z',
    rounded: true,
  },
  CHIBI_PIXEL: {
    ink: '#302941', skin: '#eeab7d', skinLight: '#ffdba1', skinShade: '#d78268', hair: '#326476', hairLight: '#6db4b1', hairShade: '#263a5b',
    cloth: '#6f6591', clothLight: '#a799bb', clothShade: '#483d67', accent: '#ffd269', iris: '#ad6558', line: 4, eye: [108, 40, 16, 14],
    face: 'M64 80H72V60H88V48H104V44H152V48H168V60H184V80H192V124H184V144H172V152H156V164H136V170H120V166H100V156H84V144H72V128H64Z',
    hairCut: 'M60 112V72H64V56H76V40H92V32H116V24H148V28H172V40H192V56H200V88H196V108H184V96H176V72H164V60H148V68H132V80H104V88H84V112H72V124H64V112Z',
    lock: 'M76 56H92V44H112V36H144V44H128V52H108V60H96V68H80ZM160 36H176V44H184V56H172V48H160Z',
    clothes: 'M32 231V208H44V196H64V188H88V180H112V184H144V180H164V188H192V196H212V208H224V231Z',
    flat: true, pixel: true,
  },
};

const shape = (d, fill, stroke=noFill, width=1, extra='') =>
  `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" ${extra}/>`;
const oval = (cx, cy, rx, ry, fill, stroke=noFill, width=1) =>
  `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`;
const rect = (x, y, width, height, fill) =>
  `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${fill}"/>`;
const group = (body, extra) => `<g ${extra}>${body}</g>`;

function materials(style) {
  const gradient = (id, colors, radial) => {
    const tag = radial ? 'radialGradient' : 'linearGradient';
    const coords = radial ? 'cx="34%" cy="27%" r="78%"' : 'x1="12%" x2="83%" y1="1%" y2="97%"';
    const stops = colors.map((color, offset) => `<stop offset="${offset / (colors.length - 1)}" stop-color="${color}"/>`).join('');
    return `<${tag} id="${id}" ${coords}>${stops}</${tag}>`;
  };
  const use = (id, mid) => style.flat ? mid : `url(#${id})`;
  return {
    skin: use('skin', style.skin), hair: use('hair', style.hair), cloth: use('cloth', style.cloth),
    iris: use('iris', style.iris),
    definitions: [
      gradient('skin', [style.skinLight, style.skin, style.skinShade], true),
      gradient('hair', [style.hairLight, style.hair, style.hairShade], style.rounded),
      gradient('cloth', [style.clothLight, style.cloth, style.clothShade], style.rounded),
      gradient('iris', [style.ink, style.iris, style.accent], false),
      gradient('cheek', [style.skinShade, style.skin], true),
      `<clipPath id="faceOutline">${shape(style.face, 'white')}</clipPath>`,
      `<clipPath id="coatOutline">${shape(style.clothes, 'white')}</clipPath>`,
      `<pattern id="inkHatch" width="3.2" height="3.2" patternUnits="userSpaceOnUse" patternTransform="rotate(36)"><path d="M0 0V3.2" stroke="${style.ink}" stroke-width=".46"/></pattern>`,
      `<pattern id="clothStitch" width="2.6" height="2.6" patternUnits="userSpaceOnUse"><path d="M0 2L2 0" stroke="${style.clothLight}" stroke-width=".3"/></pattern>`,
    ].join(''),
  };
}

function mouth(style, state) {
  const {ink, line, skinShade} = style;
  if (style.pixel) {
    const pixel = (d, fill=ink) => shape(d, fill);
    if (state === 'mouthClosed') return pixel('M109 139H117V143H136V139H145V145H136V149H118V145H109Z');
    if (state === 'mouthSmile') return pixel('M105 136H113V139H143V135H151V143H144V148H136V151H118V148H111V144H105Z')
      + rect(114, 139, 28, 5, '#fff2db');
    if (state === 'mouthRound') return pixel('M119 135H136V139H141V152H135V157H121V153H116V140H119Z')
      + rect(121, 146, 15, 5, '#b95c6a');
    return pixel('M105 134H114V138H140V134H151V144H144V151H136V155H118V152H111V145H105Z')
      + rect(114, 138, 27, 5, '#fff2db')
      + (state === 'mouthTongue' ? pixel('M119 147H137V156H134V163H121V159H118Z', '#e38788')
        : rect(119, 146, 15, 4, '#b95c6a'));
  }
  const broad = style.flat ? 4 : 0;
  const start = 108 - broad;
  const end = 148 + broad;
  const lip = shape('M119 148Q128 151 137 147', noFill, skinShade, line * .6);
  if (state === 'mouthClosed') {
    return lip + shape(`M${start+5} 136Q126 142 ${end-5} 135`, noFill, ink, Math.max(1.6,line * .56));
  }
  if (state === 'mouthRound') {
    return oval(128, 140, 9.3 + broad * .4, 10.3, ink)
      + shape('M122 145Q128 140 135 145Q133 151 128 150Z', '#c9777a');
  }
  const y = state === 'mouthSmile' ? 145 : 156;
  const opening = shape(`M${start} 133Q121 137 128 137Q139 136 ${end} 132Q141 ${y} 128 ${y}Q115 ${y-1} ${start} 133Z`, ink);
  const teeth = shape(`M${start+4} 134Q129 138 ${end-4} 133Q140 140 128 141Q118 141 ${start+4} 134Z`, '#fff3df');
  const tongue = state === 'mouthTongue'
    ? shape('M120 145Q128 141 136 145L138 155Q138 162 129 163Q119 162 119 155Z', '#e98991', ink, 1)
      + shape('M128 147V155', noFill, '#b95e78', .9)
    : state === 'mouthSmile' ? '' : shape('M117 151Q129 143 139 151Q132 155 128 155Q122 155 117 151Z', '#c9777a');
  return opening + teeth + tongue;
}

function hand(style, paint, mirror) {
  const {ink, line, accent, skinShade, skinLight, pixel} = style;
  const outline = pixel ? 'M88 186V164H80V128H88V120H96V132H104V88H112V80H120V104H128V60H144V105H152V80H168V112H176V103H192V113H200V138H192V174H184V194H176V220H108V208H100V192H92Z' : openHands;
  const folds = shape('M104 160Q121 147 137 155Q147 163 146 178M133 161Q145 148 172 145M108 140Q119 137 124 128M157 141Q164 134 173 131', noFill, skinShade, line * .9)
    + shape('M110 184Q127 194 145 185', noFill, skinLight, line * .85)
    + shape('M108 205Q141 216 171 201L168 224L111 225Z', paint.cloth, ink, line)
    + shape('M108 208Q142 220 170 205', noFill, accent, line * .8);
  return group(shape(outline, paint.skin, ink, line * 1.2) + folds, mirror ? 'transform="translate(256 0) scale(-1 1)"' : '');
}

function pet(style, paint) {
  const {ink, line, accent, skinShade, hairLight, pixel} = style;
  const outline = pixel ? 'M54 158H46V144H38V120H46V104H55V121H65V134H79V120H91V105H100V124H108V142H116V164H126V149H140V140H161V146H175V160H188V149H202V128H217V164H208V176H183V185H169V198H69V188H56Z'
    : 'M51 158Q39 147 40 130Q39 111 53 113L68 135L80 135L96 113Q101 114 105 122L106 148Q116 153 124 162Q144 137 167 150Q177 153 184 165Q207 166 206 141Q209 128 218 135Q223 158 209 172Q199 182 176 182L164 197H71L58 187Z';
  return shape(outline, paint.hair, ink, line * 1.45)
    + shape('M55 142L50 122L67 139ZM91 138L99 122L99 144Z', style.skin, ink, .9)
    + shape('M60 173Q72 164 94 168Q103 173 102 181L91 188L72 185Z', style.skinLight)
    + oval(65, 151, 5.5, 7, accent, ink, line * .46)
    + oval(89, 151, 5.5, 7, accent, ink, line * .46)
    + oval(64, 150, 2.2, 4.3, ink) + oval(88, 150, 2.2, 4.3, ink)
    + shape('M73 166Q78 160 84 166L79 172Z', ink)
    + shape('M68 176Q75 180 79 173Q84 179 91 176', noFill, skinShade, 1.45)
    + shape('M57 168L49 165M58 173L48 175M98 168L108 165M97 173L109 175', noFill, ink, 1.15)
    + shape('M110 187Q125 178 135 184L138 196H107ZM144 185Q158 177 172 182L169 196H142Z', style.skinLight, ink, line * .7)
    + shape('M124 167Q147 148 164 160Q173 164 175 169', noFill, hairLight, line * .9)
    + shape('M60 185Q78 195 100 185L100 190Q79 202 61 192Z', accent, ink, .9);
}

function layers(style, authoredPortrait) {
  const paint = materials(style);
  const tools = {shape, oval, rect, group, noFill};
  const mandatoryParts = ['base', 'head', 'eyesOpen', 'eyesClosed'];
  const images = authoredPortrait ? Object.fromEntries(mandatoryParts.map(name =>
    [name, style.draw[name](style, paint, tools)])) : {};
  const optionalTreatments = {
    mouthOpen: () => mouth(style, 'mouthOpen'),
    mouthClosed: () => mouth(style, 'mouthClosed'),
    mouthSmile: () => mouth(style, 'mouthSmile'),
    mouthRound: () => mouth(style, 'mouthRound'),
    mouthTongue: () => mouth(style, 'mouthTongue'),
    handLeft: () => hand(style, paint, false),
    handRight: () => hand(style, paint, true),
    pet: () => pet(style, paint),
  };
  for (const [name, fallback] of Object.entries(optionalTreatments)) {
    if (!authoredPortrait && name.startsWith('mouth')) continue;
    images[name] = style.draw?.[name]?.(style, paint, tools) ?? fallback();
  }
  return {definitions: paint.definitions, images};
}

async function raster(definitions, body, size, pixel) {
  const sampleSize = pixel ? 64 : size;
  const renderEdges = pixel ? ' shape-rendering="crispEdges"' : '';
  const document = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${sampleSize}" height="${sampleSize}" viewBox="0 0 256 256"${renderEdges}><defs>${definitions}</defs>${body}</svg>`);
  const image = sharp(document);
  if (!pixel || sampleSize === size) return image;
  const lowRes = await image.png().toBuffer();
  return sharp(lowRes).resize(size, size, {kernel: 'nearest'});
}

const retiredStylePortraits = new Set(['ANIME_LIVE2D', 'MASCOT_BADGE']);
const rasterPortraits = new Set(['MANGA_INK', 'MANHWA_WEBTOON', 'SEMI_REALISTIC']);
for (const [styleId, base] of Object.entries(styles)) {
  if (retiredStylePortraits.has(styleId)) continue;
  // These complete rigs have separate portrait and accessory generators.
  if (styleId === 'STYLIZED_3D' || styleId === 'CHIBI_PIXEL' || styleId === 'CARTOON_EMOTE') continue;
  // Raster portraits have their own preparation scripts. This pass still draws their accessories.
  const authoredPortrait = !rasterPortraits.has(styleId);
  const style = {...base, ...editorialStyles[styleId], ...extraStyles[styleId]};
  const directory = join(output, styleId);
  await mkdir(directory, {recursive: true});
  const {definitions, images} = layers(style, authoredPortrait);
  for (const [name, body] of Object.entries(images)) {
    const image = await raster(definitions, body, 1024, style.pixel);
    await writeFile(join(directory, name + '.png'), await image.png({compressionLevel: 9}).toBuffer());
  }
  if (!authoredPortrait) continue;
  const portrait = images.base + images.head + images.eyesOpen + images.mouthClosed;
  const preview = await raster(definitions, portrait, 256, style.pixel);
  await writeFile(join(directory, 'preview.webp'), await preview.webp({quality: 92, alphaQuality: 100}).toBuffer());
}
