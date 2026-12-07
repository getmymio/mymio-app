import { PIXEL_GRID, pixelSprite } from './pixel-sprite.mjs';

const color = {
  ink: '#211b32', plum: '#452b49', deepHair: '#392954', hair: '#59417d',
  violet: '#7958a2', lilac: '#a87dc5', sheen: '#d4a8e7', pale: '#f6d6ed',
  skinShadow: '#a55460', skinShade: '#c9796c', skin: '#efa47d', peach: '#ffbc8f',
  cream: '#ffe8bf', blush: '#e7797b', lip: '#b64b65', tongue: '#ef8f9c',
  jacketDark: '#30304d', jacket: '#4c416f', piping: '#6b6091', cuff: '#8579ab',
  deepTeal: '#2b535e', teal: '#467f83', mint: '#79c1b4', lightMint: '#bbebc5',
  amberDark: '#b96c4d', gold: '#efae5f', straw: '#ffe094', white: '#fff7de',
};

function courierJacket() {
  const sprite = pixelSprite();
  const { poly, rect, line } = sprite;
  poly([[51,75],[77,75],[77,90],[88,91],[101,98],[108,107],[108,119],[20,119],[20,107],
    [27,98],[40,91],[51,90]], color.ink);
  poly([[54,77],[75,77],[75,95],[54,95]], color.skinShadow);
  poly([[55,79],[70,80],[71,89],[68,94],[55,91]], color.skinShade);
  poly([[40,94],[50,94],[57,98],[71,98],[79,93],[89,94],[100,100],[105,109],[105,116],
    [23,116],[23,108],[30,100]], color.jacket);
  poly([[23,110],[34,99],[43,96],[41,103],[37,106],[37,116],[23,116]], color.piping);
  poly([[81,95],[97,100],[105,109],[105,116],[90,116],[90,109],[84,105]], color.jacketDark);
  poly([[43,96],[50,88],[56,91],[61,95],[68,95],[75,89],[81,88],[87,97],[81,101],
    [77,101],[73,107],[65,108],[59,104],[54,105],[49,101]], color.deepTeal);
  poly([[45,96],[50,90],[58,95],[65,96],[69,99],[77,93],[82,91],[84,96],[79,99],
    [72,101],[69,105],[63,104],[57,101],[51,103]], color.teal);
  line([[48,96],[52,94],[58,98],[64,99]], color.mint);
  line([[69,102],[75,99],[80,96]], color.mint);
  line([[29,108],[36,103],[40,102]], color.cuff);
  line([[29,111],[34,107]], color.piping);
  poly([[74,106],[79,103],[81,104],[78,110],[76,116],[70,116]], color.amberDark);
  line([[77,105],[74,112],[73,115]], color.gold, 2);
  rect(49, 107, 11, 6, color.jacketDark);
  rect(50, 107, 9, 4, color.cuff);
  rect(51, 108, 4, 2, color.lightMint);
  rect(56, 108, 2, 2, color.teal);
  return sprite;
}

function courierHead() {
  const sprite = pixelSprite();
  const { poly, rect, line } = sprite;
  poly([[18,38],[20,28],[26,28],[26,21],[36,21],[36,15],[46,15],[53,11],[79,11],
    [88,15],[97,15],[97,20],[105,20],[105,27],[110,27],[110,37],[113,37],[113,52],
    [111,52],[111,64],[106,64],[106,71],[99,71],[96,79],[88,79],[84,84],[75,84],
    [72,88],[55,88],[50,84],[42,84],[40,79],[32,79],[28,71],[22,71],[22,64],[16,64],[16,52],[18,52]], color.ink);
  poly([[20,53],[28,49],[34,56],[94,55],[101,49],[109,53],[108,63],[103,68],[98,67],
    [94,77],[86,80],[80,84],[71,85],[68,87],[57,86],[52,82],[42,81],[38,76],
    [32,74],[29,67],[23,67],[20,62]], color.skinShade);
  poly([[21,54],[27,53],[31,57],[29,62],[27,62],[27,65],[24,64],[22,61]], color.skin);
  poly([[103,53],[107,55],[106,61],[103,64],[101,64],[102,60],[100,58]], color.skin);
  poly([[29,39],[39,32],[81,28],[99,37],[100,57],[97,65],[94,74],[86,78],[79,82],
    [68,84],[59,84],[54,81],[45,79],[38,74],[32,67],[29,60]], color.skin);
  poly([[30,42],[45,37],[65,32],[83,32],[92,38],[92,50],[95,58],[91,67],[83,76],[72,80],
    [60,81],[53,77],[44,76],[36,70],[32,64],[30,53]], color.peach);
  poly([[33,62],[40,59],[46,62],[48,66],[45,70],[36,69]], color.skin);
  poly([[79,62],[89,59],[95,61],[93,68],[85,70],[79,68]], color.skin);
  line([[34,64],[37,65],[41,65],[44,64]], color.blush, 2);
  line([[82,65],[85,65],[91,63]], color.blush, 2);
  rect(36, 63, 2, 1, color.cream);
  rect(85, 63, 2, 1, color.cream);
  rect(41, 67, 1, 1, color.skinShade);
  rect(89, 66, 1, 1, color.skinShade);
  line([[61,62],[63,61],[66,61]], color.cream, 2);
  line([[62,64],[65,65],[68,63]], color.skinShade);
  rect(59, 79, 9, 1, color.cream);

  poly([[21,39],[22,30],[29,30],[29,24],[40,24],[40,19],[49,19],[53,14],[77,14],
    [88,18],[95,18],[95,23],[103,23],[103,29],[108,29],[108,38],[110,38],[110,51],
    [104,51],[104,59],[98,59],[98,47],[93,47],[93,38],[89,32],[79,33],[73,35],
    [64,39],[54,41],[52,39],[46,42],[41,43],[35,48],[32,49],[29,58],[24,57],[24,51],[21,51]], color.deepHair);
  poly([[23,40],[27,32],[36,25],[43,23],[51,17],[76,16],[91,20],[102,27],[107,37],
    [107,47],[100,49],[98,40],[92,32],[85,30],[74,32],[68,36],[59,37],[54,36],
    [43,42],[34,43],[31,49],[25,52]], color.hair);
  poly([[27,34],[39,26],[54,21],[66,18],[77,18],[89,22],[95,27],[86,27],[75,26],
    [64,29],[55,33],[48,33],[39,38],[29,42]], color.violet);
  poly([[38,27],[51,21],[65,19],[80,20],[84,24],[73,23],[62,25],[55,29],[44,30],
    [34,35],[31,34]], color.lilac);
  line([[49,25],[54,23],[61,23],[66,21],[74,21]], color.sheen, 2);
  line([[33,34],[38,31],[44,30]], color.sheen);
  line([[55,35],[61,34],[67,31],[77,29],[85,29]], color.violet, 2);
  line([[88,24],[94,28],[98,32],[100,36]], color.violet, 2);
  rect(24, 44, 3, 4, color.violet);
  rect(101, 45, 3, 5, color.hair);
  line([[94,30],[101,34]], color.ink, 5);
  line([[94,29],[101,33]], color.gold, 3);
  line([[94,29],[98,31]], color.straw);
  rect(22, 62, 3, 3, color.amberDark);
  rect(22, 62, 2, 2, color.gold);
  rect(104, 61, 2, 3, color.gold);
  return sprite;
}

function courierEyes() {
  const eyesOpen = pixelSprite();
  const eyesClosed = pixelSprite();
  const brows = pixelSprite();
  for (const right of [false, true]) {
    const side = points => right ? points.map(([x, y]) => [PIXEL_GRID - x, y]) : points;
    const eye = right ? 83 : 45;
    eyesOpen.poly(side([[32,51],[37,47],[49,47],[54,50],[56,55],[55,60],[50,63],[37,63],[33,59]]), color.plum);
    eyesOpen.poly(side([[35,52],[39,49],[49,49],[53,53],[53,58],[49,61],[39,61],[35,58]]), color.white);
    eyesOpen.poly([[eye-4,49],[eye+4,49],[eye+6,52],[eye+6,58],[eye+3,61],[eye-3,61],[eye-6,58],[eye-6,53]], color.deepHair);
    eyesOpen.rect(eye-4, 54, 8, 5, color.amberDark);
    eyesOpen.rect(eye-3, 57, 7, 3, color.gold);
    eyesOpen.rect(eye-2, 51, 5, 7, color.ink);
    eyesOpen.rect(eye-4, 51, 3, 3, color.white);
    eyesOpen.rect(eye+3, 57, 2, 2, color.straw);
    eyesOpen.line(side([[33,52],[36,49],[41,47],[48,47],[53,49]]), color.ink);
    eyesClosed.poly(side([[34,56],[39,52],[47,51],[53,54],[53,60],[44,62],[36,60]]), color.skin);
    eyesClosed.line(side([[34,56],[39,53],[46,52],[53,55]]), color.plum, 2);
    eyesClosed.line(side([[38,57],[43,56],[48,56]]), color.cream);
    brows.poly(side([[35,44],[38,41],[46,41],[52,43],[52,45],[45,44],[37,46],[35,46]]), color.plum);
    brows.line(side([[38,42],[43,41],[47,42]]), color.hair);
  }
  return { eyesOpen, eyesClosed, brows };
}

const mouths = {
  mouthClosed: [
    '..kk.............kk..',
    '....kkkkk...kkkkk....',
    '........kkkkk........',
    '.......sssssss.......',
    '.........hh..........',
  ],
  mouthOpen: [
    '..kkkkkkkkkkkkkkkkk..',
    '.kkwwwwwwwwwwwwwkkk.',
    'kk.wwwwwwwwwwwww..kk',
    'kk.PPPPPPPPPPPPPP.kk',
    'kkPPPPPPPPPPPPPPPPkk',
    '.kkPPPPPttttPPPPPkk.',
    '.kkPPPttttttttPPPkk.',
    '..kkPttttttttttPkk..',
    '...kkttttttttttkk...',
    '.....kkkkkkkkkk.....',
    '.......sshhss.......',
  ],
  mouthSmile: [
    '.kk...............kk.',
    '.kkkkkkkkkkkkkkkkkkk.',
    '..kkwwwwwwwwwwwwkk..',
    '...kkwwwwwwwwwwkk...',
    '....kkPPPPPPPPkk....',
    '.....kkPttttPkk.....',
    '.......kkkkkk.......',
    '........ssss........',
  ],
  mouthFrown: [
    '........kkkkk........',
    '......kkk...kkk......',
    '.....kk.......kk.....',
    '...kk...........kk...',
    '.........ss..........',
  ],
  mouthRound: [
    '...kkkkk...',
    '..kkPPkkk..',
    '.kkPPPPPkk.',
    '.kPPPPPPPk.',
    'kkPPPPPPPkk',
    'kkPPtttPPkk',
    '.kPtttttPk.',
    '.kkPtttPkk.',
    '..kkkkkkk..',
    '....shs....',
  ],
  mouthTongue: [
    '..kkkkkkkkkkkkk..',
    '.kkwwwwwwwwwkkk.',
    'kk.PPPPPPPPP..kk',
    '.kktttttttttkkk.',
    '..kttttttttttk..',
    '...kttttttttk...',
    '...kttthttttk...',
    '...kttttttttk...',
    '....kttttttk....',
    '.....kkkkkk.....',
  ],
};

function courierMouths() {
  const palette = { k: color.plum, P: color.skinShadow, s: color.lip,
    w: color.white, t: color.tongue, h: color.cream };
  return Object.fromEntries(Object.entries(mouths).map(([name, rows]) => {
    const sprite = pixelSprite();
    sprite.tiles(64 - Math.floor(rows[0].length / 2), name === 'mouthRound' ? 66 : 68, rows, palette);
    return [name, sprite];
  }));
}

function courierHand() {
  const sprite = pixelSprite();
  const { poly, rect, line } = sprite;
  poly([[39,43],[36,41],[36,32],[38,30],[43,30],[47,35],[47,18],[51,16],[56,16],[60,20],
    [60,13],[63,10],[70,10],[74,14],[74,22],[78,18],[84,18],[89,22],[89,43],[94,40],
    [99,40],[103,44],[103,53],[93,70],[88,80],[88,95],[54,95],[54,88],[47,83],[41,73],[39,63]], color.ink);
  poly([[42,40],[39,39],[39,33],[43,33],[49,41],[50,19],[55,19],[60,24],[62,36],[63,14],
    [69,13],[71,16],[71,37],[75,37],[77,24],[80,21],[84,21],[86,25],[86,51],[93,44],
    [98,43],[100,46],[99,52],[91,67],[85,78],[85,86],[59,87],[50,81],[44,70],[43,56]], color.skin);
  poly([[43,39],[42,35],[46,36],[49,45],[53,47],[54,23],[57,26],[59,42],[66,44],[66,15],
    [69,17],[69,43],[77,44],[81,26],[84,27],[83,52],[80,56],[68,57],[59,54],[51,56],[45,53]], color.peach);
  poly([[46,65],[52,60],[57,61],[61,67],[69,69],[79,64],[93,50],[98,48],[97,53],[92,62],
    [85,72],[83,84],[63,85],[54,80]], color.skinShade);
  line([[51,62],[58,59],[66,60],[74,64]], color.skinShadow, 2);
  line([[72,66],[79,60],[85,57]], color.skinShadow);
  line([[53,25],[55,25]], color.cream, 2);
  line([[64,17],[67,17]], color.cream, 2);
  poly([[55,81],[61,84],[79,84],[88,81],[87,94],[55,94]], color.deepTeal);
  line([[56,84],[62,87],[78,87],[87,84]], color.mint, 2);
  rect(58, 91, 6, 1, color.teal);
  return sprite;
}

function courierCat() {
  const sprite = pixelSprite();
  const { poly, rect, line } = sprite;
  poly([[18,79],[17,64],[20,57],[17,39],[24,34],[35,43],[43,42],[53,34],[59,36],
    [61,54],[67,62],[79,57],[91,60],[100,67],[106,64],[106,52],[110,46],[118,46],[122,51],
    [122,63],[118,73],[109,78],[108,86],[99,92],[45,92],[34,95],[23,91]], color.ink);
  poly([[20,66],[23,56],[21,40],[25,38],[36,47],[43,47],[53,39],[57,38],[58,57],
    [65,66],[78,60],[90,63],[98,71],[108,69],[110,62],[110,53],[113,49],[118,49],
    [119,54],[117,67],[111,75],[102,78],[103,85],[98,89],[42,89],[34,92],[25,88]], color.hair);
  poly([[60,70],[74,65],[87,67],[94,73],[91,80],[98,87],[59,87],[53,82]], color.violet);
  line([[66,70],[76,66],[86,69],[91,73]], color.lilac, 2);
  line([[110,67],[114,60],[114,52]], color.lilac, 2);
  poly([[24,41],[32,49],[26,51]], color.blush);
  poly([[54,42],[53,52],[48,48]], color.blush);
  poly([[24,56],[32,50],[44,49],[56,53],[63,62],[63,72],[58,79],[47,83],[36,83],
    [27,79],[22,71]], color.lilac);
  poly([[27,57],[33,53],[43,53],[50,57],[47,59],[42,58],[37,60],[34,62]], color.sheen);
  poly([[34,73],[40,69],[48,69],[55,73],[49,79],[39,79]], color.pale);
  rect(29, 62, 9, 7, color.ink);
  rect(47, 61, 9, 8, color.ink);
  rect(30, 63, 6, 5, color.lightMint);
  rect(48, 62, 6, 6, color.lightMint);
  rect(32, 63, 3, 5, color.deepTeal);
  rect(50, 62, 3, 5, color.deepTeal);
  rect(31, 63, 2, 2, color.white);
  rect(49, 62, 2, 2, color.white);
  line([[40,71],[44,73],[48,71]], color.plum);
  line([[36,75],[40,77],[44,75],[48,77],[52,75]], color.plum);
  line([[20,73],[27,74]], color.cream);
  line([[55,74],[64,72]], color.cream);
  line([[29,81],[41,85],[54,81]], color.teal, 3);
  rect(40, 85, 5, 5, color.gold);
  rect(42, 85, 2, 2, color.straw);
  rect(65, 86, 8, 3, color.sheen);
  rect(86, 86, 9, 3, color.lilac);
  return sprite;
}

export function chibiPixelLayers() {
  return {
    base: courierJacket(), head: courierHead(), ...courierEyes(), ...courierMouths(),
    handLeft: courierHand(), pet: courierCat(),
  };
}
