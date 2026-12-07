import { expect, test } from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const facecast = `${prefix}/facecast-v2/index.html?tab=tracking`;

test('V2 balances iris gaze through head tilt, winks and missing iris landmarks', async ({ page }) => {
  await page.goto(facecast);
  const result = await page.evaluate(() => window.eval(`
    (() => {
      const aspect=1.6, head={yaw:0,pitch:0};
      const session={openEyeAperture:[.22,.22]};
      const frame=(x,y,roll=0,outlier=false)=>{
        const landmarks=[];
        const cosine=Math.cos(roll), sine=Math.sin(roll);
        for (let eye=0;eye<2;eye++) {
          const [a,topA,topB,b,bottomB,bottomA]=eyelidLandmarks[eye];
          const put=(index,dx,dy)=>{
            landmarks[index]={x:.36+.26*eye+(.16/aspect)*(dx*cosine-dy*sine),
              y:.36+.16*(dx*sine+dy*cosine)};
          };
          put(a,-.5,0); put(b,.5,0);
          put(topA,-.18,-.11); put(topB,.18,-.11);
          put(bottomA,-.18,.11); put(bottomB,.18,.11);
          put(irisCenterIndices[eye],outlier && eye===0 ? -.37 : x+(eye===0?.025:-.035),y+.027);
        }
        return landmarks;
      };
      const measure=(landmarks,blink=[0,0],shapes={})=>
        measureGaze(session,landmarks,aspect,head,blink,key=>shapes[key] ?? 0);
      const initial=measure(frame(0,0));
      const gaze=measure(frame(.13,-.075));
      const rolled=measure(frame(.13,-.075,.47));
      const wink=measure(frame(.13,-.075,0,true),[.94,0]);
      const closed=measure(frame(.13,-.075),[.91,.93]);
      const missing=frame(0,0);
      delete missing[468]; delete missing[473];
      const fromModel=measure(missing,[0,0],{eyeLookInRight:.73,eyeLookOutLeft:.73,eyeLookDownRight:.48,eyeLookDownLeft:.48});
      return {initial,gaze,rolled,wink,closed,fromModel};
    })()
  `)) as { initial: {x: number; y: number}; gaze: {x: number; y: number}; rolled: {x: number; y: number};
    wink: {x: number; y: number}; closed: null; fromModel: {x: number; y: number} };
  expect(result.initial).toEqual({ x: 0, y: 0 });
  expect(result.gaze.x).toBeGreaterThan(.5);
  expect(result.gaze.y).toBeLessThan(-.7);
  expect(result.rolled.x).toBeCloseTo(result.gaze.x, 3);
  expect(result.rolled.y).toBeCloseTo(result.gaze.y, 3);
  expect(result.wink.x).toBeCloseTo(result.gaze.x, 3);
  expect(result.wink.y).toBeCloseTo(result.gaze.y, 3);
  expect(result.closed).toBeNull();
  expect(result.fromModel.x).toBeCloseTo(1, 3);
  expect(result.fromModel.y).toBeGreaterThan(.5);
});

test('V2 preserves asymmetric eyebrow raises and can recenter an open eye', async ({ page }) => {
  await page.goto(facecast);
  const result = await page.evaluate(() => window.eval(`
    (() => {
      const brow=(shapes)=>{
        const get=key=>shapes[key] ?? 0;
        return [v2Brow(get,'Right','Left'),v2Brow(get,'Left','Right')];
      };
      const unilateral=brow({browInnerUp:.65,browOuterUpRight:.87,browOuterUpLeft:.04});
      const symmetric=brow({browInnerUp:.65,browOuterUpRight:.16,browOuterUpLeft:.16});
      const opposing=brow({browInnerUp:.65,browOuterUpRight:.87,browDownLeft:.66});
      const previous=current;
      const gazeBefore=[gazeX,gazeY];
      current={faceTime:performance.now(),measured:{head:{yaw:0,pitch:0,roll:0},gaze:{x:.4,y:-.31}},
        gazeReference:[{x:.02,y:.03},{x:-.01,y:.02}],irisCenters:[{x:.06,y:-.02},null]};
      try {
        gazeX=.4; gazeY=-.31;
        const centered=recenterFace();
        return {unilateral,symmetric,opposing,centered,reference:current.gazeReference,gaze:[gazeX,gazeY]};
      } finally {
        current=previous;
        [gazeX,gazeY]=gazeBefore;
      }
    })()
  `)) as { unilateral: number[]; symmetric: number[]; opposing: number[]; centered: boolean;
    reference: {x: number; y: number}[]; gaze: number[] };
  expect(result.unilateral[0]).toBeCloseTo(1, 2);
  expect(Math.abs(result.unilateral[1])).toBeLessThan(.02);
  expect(result.symmetric[0]).toBeCloseTo(result.symmetric[1], 3);
  expect(result.symmetric[1]).toBeGreaterThan(.45);
  expect(result.opposing[1]).toBeLessThan(-.45);
  expect(result.centered).toBe(true);
  expect(result.reference).toEqual([{x: .06, y: -.02}, {x: -.01, y: .02}]);
  expect(result.gaze).toEqual([0, 0]);
});
