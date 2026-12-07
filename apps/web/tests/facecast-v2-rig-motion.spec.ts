import {expect, test, type Page} from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';

test('bundled ink rig renders partial blinks and coarticulation without moving the other eye', async ({page}) => {
  await page.addInitScript(() => {
    localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({art: 'bundled-MANGA_INK', idle: 0}));
  });
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'MANGA_INK');
  const comparisons = await page.evaluate(() => {
    type Pose = {eyes?: number[]; jaw?: number; smile?: number; pucker?: number};
    const bridge = (window as Window & {MymioFacecastV2?: {
      paintExpressionPreview(pose: Pose, canvas: HTMLCanvasElement): void;
    }}).MymioFacecastV2!;
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const brush = canvas.getContext('2d', {willReadFrequently: true})!;
    function sample(pose: Pose) {
      bridge.paintExpressionPreview(pose, canvas);
      return [brush.getImageData(468, 255, 172, 70).data, brush.getImageData(640, 255, 172, 70).data,
        brush.getImageData(550, 400, 180, 112).data];
    }
    function difference(before: Uint8ClampedArray, after: Uint8ClampedArray) {
      let pixels = 0;
      for (let i = 0; i < before.length; i += 4) {
        if (Math.abs(before[i] - after[i]) > 4) pixels++;
      }
      return pixels;
    }
    // Warm the canvas once before comparing pixels. Chrome may switch the
    // initial accelerated draw to a readback surface after the first sample.
    sample({});
    const still = sample({});
    const leftPartial = sample({eyes: [.42, 0]});
    const left = sample({eyes: [1, 0]});
    const right = sample({eyes: [0, 1]});
    const jawLo = sample({jaw: .13});
    const jawHi = sample({jaw: .42});
    const grin = sample({smile: .84, jaw: .42});
    const wideJaw = sample({jaw: .82});
    const openFrown = sample({smile: -.90, jaw: .82});
    const round = sample({pucker: .85, jaw: .42});
    const subtleRound = sample({pucker: .30, jaw: .42});
    const roundedGrin = sample({smile: .90, pucker: .30, jaw: .42});
    const frown = sample({smile: -.82});
    return {
      partialLeft: difference(still[0], leftPartial[0]), partialRight: difference(still[1], leftPartial[1]),
      closedAfterPartial: difference(leftPartial[0], left[0]), leftWinkRight: difference(still[1], left[1]),
      rightWinkLeft: difference(still[0], right[0]), rightWinkRight: difference(still[1], right[1]),
      halfOpen: difference(still[2], jawLo[2]), moreOpen: difference(jawLo[2], jawHi[2]),
      smilingSpeech: difference(jawHi[2], grin[2]), rounding: difference(jawHi[2], round[2]),
      frown: difference(still[2], frown[2]), openFrown: difference(wideJaw[2], openFrown[2]),
      roundedGrin: difference(subtleRound[2], roundedGrin[2]),
    };
  });
  expect(comparisons.partialRight).toBe(0);
  expect(comparisons.leftWinkRight).toBe(0);
  expect(comparisons.rightWinkLeft).toBe(0);
  for (const motion of [comparisons.partialLeft, comparisons.closedAfterPartial, comparisons.rightWinkRight,
    comparisons.halfOpen, comparisons.moreOpen, comparisons.smilingSpeech, comparisons.rounding, comparisons.frown,
    comparisons.openFrown, comparisons.roundedGrin]) {
    expect(motion).toBeGreaterThan(20);
  }
});

for (const avatar of ['MANGA_INK', 'SEMI_REALISTIC', 'HANA', 'REN', 'MOCHI', 'KOMUGI', 'YUZU', 'MAME', 'BORI', 'DALKOM',
  'MANHWA_WEBTOON', 'YUNA', 'STYLIZED_3D', 'NORI', 'CHIBI_PIXEL', 'ODI', 'CARTOON_EMOTE', 'BASIL']) {
  test(avatar + ' loads its separate brow and frown artwork', async ({page}) => {
    await page.addInitScript(id => {
      localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({art: 'bundled-' + id, idle: 0}));
    }, avatar);
    const loaded = new Set<string>();
    page.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (response.ok() && path.includes('/art/avatars/' + avatar + '/')) loaded.add(path.split('/').at(-1)!);
    });
    await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
    await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', avatar);
    expect(loaded.has('brows.png')).toBe(true);
    expect(loaded.has('mouthFrown.png')).toBe(true);
  });
}

for (const avatar of ['CHIBI_PIXEL', 'ODI']) {
  test(avatar + ' preserves a sharp pixel grid through head movement', async ({page}) => {
    await page.addInitScript(id => {
      localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({art: 'bundled-' + id, idle: 0}));
    }, avatar);
    await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
    await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', avatar);
    const samples = await page.evaluate(() => {
      type Pose = {turn?: number; nod?: number; lean?: number; eyes?: [number, number]};
      const bridge = (window as unknown as Window & {MymioFacecastV2: {
        paintExpressionPreview(pose: Pose, target: HTMLCanvasElement): void;
      }}).MymioFacecastV2;
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const brush = canvas.getContext('2d', {willReadFrequently: true})!;
      const poses: Pose[] = [{}, {turn: .8, nod: .55, lean: -.21, eyes: [1, 0]}];
      const cellSize = 5;
      return poses.map(pose => {
        bridge.paintExpressionPreview(pose, canvas);
        const pixels = brush.getImageData(0, 0, canvas.width, canvas.height).data;
        let opaqueCells = 0, brokenCells = 0;
        for (let y = 0; y < canvas.height; y += cellSize) {
          for (let x = 0; x < canvas.width; x += cellSize) {
            const origin = (y * canvas.width + x) * 4;
            if (pixels[origin + 3] === 255) opaqueCells++;
            let uniform = true;
            for (let row = 0; row < cellSize && uniform; row++) {
              for (let column = 0; column < cellSize && uniform; column++) {
                const index = origin + (row * canvas.width + column) * 4;
                uniform = pixels[index] === pixels[origin] && pixels[index + 1] === pixels[origin + 1] &&
                  pixels[index + 2] === pixels[origin + 2] && pixels[index + 3] === pixels[origin + 3];
              }
            }
            if (!uniform) brokenCells++;
          }
        }
        return {opaqueCells, brokenCells};
      });
    });
    for (const pose of samples) {
      expect(pose.opaqueCells).toBeGreaterThan(1_000);
      expect(pose.brokenCells).toBe(0);
    }
  });
}

test('bundled collar meshes keep their orientation through combined head motion', async ({page}) => {
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  const results = await page.evaluate(() => window.eval(`Object.entries(bundledNeckBand).map(([rig, band]) => {
    const span = 674, pivotY = span * .16;
    const cellWidth = span * (band[3] - band[2]) / 2048;
    const cellHeight = span * (band[1] - band[0]) / 4096;
    const cellArea = cellWidth * cellHeight;
    const area = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    let minimum = Infinity;
    for (const turn of [-1, -.4, 0, .4, 1]) {
      for (const nod of [-1, -.5, 0, .5, 1]) {
        for (const lean of [-.5, -.3, 0, .3, .5]) {
          for (const breath of [-1, 0, 1]) {
            const pose = {turn, nod, lean, bodyIdle: breath};
            const matrix = bundledHeadMatrix(pose, span, span, rig);
            const rows = bundledNeckRows(span, span, 0, pivotY, band, matrix, bundledBodyIdle(rig, pose));
            for (let i = 1; i < rows.length; i++) {
              const [upper, lower] = [rows[i - 1], rows[i]];
              for (let j = 0; j < 2; j++) {
                minimum = Math.min(minimum, area(upper[j], upper[j + 1], lower[j]) / cellArea,
                  area(lower[j + 1], lower[j], upper[j + 1]) / cellArea);
              }
            }
          }
        }
      }
    }
    return {rig, minimum};
  })`) as {rig: string; minimum: number}[]);
  expect(results).toHaveLength(18);
  for (const {rig, minimum} of results) expect(minimum, rig).toBeGreaterThan(.12);
});

const portraitRigs = [
  ['MANGA_INK', [650, 760]], ['SEMI_REALISTIC', [605, 715]],
] as const;

for (const [style, neckBand] of portraitRigs) {
  test(`${style} limits head travel and keeps its collar attached`, async ({page}) => {
    await page.addInitScript(style => {
      localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({art: 'bundled-' + style, idle: 0}));
    }, style);
    await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
    await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', style);
    const movement = await page.evaluate(neckBand => {
      type Pose = {turn?: number; nod?: number; lean?: number};
      const bridge = (window as Window & {MymioFacecastV2?: {
        paintExpressionPreview(pose: Pose, canvas: HTMLCanvasElement): void;
      }}).MymioFacecastV2!;
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const brush = canvas.getContext('2d', {willReadFrequently: true})!;
      function sample(pose: Pose) {
        bridge.paintExpressionPreview(pose, canvas);
        return brush.getImageData(0, 0, 1280, 720).data;
      }
      function headCentre(frame: Uint8ClampedArray) {
        let total = 0, horizontal = 0, vertical = 0;
        for (let y = 20; y < 350; y++) {
          for (let x = 300; x < 980; x++) {
            const alpha = frame[(y * 1280 + x) * 4 + 3];
            horizontal += x * alpha;
            vertical += y * alpha;
            total += alpha;
          }
        }
        return {x: horizontal / total, y: vertical / total};
      }
      const poses = [{turn: 1, nod: 1, lean: .37}, {turn: -1, nod: -1, lean: -.37},
        {turn: .8, nod: -1, lean: -.37}, {turn: -.8, nod: 1, lean: .37}];
      // Warm both paths so comparisons use the same canvas readback mode.
      for (let pass = 0; pass < 4; pass++) {
        sample({});
        sample(poses[0]);
      }
      const original = sample({});
      const left = headCentre(sample({turn: -1}));
      const right = headCentre(sample({turn: 1}));
      const up = headCentre(sample({nod: -1}));
      const down = headCentre(sample({nod: 1}));
      const [first, last] = neckBand.map(row => Math.floor(360 + (row/1024 - .5) * 674 * 1.46));
      const frames = poses.map(pose => {
        const frame = sample(pose);
        let neck = 30, shoulders = 0, head = 0;
        for (let y = first; y <= last; y++) {
          let current = 0;
          for (let x = 625; x < 655; x++) if (frame[(y*1280+x)*4+3] > 230) current++;
          neck = Math.min(neck, current);
        }
        for (let y = 20; y < 360; y++) {
          for (let x = 360; x < 920; x++) if (Math.abs(frame[(y*1280+x)*4] - original[(y*1280+x)*4]) > 4) head++;
        }
        for (let y = 670; y < 710; y++) {
          for (let x = 290; x < 990; x++) if (Math.abs(frame[(y*1280+x)*4] - original[(y*1280+x)*4]) > 4) shoulders++;
        }
        return {neck, shoulders, head};
      });
      return {frames, horizontal: right.x - left.x, vertical: down.y - up.y};
    }, neckBand);
    expect(movement.horizontal).toBeGreaterThan(24);
    expect(movement.horizontal).toBeLessThan(95);
    expect(movement.vertical).toBeGreaterThan(5);
    expect(movement.vertical).toBeLessThan(42);
    for (const pose of movement.frames) {
      expect(pose.neck).toBeGreaterThanOrEqual(28);
      expect(pose.shoulders).toBe(0);
      expect(pose.head).toBeGreaterThan(100);
    }
  });
}

function measureIdle(page: Page, intervals: number[]) {
  return page.locator('#facecast-canvas').evaluate(async (node, intervals) => {
    const paint = (node as HTMLCanvasElement).getContext('2d')!;
    const bodyWidth = 724, bodyHeight = 160;
    const capture = () => [paint.getImageData(410, 215, 460, 170).data, paint.getImageData(278, 490, bodyWidth, bodyHeight).data];
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    function changes(before: Uint8ClampedArray, after: Uint8ClampedArray) {
      let changed = 0;
      for (let index = 0; index < before.length; index += 4) {
        const rgb = Math.abs(before[index] - after[index]) + Math.abs(before[index + 1] - after[index + 1]) +
          Math.abs(before[index + 2] - after[index + 2]);
        if (rgb > 18 || Math.abs(before[index + 3] - after[index + 3]) > 8) changed++;
      }
      return changed;
    }
    function edgeTravel(before: Uint8ClampedArray, after: Uint8ClampedArray) {
      let travel = 0;
      function bounds(frame: Uint8ClampedArray, row: number) {
        const opaque = (x: number) => frame[(row * bodyWidth + x) * 4 + 3] >= 180;
        let left = 0, right = bodyWidth - 1;
        while (left < bodyWidth && !opaque(left)) left++;
        while (right >= left && !opaque(right)) right--;
        return [left, right];
      }
      for (let y = 12; y < bodyHeight - 12; y += 6) {
        const [left, right] = bounds(before, y);
        const [nextLeft, nextRight] = bounds(after, y);
        if (right <= left || nextRight <= nextLeft) continue;
        travel = Math.max(travel, Math.abs(nextLeft - left), Math.abs(nextRight - right));
      }
      return travel;
    }
    await wait(75);
    // Avoid comparing an initial accelerated image with a reused readback surface.
    capture();
    capture();
    const initial = capture();
    const samples = [];
    for (const interval of intervals) {
      await wait(interval);
      const [face, shoulders] = capture();
      samples.push({face: changes(initial[0], face), shoulders: changes(initial[1], shoulders),
        edgeTravel: edgeTravel(initial[1], shoulders)});
    }
    return samples;
  }, intervals);
}

for (const [rig, effectStyle, output] of [['MANGA_INK', 'MANGA_INK', false], ['SEMI_REALISTIC', 'SEMI_REALISTIC', true]] as const) {
  test(`${rig} idles below the head and pauses for reduced motion${output ? ' in OBS output' : ''}`, async ({page}) => {
    await page.emulateMedia({reducedMotion: 'no-preference'});
    await page.addInitScript(({rig, effectStyle}) => {
      localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({art: 'bundled-' + rig, idle: 0}));
      localStorage.setItem('mymio.facecast.effect-style.v2', effectStyle);
      localStorage.setItem('mymio.facecast.companion.v2', JSON.stringify({pace: 'off'}));
    }, {rig, effectStyle});
    await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({json: {style: effectStyle}}));
    const snapshot = {v: 1, avatar: 'bundled-' + rig, background: 'transparent', color: '#17232f', size: 88, mirror: false};
    const route = output ? '?view=output#' + new URLSearchParams({avatar: JSON.stringify(snapshot)}) : '?tab=avatar';
    await page.goto(prefix + '/facecast-v2/index.html' + route);
    await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', rig);
    const ordinary = await measureIdle(page, [850, 1100]);
    const bodyChange = Math.max(...ordinary.map(sample => sample.shoulders));
    expect(bodyChange).toBeGreaterThan(20);
    // Fine Manga screentone changes intensity across many pixels during even
    // a subpixel shift. Measure the silhouette to bound the actual movement.
    expect(Math.max(...ordinary.map(sample => sample.edgeTravel))).toBeLessThanOrEqual(9);
    expect(ordinary.map(sample => sample.face)).toEqual([0, 0]);
    await page.emulateMedia({reducedMotion: 'reduce'});
    expect(await measureIdle(page, [850])).toEqual([{face: 0, shoulders: 0, edgeTravel: 0}]);
  });
}
