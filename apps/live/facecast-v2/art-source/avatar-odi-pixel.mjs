import {pixelSprite} from './pixel-sprite.mjs';

const colour = Object.freeze({
  ink: '#191426', seam: '#302343', plum: '#493061', shade: '#624281', violet: '#8057a6',
  lilac: '#aa7ed0', light: '#d0a5df', ice: '#efdbed',
  skinDeep: '#693846', skinShade: '#945045', skin: '#ba7150', skinLight: '#d89462', glow: '#f0b67a',
  amber: '#d79056', rose: '#dc797c', red: '#9b4b62',
  blue: '#38668a', teal: '#439f9b', aqua: '#75d6c0', cream: '#fff0d1', gold: '#f3bb68',
});

function explorerSuit() {
  const art = pixelSprite();
  const {rect, poly, line} = art;

  // The soft inner collar overlaps the bottom of the helmet during tracking.
  rect(51, 81, 26, 17, colour.ink);
  rect(54, 81, 20, 14, colour.skinShade);
  rect(56, 82, 15, 7, colour.skin);
  poly([[44, 86], [83, 86], [83, 89], [90, 89], [90, 94], [94, 94], [94, 105],
    [96, 105], [96, 117], [32, 117], [32, 105], [34, 105], [34, 96], [39, 96], [39, 91], [44, 91]], colour.ink);
  poly([[45, 89], [83, 89], [83, 92], [88, 92], [88, 96], [91, 96], [94, 108], [94, 114],
    [34, 114], [34, 107], [38, 96], [41, 96], [41, 92], [45, 92]], colour.shade);
  poly([[45, 91], [54, 91], [60, 96], [73, 96], [79, 92], [86, 93], [88, 100], [84, 102],
    [84, 113], [44, 113], [43, 103], [39, 102], [41, 95]], colour.violet);
  rect(35, 107, 8, 7, colour.plum);
  rect(86, 106, 7, 8, colour.plum);
  rect(42, 94, 4, 8, colour.lilac);
  rect(45, 92, 6, 3, colour.light);
  rect(83, 95, 7, 3, colour.lilac);
  line([[45, 106], [51, 106], [56, 112], [73, 112], [79, 106], [84, 106]], colour.seam, 2);

  // The neck ring, piping, and small flight computer stay fixed with the body.
  poly([[47, 86], [51, 84], [57, 89], [71, 89], [76, 84], [81, 86], [81, 92],
    [75, 97], [54, 97], [47, 92]], colour.seam);
  line([[49, 88], [55, 93], [73, 93], [79, 88]], colour.light, 2);
  rect(54, 99, 21, 12, colour.seam);
  rect(56, 100, 17, 8, colour.lilac);
  rect(57, 101, 9, 5, colour.blue);
  rect(58, 102, 6, 2, colour.aqua);
  rect(69, 102, 2, 2, colour.cream);
  rect(69, 105, 2, 1, colour.gold);
  rect(39, 112, 5, 2, colour.light);
  rect(86, 111, 4, 2, colour.lilac);
  return art;
}

function explorerHelmet() {
  const art = pixelSprite();
  const {rect, poly, line, tiles} = art;
  poly([[41, 8], [86, 8], [86, 11], [96, 11], [96, 15], [103, 15], [103, 21], [108, 21],
    [108, 31], [113, 31], [113, 66], [110, 66], [110, 74], [104, 74], [104, 80], [96, 80],
    [96, 85], [85, 85], [85, 89], [47, 89], [47, 86], [35, 86], [35, 81], [25, 81], [25, 74],
    [19, 74], [19, 67], [15, 67], [15, 35], [20, 35], [20, 24], [24, 24], [24, 18], [31, 18],
    [31, 13], [41, 13]], colour.ink);
  poly([[42, 11], [84, 11], [84, 14], [94, 14], [94, 18], [101, 18], [101, 23], [105, 23],
    [105, 35], [110, 35], [110, 64], [106, 64], [106, 71], [101, 71], [101, 77], [93, 77],
    [93, 82], [82, 82], [82, 86], [50, 86], [50, 83], [37, 83], [37, 78], [28, 78], [28, 72],
    [22, 72], [22, 64], [18, 64], [18, 38], [23, 38], [23, 26], [27, 26], [27, 20], [34, 20],
    [34, 16], [42, 16]], colour.shade);
  poly([[43, 13], [81, 13], [81, 16], [92, 16], [92, 20], [99, 20], [99, 27], [104, 27],
    [104, 40], [93, 37], [87, 29], [74, 26], [51, 26], [40, 30], [34, 37], [25, 41], [25, 28],
    [30, 28], [30, 22], [38, 22], [38, 17], [43, 17]], colour.violet);
  line([[27, 32], [27, 26], [36, 19], [44, 19], [44, 16], [75, 16]], colour.lilac, 3);
  rect(47, 15, 21, 2, colour.light);
  rect(52, 15, 10, 1, colour.ice);
  rect(27, 38, 5, 15, colour.lilac);
  rect(27, 40, 2, 6, colour.light);
  poly([[89, 25], [102, 29], [102, 38], [107, 38], [107, 66], [100, 74], [94, 74],
    [89, 81], [79, 85], [76, 79], [86, 65], [92, 57], [95, 44]], colour.plum);

  // The face opening carries the material shading and nose, leaving the eyes and lips clear.
  poly([[40, 32], [47, 29], [79, 29], [88, 32], [88, 36], [95, 36], [95, 42], [99, 42], [99, 62],
    [96, 62], [96, 71], [91, 71], [91, 77], [84, 77], [84, 81], [77, 81], [77, 86], [51, 86],
    [51, 82], [44, 82], [44, 77], [37, 77], [37, 71], [32, 71], [32, 64], [29, 64], [29, 42],
    [34, 42], [34, 37], [40, 37]], colour.ink);
  poly([[43, 37], [50, 33], [78, 33], [85, 37], [85, 40], [91, 40], [91, 45], [95, 45], [95, 61],
    [92, 61], [92, 69], [87, 69], [87, 74], [81, 74], [81, 79], [74, 79], [74, 84], [54, 84],
    [54, 79], [47, 79], [47, 74], [42, 74], [42, 69], [36, 69], [36, 62], [33, 62], [33, 46],
    [37, 46], [37, 41], [43, 41]], colour.skin);
  poly([[47, 37], [76, 37], [84, 43], [86, 49], [90, 49], [90, 64], [85, 64], [85, 72],
    [74, 78], [54, 78], [43, 72], [43, 67], [38, 64], [38, 48], [42, 48], [42, 41]], colour.skinLight);
  poly([[44, 40], [51, 36], [76, 36], [84, 40], [86, 44], [77, 44], [77, 42], [51, 42],
    [51, 45], [40, 47]], colour.glow);
  poly([[39, 63], [46, 66], [51, 73], [58, 76], [74, 76], [84, 70], [87, 64], [92, 62],
    [92, 69], [86, 74], [81, 79], [74, 83], [54, 83], [54, 79], [47, 79], [47, 74], [40, 72]], colour.skinShade);
  rect(56, 78, 17, 4, colour.skin);
  rect(39, 60, 8, 3, colour.skin);
  rect(82, 61, 6, 3, colour.skin);
  rect(43, 61, 3, 1, colour.rose);
  rect(84, 62, 2, 1, colour.rose);
  tiles(59, 57, ['..hh.....', '..hhh....', '.hhhhs...', '..hsssss.', '...ss.s..'], {h: colour.glow, s: colour.skinShade});
  rect(63, 57, 2, 1, colour.cream);

  // Helmet hardware and pixel-sized reflections.
  rect(17, 47, 10, 15, colour.seam);
  rect(19, 48, 6, 11, colour.lilac);
  rect(20, 50, 4, 6, colour.teal);
  rect(21, 50, 3, 2, colour.aqua);
  rect(102, 47, 10, 15, colour.seam);
  rect(104, 49, 6, 10, colour.violet);
  rect(105, 51, 3, 5, colour.teal);
  rect(105, 51, 2, 1, colour.aqua);
  line([[31, 70], [34, 74], [39, 76]], colour.lilac, 2);
  line([[90, 77], [96, 74], [100, 70]], colour.violet, 2);
  rect(57, 21, 14, 5, colour.seam);
  rect(60, 22, 8, 2, colour.teal);
  rect(63, 22, 4, 1, colour.aqua);
  rect(87, 21, 2, 2, colour.light);
  rect(91, 23, 2, 1, colour.ice);
  return art;
}

function eyeLayer(closed) {
  const art = pixelSprite();
  const {rect, poly, tiles} = art;
  for (const x of [47, 81]) {
    if (closed) {
      tiles(x - 7, 51, ['ss.........ss..', '..ss.....ss....', '....sssss......', '.....rrr.......'],
        {s: colour.skinDeep, r: colour.skinShade});
      continue;
    }
    poly([[x - 8, 47], [x - 4, 46], [x + 4, 46], [x + 8, 49], [x + 8, 54], [x + 5, 58],
      [x - 5, 58], [x - 8, 55], [x - 9, 50]], colour.skinDeep);
    poly([[x - 6, 49], [x - 3, 48], [x + 4, 48], [x + 7, 50], [x + 7, 54], [x + 4, 57],
      [x - 4, 57], [x - 7, 54], [x - 7, 50]], colour.cream);
    rect(x - 4, 48, 8, 8, colour.skinDeep);
    rect(x - 3, 49, 6, 7, colour.skinShade);
    rect(x - 2, 53, 5, 3, colour.amber);
    rect(x - 2, 49, 4, 6, colour.ink);
    rect(x - 3, 49, 2, 2, colour.cream);
    rect(x + 2, 54, 1, 1, colour.gold);
  }
  return art;
}

function browLayer() {
  const art = pixelSprite();
  const tiles = ['....bbbbbb....', '..bbssssssbb..', 'bb..........bb'];
  const palette = {b: colour.skinDeep, s: colour.skinShade};
  art.tiles(40, 42, tiles, palette);
  art.tiles(74, 42, tiles, palette);
  return art;
}

function mouthLayer(rows, y) {
  const art = pixelSprite();
  const palette = {m: colour.skinDeep, d: colour.ink, r: colour.red, t: colour.rose, p: colour.cream, g: colour.glow};
  for (const [index, row] of rows.entries()) art.tiles(64 - Math.floor(row.length / 2), y + index, [row], palette);
  return art;
}

function explorerGlove() {
  const art = pixelSprite();
  const {rect, poly, line} = art;
  // The palm faces forward. The raised thumb sits on the viewer's right.
  poly([[39, 46], [39, 33], [42, 30], [48, 30], [51, 33], [51, 29], [54, 26], [60, 26], [63, 29],
    [63, 26], [66, 23], [73, 23], [76, 26], [76, 32], [78, 29], [84, 29], [87, 32], [87, 56],
    [91, 53], [98, 53], [102, 57], [102, 65], [97, 68], [92, 80], [86, 87], [84, 98], [48, 98],
    [48, 88], [42, 79], [39, 67]], colour.ink);
  poly([[42, 34], [48, 34], [48, 57], [53, 57], [53, 31], [59, 29], [61, 32], [61, 54], [65, 54],
    [65, 29], [72, 26], [74, 29], [74, 55], [78, 55], [78, 33], [84, 32], [84, 65], [91, 58], [97, 56],
    [99, 59], [99, 63], [95, 67], [90, 78], [83, 85], [81, 94], [51, 94], [51, 86], [45, 77], [42, 66]], colour.violet);
  rect(44, 37, 3, 13, colour.lilac);
  rect(55, 32, 4, 12, colour.light);
  rect(67, 29, 4, 13, colour.light);
  rect(79, 35, 3, 13, colour.lilac);
  rect(94, 58, 3, 3, colour.light);
  poly([[47, 65], [52, 59], [67, 60], [75, 64], [80, 63], [81, 74], [74, 80], [54, 79], [49, 74]], colour.lilac);
  line([[49, 69], [56, 65], [65, 65], [71, 67]], colour.shade, 2);
  line([[55, 77], [70, 77], [77, 73]], colour.light, 2);
  rect(50, 86, 33, 10, colour.seam);
  rect(54, 89, 25, 5, colour.shade);
  rect(58, 89, 14, 2, colour.gold);
  rect(65, 89, 5, 1, colour.cream);
  return art;
}

function explorerDrone() {
  const art = pixelSprite();
  const {rect, poly, line} = art;
  line([[32, 51], [46, 51], [50, 57], [79, 57], [83, 51], [97, 51]], colour.ink, 7);
  line([[33, 50], [46, 50], [50, 56], [79, 56], [83, 50], [96, 50]], colour.shade, 3);
  for (const x of [24, 87]) {
    rect(x, 45, 17, 13, colour.ink);
    rect(x + 2, 47, 13, 8, colour.lilac);
    rect(x + 4, 47, 9, 2, colour.light);
    rect(x + 4, 53, 9, 3, colour.blue);
    rect(x + 6, 56, 5, 3, colour.teal);
    rect(x + 7, 59, 3, 3, colour.aqua);
  }
  poly([[45, 53], [48, 48], [56, 44], [72, 44], [80, 48], [83, 53], [87, 53], [87, 71],
    [83, 71], [83, 76], [77, 76], [77, 80], [51, 80], [51, 76], [45, 76], [45, 71], [41, 71], [41, 53]], colour.ink);
  poly([[46, 56], [50, 51], [57, 47], [71, 47], [78, 50], [82, 56], [84, 56], [84, 69], [80, 69],
    [80, 74], [74, 77], [54, 77], [48, 74], [44, 68], [44, 56]], colour.violet);
  rect(54, 49, 20, 3, colour.lilac);
  rect(58, 48, 11, 2, colour.light);
  rect(49, 56, 30, 15, colour.seam);
  rect(52, 58, 24, 11, colour.blue);
  line([[56, 62], [60, 61], [62, 63]], colour.aqua, 2);
  line([[66, 63], [68, 61], [72, 62]], colour.aqua, 2);
  rect(56, 61, 2, 1, colour.cream);
  rect(63, 67, 3, 1, colour.teal);
  rect(59, 74, 10, 2, colour.gold);
  rect(59, 80, 10, 3, colour.teal);
  rect(61, 83, 6, 2, colour.aqua);
  rect(62, 85, 2, 1, colour.cream);
  return art;
}

export function odiPixelLayers() {
  return {
    base: explorerSuit(),
    head: explorerHelmet(),
    eyesOpen: eyeLayer(false),
    eyesClosed: eyeLayer(true),
    brows: browLayer(),
    mouthClosed: mouthLayer(['m...........m', '.mmmmmmmmmmm.', '.....ggg.....'], 69),
    mouthOpen: mouthLayer(['..mmm.....mmm..', '.mdddddddddddm.', 'mpppppppppppppm', 'mdddddddddddddm',
      '.mdddddddddddm.', '..mrrtttrrrrm..', '...mmmmmmmmm...'], 66),
    mouthSmile: mouthLayer(['m..............m', 'mpp............m', '.mppppppppppppm.',
      '..mrrrrrrrrrrm..', '....mmmmmmmm....'], 68),
    mouthFrown: mouthLayer(['.....mmmmm.....', '..mmm.....mmm..', 'm.............m'], 69),
    mouthRound: mouthLayer(['..mmmm..', '.mddddm.', 'mddddddm', 'mddddddm', '.mrrttm.', '..mmmm..'], 67),
    mouthTongue: mouthLayer(['m..........m', '.mmmmmmmmmm.', '...mtttrm...', '...mtttrm...',
      '....mttm....', '.....mm.....'], 68),
    handLeft: explorerGlove(),
    pet: explorerDrone(),
  };
}
