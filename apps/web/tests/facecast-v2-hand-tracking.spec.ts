import { expect, test } from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const facecast = prefix + '/facecast-v2/index.html?tab=tracking';

test('hand tracking keeps identities when hands cross and the model relabels them', async ({page}) => {
  await page.goto(facecast);
  const history = await page.evaluate(() => window.eval(`
    (() => {
      const session = {};
      const hand = (side,x,confidence=.94) => ({side,x,y:.46,confidence});
      const at = (now,...detected) => Object.fromEntries(
        associateV2Hands(session,detected,now,1.6).map(({side,x})=>[side,x])
      );
      return [
        at(1000,hand('left',.21),hand('right',.79)),
        at(1120,hand('left',.61),hand('right',.39)),
        at(1240,hand('left',.47,.6),hand('left',.53,.6)),
        at(1360,hand('right',.67),hand('left',.32)),
        at(1480,hand('right',.76)),
        at(2290,hand('right',.77))
      ];
    })()
  `)) as Record<string, number>[];
  expect(history).toEqual([
    {left:.21,right:.79}, {left:.39,right:.61}, {left:.53,right:.47}, {left:.67,right:.32},
    {left:.76}, {left:.77},
  ]);
});

test('bad camera observations are skipped without discarding a valid second hand', async ({page}) => {
  await page.goto(facecast);
  const result = await page.evaluate(() => window.eval(`
    (() => {
      const points = Array.from({length:21},(_,i) => ({x:.4+i*.004,y:.56-i*.014}));
      const invalid = points.map((point,i) => i===4 ? {...point,x:NaN} : point);
      const flat = points.map(point => ({...point,x:.5,y:.5}));
      const unknownDepth = points.map(point => ({...point,z:NaN}));
      const label = [[{categoryName:'Left',score:.93}], [{categoryName:'Right',score:.82}]];
      const two = measureV2Hands({landmarks:[invalid,points],worldLandmarks:[null,unknownDepth],handedness:[],handednesses:label},1.6);
      const empty = measureV2Hands({landmarks:[Array(21),flat]},1.6);
      return {two,empty};
    })()
  `)) as {two: {side:string; x:number; angle:number; pinch:number; confidence:number; fingers:number[]}[]; empty:unknown[]};
  expect(result.empty).toEqual([]);
  expect(result.two).toHaveLength(1);
  expect(result.two[0]).toMatchObject({side:'right',confidence:.82});
  const {x,angle,pinch,fingers}=result.two[0];
  expect([x,angle,pinch,...fingers].every(Number.isFinite)).toBe(true);
  expect(fingers).toHaveLength(5);
});

test('hand tracking distinguishes a bent knuckle from a raised finger', async ({page}) => {
  await page.goto(facecast);
  const measurements = await page.evaluate(() => window.eval(`
    (() => {
      const raised = [
        [.50,.65],
        [.44,.61],[.41,.58],[.39,.55],[.38,.52],
        [.45,.51],[.45,.47],[.45,.43],[.45,.39],
        [.50,.50],[.50,.46],[.50,.42],[.50,.38],
        [.54,.51],[.55,.47],[.55,.43],[.55,.40],
        [.58,.53],[.59,.50],[.60,.47],[.61,.44]
      ].map(([x,y]) => ({x,y,z:0}));
      // The four index joints still make a straight line while the finger
      // points back towards the wrist from its knuckle.
      const folded = raised.map((point,index) => index >= 6 && index <= 8
        ? {...point,y:.51+.04*(index-5)} : point);
      const open = measureV2Hands({landmarks:[raised]},16/9)[0].fingers;
      const closed = measureV2Hands({landmarks:[folded]},16/9)[0].fingers;
      const world = measureV2Hands({landmarks:[raised],worldLandmarks:[folded]},16/9)[0].fingers;
      return {open,closed,world};
    })()
  `)) as {open:number[]; closed:number[]; world:number[]};

  expect(measurements.open[1]).toBeGreaterThan(.8);
  expect(measurements.closed[1]).toBeLessThan(.35);
  expect(measurements.world[1]).toBeLessThan(.35);
  for (const index of [2,3,4]) {
    expect(measurements.closed[index]).toBeCloseTo(measurements.open[index],2);
  }
});

test('hands settle without twitching, follow deliberate movement, and hold independently', async ({page}) => {
  await page.goto(facecast);
  const frames = await page.evaluate(() => window.eval(`
    (() => {
      settings.trackHands=true;
      hands=[];
      const session={};
      const hand=(side,x,changes={})=>({
        side,x,y:.46,angle:0,across:-.5,openness:.7,pinch:0,fingers:[.4,.8,.8,.9,.6],
        orientationReliable:true,...changes
      });
      const frame=(at,dt,...detected) => {
        session.handTime=at;
        session.detectedHands=detected;
        approachHandPose(session,at,dt);
        return Object.fromEntries(hands.map(({side,x,angle,thumbRight,opacity,tracked,observedPinch})=>[
          side,{x,angle,thumbRight,opacity,tracked,observedPinch}
        ]));
      };
      const before=frame(1000,120,hand('left',.22),hand('right',.75));
      const micro=frame(1016,16,hand('left',.225,{angle:1,across:.9,orientationReliable:false}),hand('right',.75));
      const move=frame(1032,16,hand('left',.37,{angle:.5,across:.19,pinch:.9}),hand('right',.78));
      const holding=frame(3531,16,hand('right',.81));
      const fading=frame(3662,16,hand('right',.81));
      const hidden=frame(3793,16,hand('right',.81));
      const returned=frame(3890,16,hand('left',.45,{across:.5}),hand('right',.81));
      return {before,micro,move,holding,fading,hidden,returned};
    })()
  `)) as Record<string, Record<string,{x:number; angle:number; thumbRight:boolean; opacity:number; tracked:boolean; observedPinch:number}>>;
  expect(Math.abs(frames.micro.left.x-frames.before.left.x)).toBeLessThan(.002);
  expect(frames.micro.left).toMatchObject({angle:0,thumbRight:false});
  expect(frames.move.left.x-frames.micro.left.x).toBeGreaterThan(.07);
  expect(frames.move.left).toMatchObject({thumbRight:false,observedPinch:.9});
  expect(frames.holding.left).toEqual({...frames.move.left,tracked:false});
  expect(frames.holding.right.tracked).toBe(true);
  expect(frames.fading.left.opacity).toBeCloseTo(frames.move.left.opacity/2);
  expect(frames.hidden.left).toBeUndefined();
  expect(frames.returned.left).toMatchObject({x:expect.closeTo(-.1,4),thumbRight:true,tracked:true});
});
