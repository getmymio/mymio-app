import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {expect, test, type WebSocketRoute} from '@playwright/test';
import {appearancePresetsV2, type AppearanceDesignV2} from '../../live/facecast-v2/appearancePresetsV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const facecast = prefix + '/facecast-v2/index.html';
const characters = JSON.parse(readFileSync(resolve(__dirname, '../../live/facecast-v2/bundledCharacters.json'), 'utf8')) as {id: string}[];
const standaloneRigs = ['MANGA_INK', 'MANHWA_WEBTOON', 'CARTOON_EMOTE', 'SEMI_REALISTIC', 'STYLIZED_3D', 'CHIBI_PIXEL'];
const rigIds = [...standaloneRigs, ...characters.map(character => character.id)];
const studioDesigns = (['MANGA_INK', 'KAWAII_JAPANESE'] as const).map(style => ({
  style, ...appearancePresetsV2[style].female,
}));
const rotationCases: {id: string; design?: AppearanceDesignV2}[] = [
  ...rigIds.map(id => ({id})),
  ...studioDesigns.map(design => ({id: 'Studio ' + design.style, design})),
];

for (const {id, design} of rotationCases) {
  test(`${id} looks left, right, up and down while its body stays planted`, async ({page}) => {
    await page.addInitScript(({id, design}) => {
      localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({art: design ? 'studio' : 'bundled-' + id, idle: 0}));
      if (design) localStorage.setItem('mymio.facecast.appearance.v2', JSON.stringify(design));
    }, {id, design});
    await page.goto(facecast + '?tab=avatar');
    const stage = page.locator('#facecast-canvas');
    if (design) await expect(stage).toHaveAttribute('data-avatar-art-style', design.style);
    else await expect(stage).toHaveAttribute('data-bundled-avatar', id);
    const {motion, roll} = await page.evaluate(checkRoll => {
      type Pose = {turn?: number; nod?: number; lean?: number; eyes?: [number, number]};
      const bridge = (window as unknown as Window & {MymioFacecastV2: {
        paintExpressionPreview(pose: Pose, target: HTMLCanvasElement): void;
      }}).MymioFacecastV2;
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const paint = canvas.getContext('2d', {willReadFrequently: true})!;
      const width = canvas.width;

      function sample(pose: Pose) {
        bridge.paintExpressionPreview(pose, canvas);
        return paint.getImageData(0, 0, width, canvas.height).data;
      }
      function eyeCentre(pose: Pose, open: Uint8ClampedArray, eyes: [number, number] = [1, 1]) {
        const closed = sample({...pose, eyes});
        let horizontal = 0, vertical = 0, total = 0;
        for (let y = 175; y < 410; y++) {
          for (let x = 345; x < 935; x++) {
            const index = (y * width + x) * 4;
            // The blink isolates painted eye details even when the rest of the head stays put.
            const change = Math.abs(closed[index] - open[index]) + Math.abs(closed[index + 1] - open[index + 1]) +
              Math.abs(closed[index + 2] - open[index + 2]);
            if (change < 36) continue;
            horizontal += x * change;
            vertical += y * change;
            total += change;
          }
        }
        return {x: horizontal / total, y: vertical / total};
      }
      function eyeLine(pose: Pose) {
        const open = sample(pose);
        const left = eyeCentre(pose, open, [1, 0]), right = eyeCentre(pose, open, [0, 1]);
        return Math.atan2(right.y - left.y, right.x - left.x);
      }
      function torsoEdges(frame: Uint8ClampedArray, y: number) {
        const solid = (x: number) => frame[(y * width + x) * 4 + 3] >= 180;
        let left = width / 2, right = left;
        if (!solid(left)) return null;
        while (left > 0 && solid(left - 1)) left--;
        while (right < width - 1 && solid(right + 1)) right++;
        return {left, right};
      }

      // Exercise both render paths before Chromium settles on one canvas readback mode.
      // A cold neutral frame can give a different alpha threshold at the same painted edge.
      for (let frame = 0; frame < 4; frame++) {
        sample({});
        sample({turn: -.06});
      }
      const neutral = sample({});
      const origin = eyeCentre({}, neutral);
      // All moving poses use the same cropped draw path for the torso.
      const movingTorso = sample({turn: -.06});
      const moves: Pose[] = [{turn: -1}, {turn: 1}, {nod: -1}, {nod: 1}];
      if (checkRoll) moves.push({turn: .58, nod: .55, lean: .21}, {turn: -.58, nod: -.55, lean: -.21});
      const motion = moves.map(pose => {
        const pixels = sample(pose);
        const centre = eyeCentre(pose, pixels);
        let changedBody = 0, bodyEdgeTravel = 0;
        for (let y = 660; y < 710; y++) {
          const before = torsoEdges(neutral, y), after = torsoEdges(pixels, y);
          if (before && after) bodyEdgeTravel = Math.max(bodyEdgeTravel, Math.abs(before.left - after.left), Math.abs(before.right - after.right));
          for (let x = 320; x < 960; x++) {
            const index = (y * width + x) * 4;
            // The edge probes above cover silhouette motion. RGB readback is
            // sensitive to premultiplied colours on transparent ink edges.
            if (pixels[index + 3] < 220 || movingTorso[index + 3] < 220) continue;
            const colour = Math.abs(pixels[index] - movingTorso[index]) + Math.abs(pixels[index + 1] - movingTorso[index + 1]) +
              Math.abs(pixels[index + 2] - movingTorso[index + 2]);
            if (colour > 18) changedBody++;
          }
        }
        let collar = 100;
        for (let y = 410; y <= 590; y++) {
          let solid = 0;
          for (let x = 590; x < 690; x++) if (pixels[(y * width + x) * 4 + 3] >= 180) solid++;
          collar = Math.min(collar, solid);
        }
        return {x: centre.x - origin.x, y: centre.y - origin.y, changedBody, bodyEdgeTravel, collar,
          outsideAlpha: [0, width - 1, width * (canvas.height - 1), width * canvas.height - 1].map(index => pixels[index * 4 + 3])};
      });
      const eyeLevel = checkRoll ? eyeLine({}) : 0;
      const roll = checkRoll ? {
        turnLeft: eyeLine({turn: -.72}) - eyeLevel,
        turnRight: eyeLine({turn: .72}) - eyeLevel,
        tiltLeft: eyeLine({lean: -.34}) - eyeLevel,
        tiltRight: eyeLine({lean: .34}) - eyeLevel,
      } : null;
      return {motion, roll};
    }, Boolean(design || id === 'SEMI_REALISTIC'));
    const [left, right, up, down] = motion;
    expect(left.x).toBeLessThan(-2);
    expect(right.x).toBeGreaterThan(2);
    expect(up.y).toBeLessThan(-1);
    expect(down.y).toBeGreaterThan(1);
    if (roll) {
      expect(Math.abs(roll.turnLeft)).toBeLessThan(.085);
      expect(Math.abs(roll.turnRight)).toBeLessThan(.085);
      expect(roll.tiltLeft).toBeLessThan(-.10);
      expect(roll.tiltRight).toBeGreaterThan(.10);
      // The same tracked tilt should read more subtly in an ink portrait.
      if (design?.style === 'MANGA_INK') expect(roll.tiltRight).toBeLessThan(.21);
      if (design?.style === 'KAWAII_JAPANESE') expect(roll.tiltRight).toBeGreaterThan(.21);
    }
    for (const pose of motion) {
      expect(pose.changedBody).toBeLessThanOrEqual(80);
      expect(pose.bodyEdgeTravel).toBeLessThanOrEqual(1);
      expect(pose.collar).toBeGreaterThan(18);
      expect(pose.outsideAlpha).toEqual([0, 0, 0, 0]);
    }
  });
}

test('Facecast V2 swept neck seams stay on the tilted skull and collar at extreme proportions', async ({page}) => {
  await page.goto(facecast + '?tab=avatar');
  const joints = await page.evaluate(() => window.eval(`
    (() => {
      const original = context;
      const brush = document.createElement('canvas').getContext('2d');
      const gap=(point,anchor)=>Math.hypot(point.x-anchor[0],point.y-anchor[1]);
      let maximumError=0, minimumClearance=Infinity;
      try {
        context=brush;
        for (const style of Object.keys(studioAppearanceStyles)) for (const head of ['round',...Object.keys(studioSkullSockets)]) {
          for (const neckLength of [-100,0,100]) {
            const offset=-neckLength*.4;
            for (const turn of [-1,0,1]) for (const nod of [-1,0,1]) for (const lean of [-.5,0,.5]) {
              const pose={turn,nod,lean};
              const parts={head,neckLength};
              const rotation=studioHeadRotation(pose,style,parts);
              brush.resetTransform();
              applyModularHead(parts,pose,rotation);
              const skull=brush.getTransform();
              const joint=rotation.neckJoint;
              for (const neckWidth of [-100,100]) {
                const neck=59+neckWidth*.29;
                const upper=Math.min(neck*rotation.neckWidth,63);
                const collar=neck+3;
                const span=studioNeckSpan(rotation,offset,neck);
                maximumError=Math.max(maximumError,
                  gap(skull.transformPoint(new DOMPoint(0,joint)),span.top),
                  gap(skull.transformPoint(new DOMPoint(-upper,joint)),span.left),
                  gap(skull.transformPoint(new DOMPoint(upper,joint)),span.right),
                  gap(new DOMPoint(-collar,modularCollarJoint),span.bottomLeft),
                  gap(new DOMPoint(collar,modularCollarJoint),span.bottomRight));
                minimumClearance=Math.min(minimumClearance,modularCollarJoint-Math.max(span.left[1],span.right[1]));
              }
            }
          }
        }
      } finally { context=original; }
      return {maximumError,minimumClearance};
    })()
  `) as {maximumError: number; minimumClearance: number});
  expect(joints.maximumError).toBeLessThan(.001);
  // The widest, shortest animal neck can tuck close to the collar, but its
  // highest shoulder edge must still sit below both ends of the skull seam.
  expect(joints.minimumClearance).toBeGreaterThan(4);
});

test('Facecast V2 tracking separates matrix roll from projected eye slope', async ({page}) => {
  await page.goto(facecast + '?tab=tracking');
  const result = await page.evaluate(() => {
    type Point = {x: number; y: number};
    type Angles = {yaw: number; pitch: number; roll: number};
    const {headAngles} = window as unknown as Window & {
      headAngles(landmarks: Point[], matrix: {data: number[]} | null, width: number, height: number): Angles;
    };
    const landmarks: Point[] = [];
    landmarks[33] = {x: .3, y: .43};
    landmarks[263] = {x: .7, y: .51};
    const yaw = .55, pitch = .38, screenTilt = .24;

    function rotationMatrix(tilt: number) {
      const [cy, sy] = [Math.cos(yaw), Math.sin(yaw)];
      const [cp, sp] = [Math.cos(pitch), Math.sin(pitch)];
      // Camera Y is up, while positive screen tilt follows the downward pixel axis.
      const [cr, sr] = [Math.cos(-tilt), Math.sin(-tilt)];
      return [
        cy * cr + sy * sp * sr, -cy * sr + sy * sp * cr, sy * cp, 2,
        cp * sr, cp * cr, -sp, -3,
        -sy * cr + cy * sp * sr, sy * sr + cy * sp * cr, cy * cp, -35,
        0, 0, 0, 1,
      ];
    }
    const read = (data: number[] | null) => headAngles(landmarks, data ? {data} : null, 1280, 720);
    const rowMajor = rotationMatrix(screenTilt);
    const columnMajor = Array.from({length: 16}, (_, i) => rowMajor[(i % 4) * 4 + Math.floor(i / 4)]);
    return {
      yaw, pitch, screenTilt,
      level: read(rotationMatrix(0)),
      layouts: [read(rowMajor), read(columnMajor)],
      fallback: [read(null), read(Array<number>(16).fill(0))],
      landmarkRoll: Math.atan2(.08 * 720, .4 * 1280),
    };
  });

  expect(result.level.roll).toBeCloseTo(0, 5);
  for (const angles of result.layouts) {
    expect(angles.yaw).toBeCloseTo(result.yaw, 5);
    expect(angles.pitch).toBeCloseTo(result.pitch, 5);
    expect(angles.roll).toBeCloseTo(result.screenTilt, 5);
  }
  for (const angles of result.fallback) expect(angles.roll).toBeCloseTo(result.landmarkRoll, 5);
});

test('Facecast V2 OBS follows signed turns, nods and tilts from the camera relay', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'reduce'});
  let receiver: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws\/facecast\/v2\/tracking\?role=output$/, socket => {
    receiver = socket;
    socket.send(JSON.stringify({type: 'tracking_status', active: true}));
  });
  await page.exposeFunction('sendFacecastCameraPose', (turn: number, nod: number, lean: number, blink: number) => {
    receiver!.send(JSON.stringify({type: 'pose', pose: {turn, nod, eyes: [blink, blink], brows: [0, 0],
      jaw: 0, lean, smile: 0, pucker: 0, tongue: 0, duck: 0, face: true,
      pitch: nod / 4, handsEnabled: false, hands: []}}));
  });
  await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({json: {style: 'ANIME_LIVE2D'}}));
  const avatar = {v: 1, avatar: 'bundled-HANA', background: 'transparent', color: '#17232f', size: 88, mirror: false};
  await page.goto(facecast + '?view=output#' + new URLSearchParams({avatar: JSON.stringify(avatar)}));
  const canvas = page.locator('#facecast-canvas');
  await expect(canvas).toHaveAttribute('data-bundled-avatar', 'HANA');
  await expect.poll(() => Boolean(receiver)).toBe(true);

  function centre(turn: number, nod: number, lean = 0) {
    return canvas.evaluate(async (node, {turn, nod, lean}) => {
      const paint = (node as HTMLCanvasElement).getContext('2d')!;
      const width = 440, height = 190;
      const send = (window as unknown as Window & {sendFacecastCameraPose(turn: number, nod: number, lean: number, blink: number): Promise<void>})
        .sendFacecastCameraPose;
      async function capture(blink: number) {
        await send(turn, nod, lean, blink);
        for (let attempt = 0; attempt < 80; attempt++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          const pose = window.eval('renderedPose') as {turn: number; nod: number; lean: number; eyes: number[]};
          if (pose?.turn === turn && pose.nod === nod && pose.lean === lean && pose.eyes.every(value => value === blink)) {
            return paint.getImageData(420, 210, width, height).data;
          }
        }
        throw new Error('OBS did not draw the incoming Facecast camera pose.');
      }
      const open = await capture(0), closed = await capture(1);
      let horizontal = 0, vertical = 0, horizontalSquared = 0, cross = 0, total = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = (y * width + x) * 4;
          const change = Math.abs(closed[index] - open[index]) + Math.abs(closed[index + 1] - open[index + 1]) +
            Math.abs(closed[index + 2] - open[index + 2]);
          if (change < 36) continue;
          horizontal += x * change;
          vertical += y * change;
          horizontalSquared += x * x * change;
          cross += x * y * change;
          total += change;
        }
      }
      return {x: horizontal / total, y: vertical / total,
        eyeSlope: (cross - horizontal * vertical / total) / (horizontalSquared - horizontal ** 2 / total)};
    }, {turn, nod, lean});
  }

  await centre(0, 0);
  await expect(page.locator('#stage')).toHaveAttribute('data-tracking-relay', 'connected');
  const neutral = await centre(0, 0);
  expect((await centre(-1, 0)).x).toBeLessThan(neutral.x - 2);
  expect((await centre(1, 0)).x).toBeGreaterThan(neutral.x + 2);
  expect((await centre(0, -1)).y).toBeLessThan(neutral.y - 1);
  expect((await centre(0, 1)).y).toBeGreaterThan(neutral.y + 1);
  expect((await centre(0, 0, -.34)).eyeSlope).toBeLessThan(neutral.eyeSlope - .10);
  expect((await centre(0, 0, .34)).eyeSlope).toBeGreaterThan(neutral.eyeSlope + .10);
});
