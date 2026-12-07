import { expect, test } from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const facecast = prefix + '/facecast-v2/index.html?tab=tracking';

test('V2 calibrates different resting eyelids and gradually defers to the model during turns', async ({ page }) => {
  await page.goto(facecast);
  const measurements = await page.evaluate(() => window.eval(`
    (() => {
      const reference = [];
      const head = {yaw:0,pitch:0};
      const frame = (first,second) => {
        const landmarks = [];
        eyelidLandmarks.forEach(([outer,topA,topB,inner,bottomB,bottomA], index) => {
          const x = index ? .57 : .29;
          const halfGap = .08 * (index ? second : first);
          landmarks[outer] = {x,y:.36};
          landmarks[inner] = {x:x+.10,y:.36};
          landmarks[topA] = {x:x+.03,y:.36-halfGap};
          landmarks[topB] = {x:x+.07,y:.36-halfGap};
          landmarks[bottomA] = {x:x+.03,y:.36+halfGap};
          landmarks[bottomB] = {x:x+.07,y:.36+halfGap};
        });
        return landmarks;
      };
      const score = (points, eye, shape = 0, pose = head, squint = 0) =>
        eyelidScore(points,eye,shape,1.6,pose,reference,squint);
      const rest = frame(.12,.28);
      const resting = [score(rest,0),score(rest,1)];
      // Both eyes narrow by the same fraction, despite different resting shapes.
      const narrow = frame(.06,.14);
      const narrowed = [score(narrow,0),score(narrow,1)];
      const knownSquint = score(narrow,0,0,head,.82);
      const wink = frame(.02,.28);
      const winkScores = [score(wink,0),score(wink,1)];
      const turn = [.34,.48,.59].map(yaw => score(wink,0,0,{yaw,pitch:0}));
      const modelBlink = score(wink,0,.86,{yaw:.73,pitch:0});
      return {resting,narrowed,knownSquint,winkScores,turn,modelBlink,reference};
    })()
  `)) as { resting: number[]; narrowed: number[]; knownSquint: number; winkScores: number[]; turn: number[]; modelBlink: number; reference: number[] };
  expect(measurements.resting).toEqual([0, 0]);
  expect(measurements.reference[0]).toBeCloseTo(.12, 3);
  expect(measurements.reference[1]).toBeCloseTo(.28, 3);
  expect(measurements.narrowed[0]).toBeCloseTo(measurements.narrowed[1], 3);
  expect(measurements.narrowed[0]).toBeGreaterThan(.4);
  expect(measurements.knownSquint).toBeLessThan(.05);
  expect(measurements.winkScores[0]).toBeGreaterThan(.9);
  expect(measurements.winkScores[1]).toBe(0);
  expect(measurements.turn[0]).toBeGreaterThan(measurements.turn[1]);
  expect(measurements.turn[1]).toBeGreaterThan(measurements.turn[2]);
  expect(measurements.turn[2]).toBeGreaterThan(0);
  expect(measurements.modelBlink).toBe(.86);
});

test('V2 keeps a camera squint partial even at high blink sensitivity', async ({ page }) => {
  await page.goto(facecast);
  const poses = await page.evaluate(() => window.eval(`
    (() => {
      const previous = current;
      current = {measured:{head:{yaw:0,pitch:0,roll:0},jaw:0,brows:[0,0]}};
      settings.blink=85;
      try {
        const frame=(blink,squint)=>{
          const now=performance.now()+1;
          current.faceTime=now;
          current.measured.eyes=blink;
          current.measured.squint=squint;
          updatePose(now,400);
          return [...eyes];
        };
        return {squint:frame([0,0],[.9,0]),wink:frame([0,.94],[.9,0]),release:frame([0,0],[0,0])};
      } finally { current=previous; }
    })()
  `)) as { squint: number[]; wink: number[]; release: number[] };
  expect(poses.squint[0]).toBeCloseTo(.46, 2);
  expect(poses.squint[1]).toBeLessThan(.01);
  expect(poses.wink[0]).toBeCloseTo(poses.squint[0], 2);
  expect(poses.wink[1]).toBeGreaterThan(.99);
  expect(poses.release.every(value => value < .01)).toBe(true);
});

test('centering a V2 head keeps the calibrated lid positions independent', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(facecast);
  await page.getByText('Head, face and hands', { exact: true }).click();
  await page.evaluate(() => window.eval(`
    {
      const head = {yaw:.40,pitch:.13,roll:.08};
      current = {tracker:{},ready:false,faceTime:performance.now(),centerCandidate:head,
        openEyeAperture:[.12,.28],measured:{head,jaw:0,brows:[0,0],eyes:[.94,0],squint:[0,.9]}};
      syncControls();
      document.getElementById('center-head').addEventListener('pointerdown',()=>{
        current.faceTime=performance.now();
      },{once:true});
    }
  `));
  const frame = () => page.evaluate(() => window.eval(`
    (() => {
      const now=performance.now();
      current.faceTime=now;
      updatePose(now,900);
      return {turn,eyes:[...eyes],apertures:current.openEyeAperture};
    })()
  `)) as Promise<{ turn: number; eyes: number[]; apertures: number[] }>;
  const before = await frame();
  expect(before.turn).toBeGreaterThan(.3);
  expect(before.eyes[0]).toBeGreaterThan(.99);
  expect(before.eyes[1]).toBeCloseTo(.46, 2);
  await page.getByRole('button', { name: 'Center head pose', exact: true }).click();
  await expect(page.locator('#center-status')).toHaveText('Head centered.');
  const centered = await frame();
  expect(centered.turn).toBeCloseTo(0, 2);
  expect(centered.apertures).toEqual(before.apertures);
  expect(centered.eyes[0]).toBeCloseTo(before.eyes[0], 2);
  expect(centered.eyes[1]).toBeCloseTo(before.eyes[1], 2);
});
