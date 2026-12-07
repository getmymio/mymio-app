import { expect, test, type WebSocketRoute } from '@playwright/test';
import bundledCharacters from '../../live/facecast-v2/bundledCharacters.json';

const path = (process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live') + '/facecast-v2/index.html';
const rigIds = ['MANGA_INK', 'MANHWA_WEBTOON', 'CARTOON_EMOTE', 'SEMI_REALISTIC', 'STYLIZED_3D', 'CHIBI_PIXEL',
  ...bundledCharacters.map(({ id }) => id)];

test('every Facecast V2 bundled rig and designer style moves its eyes and each eyebrow', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({
    json: { style: route.request().method() === 'PUT' ? route.request().postDataJSON().style : 'ANIME_LIVE2D' },
  }));
  await page.goto(path + '?tab=avatar');
  await page.getByText('Expression preview', { exact: true }).click();
  await page.getByRole('combobox', { name: 'Expression', exact: true }).selectOption('Glance left');
  const results = await page.evaluate(async ({ rigs, studioModules }) => {
    type Pose = { gazeX?: number; gazeY?: number; brows?: [number, number] };
    const { appearancePresetsV2 } = await import(studioModules);
    const bridge = (window as unknown as { MymioFacecastV2: {
      useBundledAvatar(id: string): Promise<void>;
      applyStudioAppearance(design: object): Promise<void>;
      paintExpressionPreview(pose: Pose, canvas: HTMLCanvasElement): void;
    } }).MymioFacecastV2;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 400;
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const ctx = copy.getContext('2d', { willReadFrequently: true })!;
    function sample(pose: Pose) {
      bridge.paintExpressionPreview(pose, canvas);
      ctx.clearRect(0, 0, copy.width, copy.height);
      ctx.drawImage(canvas, 0, 0);
      return ctx.getImageData(0, 0, copy.width, 280).data;
    }
    function differences(first: Uint8ClampedArray, second: Uint8ClampedArray) {
      const sides = [0, 0];
      for (let i = 0; i < first.length; i += 4) {
        if (first[i + 3] < 140 || second[i + 3] < 140) continue;
        const change = Math.abs(first[i] - second[i]) + Math.abs(first[i + 1] - second[i + 1]) + Math.abs(first[i + 2] - second[i + 2]);
        if (change > 30) sides[Number((i / 4) % copy.width >= copy.width / 2)]++;
      }
      return sides;
    }
    function measure(id: string) {
      const neutral = sample({});
      return { id,
        horizontal: differences(sample({ gazeX: -1 }), sample({ gazeX: 1 })),
        vertical: differences(sample({ gazeY: -1 }), sample({ gazeY: 1 })),
        browLeft: differences(neutral, sample({ brows: [1, 0] })),
        browRight: differences(neutral, sample({ brows: [0, 1] })),
      };
    }
    const measured = [];
    for (const id of rigs) {
      await bridge.useBundledAvatar(id);
      measured.push(measure(id));
    }
    for (const style of Object.keys(appearancePresetsV2)) {
      await bridge.applyStudioAppearance({ ...appearancePresetsV2[style].female, style });
      measured.push(measure('Designer ' + style));
    }
    return measured;
  }, { rigs: rigIds, studioModules: (process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live') + '/facecast-v2/modules/appearancePresetsV2.js' });
  expect(results).toHaveLength(28);
  for (const result of results) {
    expect(Math.min(...result.horizontal), `${result.id} horizontal gaze`).toBeGreaterThan(4);
    expect(Math.min(...result.vertical), `${result.id} vertical gaze`).toBeGreaterThan(4);
    expect(result.browLeft[0], `${result.id} left eyebrow`).toBeGreaterThan(12);
    expect(result.browRight[1], `${result.id} right eyebrow`).toBeGreaterThan(12);
    expect(result.browLeft[1], `${result.id} opposite eyebrow should stay still`).toBeLessThan(result.browLeft[0] / 3);
    expect(result.browRight[0], `${result.id} opposite eyebrow should stay still`).toBeLessThan(result.browRight[1] / 3);
  }
});

test('Facecast keeps older OBS relays working and sends gaze and lip shapes to a capable relay', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let relay: WebSocketRoute | undefined;
  const sent: Record<string, unknown>[] = [];
  await page.routeWebSocket(/\/ws\/facecast\/v2\/tracking\?role=sender$/, socket => {
    relay = socket;
    socket.onMessage(message => { if (typeof message === 'string') sent.push(JSON.parse(message).pose); });
    socket.send(JSON.stringify({ type: 'tracking_status', active: true }));
  });
  await page.goto(path + '?tab=tracking');
  await page.getByText('Head, face and hands', { exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Track eye direction' })).toBeChecked();
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
  await page.evaluate(() => window.eval(`{
    settings.idle=0;
    current={ready:true,tracker:{},faceTime:performance.now(),measured:{head:{yaw:0,pitch:0,roll:0},eyes:[0,0],brows:[0,0]}};
    connectMotionLink('sender');
  }`));
  await expect.poll(() => Boolean(relay)).toBe(true);
  const send = () => page.evaluate(() => window.eval(`{
    gazeX=.71; gazeY=-.46; brows[0]=.85; brows[1]=-.16; mouthWide=.78; lipPress=.24;
    motionLink.nextFrame=0;
    sendMotionFrame(performance.now());
  }`));
  await send();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ brows: [.85, -.16] });
  expect(sent[0]).not.toHaveProperty('gazeX');
  expect(sent[0]).not.toHaveProperty('gazeY');
  expect(sent[0]).not.toHaveProperty('mouthWide');
  expect(sent[0]).not.toHaveProperty('lipPress');

  relay!.send(JSON.stringify({ type: 'tracking_status', active: true, gaze: true }));
  await expect.poll(() => page.evaluate(() => window.eval('motionLink.gaze'))).toBe(true);
  await send();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ gazeX: .71, gazeY: -.46, brows: [.85, -.16] });
  expect(sent[1]).not.toHaveProperty('mouthWide');

  relay!.send(JSON.stringify({ type: 'tracking_status', active: true, gaze: true, mouth: true }));
  await expect.poll(() => page.evaluate(() => window.eval('motionLink.mouth'))).toBe(true);
  await send();
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[2]).toMatchObject({ gazeX: .71, gazeY: -.46, mouthWide: .78, lipPress: .24 });
});

test('uploaded eye and eyebrow artwork follows V2 pose channels', async ({ page }) => {
  await page.goto(path + '?tab=avatar');
  await page.getByRole('button', { name: 'Use PNG layers', exact: true }).click();
  await page.getByText('Eyebrow layer', { exact: true }).click();
  const layers = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d')!;
    function ellipse(x: number, y: number, w: number, h: number, colour: string) {
      ctx.fillStyle = colour;
      ctx.beginPath();
      ctx.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    function png() {
      const result = canvas.toDataURL().split(',')[1];
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return result;
    }
    ellipse(128, 110, 104, 105, '#db956a');
    const base = png();
    for (const x of [80, 176]) {
      ellipse(x, 100, 32, 18, '#ffffff');
      ellipse(x, 100, 13, 14, '#204162');
    }
    const eyes = png();
    for (const x of [80, 176]) ellipse(x, 65, 25, 5, '#432421');
    return { base, eyes, brows: png() };
  });
  for (const [label, field, status] of [
    ['Base PNG', 'base', 'Loaded Base.'], ['Eyes open PNG', 'eyes', 'Loaded Eyes open.'],
    ['Eyebrows PNG', 'brows', 'Loaded Eyebrows.'],
  ] as const) {
    await page.getByLabel(label, { exact: true }).setInputFiles({ name: `${field}.png`, mimeType: 'image/png', buffer: Buffer.from(layers[field], 'base64') });
    await expect(page.locator('#layer-status')).toHaveText(status);
  }
  await page.getByText('Expression preview', { exact: true }).click();
  const preview = page.getByRole('img', { name: 'Private expression preview' });
  const menu = page.getByRole('combobox', { name: 'Expression', exact: true });
  const frame = () => preview.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
  const frames = new Set<string>();
  for (const label of ['Glance left', 'Glance right', 'Raise left eyebrow', 'Raise right eyebrow']) {
    await menu.selectOption(label);
    frames.add(await frame());
  }
  expect(frames.size).toBe(4);
});
