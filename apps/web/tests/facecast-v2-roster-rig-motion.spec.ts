import { expect, test, type Page } from '@playwright/test';
import { appearancePresetsV2, type AppearanceDesignV2 } from '../../live/facecast-v2/appearancePresetsV2';
import appearanceOptions from '../../live/facecast-v2/appearanceStyleOptionsV2.json';
import { styleRegistryV2 } from '../../live/facecast-v2/styleRegistryV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';

type Avatar = { id: string; design?: AppearanceDesignV2 };
type Pose = { turn?: number; nod?: number; lean?: number; eyes?: [number, number] };

interface FacecastPreview {
  getBundledAvatarIds(): readonly string[];
  applyStudioAppearance(design: AppearanceDesignV2, id: string): Promise<void>;
  useBundledAvatar(id: string): Promise<void>;
  paintExpressionPreview(pose: Pose, canvas: HTMLCanvasElement): void;
}

async function inspectRoster(page: Page, avatars: Avatar[] | null) {
  await page.route('**/api/facecast/v2/effects-style', route => route.fulfill({
    json: { style: route.request().method() === 'PUT' ? route.request().postDataJSON().style : 'ANIME_LIVE2D' },
  }));
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  await expect(page.getByRole('region', { name: 'Avatar art styles' })).toBeVisible();

  return page.evaluate(async avatars => {
    const bridge = (window as unknown as Window & { MymioFacecastV2: FacecastPreview }).MymioFacecastV2;
    const roster: Avatar[] = avatars ?? bridge.getBundledAvatarIds().map(id => ({ id }));
    const canvas = document.createElement('canvas');
    const width = canvas.width = 640, height = canvas.height = 360;
    const brush = canvas.getContext('2d', { willReadFrequently: true })!;
    const core = new Uint8Array(width * height);
    const queue = new Uint32Array(core.length);
    const poses: Pose[] = [
      { turn: .9, nod: .8, lean: -.40 }, { turn: .9, nod: .8, lean: .40 },
      { turn: -.9, nod: -.8, lean: -.40 }, { turn: -.9, nod: -.8, lean: .40 },
      { turn: .9, nod: -.8, lean: -.40 }, { turn: -.9, nod: .8, lean: .40 },
    ];

    function sample(pose: Pose) {
      bridge.paintExpressionPreview(pose, canvas);
      return brush.getImageData(0, 0, width, height).data;
    }

    function shoulderRow(frame: Uint8ClampedArray) {
      for (let y = Math.floor(height * .95); y > height * .6; y--) {
        if (frame[(y * width + width / 2) * 4 + 3] < 180) continue;
        let span = 0;
        for (let x = width / 2 - 35; x <= width / 2 + 35; x++) {
          if (frame[(y * width + x) * 4 + 3] >= 180) span++;
        }
        if (span > 46) return y - 8;
      }
      throw new Error('Could not find the centre of the torso.');
    }

    function connectToTorso(frame: Uint8ClampedArray, shoulder: number) {
      core.fill(0);
      let tail = 0;
      function visit(pixel: number) {
        if (core[pixel] || frame[pixel * 4 + 3] < 128) return;
        core[pixel] = 1;
        queue[tail++] = pixel;
      }
      visit(shoulder * width + width / 2);
      for (let cursor = 0; cursor < tail; cursor++) {
        const pixel = queue[cursor], x = pixel % width;
        if (x) visit(pixel - 1);
        if (x < width - 1) visit(pixel + 1);
        if (pixel >= width) visit(pixel - width);
        if (pixel < core.length - width) visit(pixel + width);
      }
    }

    function eye(pose: Pose, open: Uint8ClampedArray, eyes: [number, number]) {
      const blink = sample({ ...pose, eyes });
      let horizontal = 0, vertical = 0, total = 0, attached = 0;
      for (let y = 10; y < height * .65; y++) {
        for (let x = width * .2; x < width * .8; x++) {
          const pixel = y * width + x, index = pixel * 4;
          if (open[index + 3] < 128) continue;
          // Difference between the open eye and a single blink isolates the
          // live eye pixels from the head, clothing and the other eye.
          const difference = Math.abs(open[index] - blink[index]) + Math.abs(open[index + 1] - blink[index + 1]) +
            Math.abs(open[index + 2] - blink[index + 2]);
          if (difference < 30) continue;
          horizontal += x * difference;
          vertical += y * difference;
          total += difference;
          if (core[pixel]) attached += difference;
        }
      }
      return { x: horizontal / total, y: vertical / total, total, attached: attached / total };
    }

    function measure(pose: Pose, shoulder: number, frame = sample(pose)) {
      connectToTorso(frame, shoulder);
      const a = eye(pose, frame, [1, 0]), b = eye(pose, frame, [0, 1]);
      const [left, right] = a.x <= b.x ? [a, b] : [b, a];
      const headX = (left.x + right.x) / 2;
      const headY = Math.ceil((left.y + right.y) / 2);
      let collar = 55;
      // Check for a continuous, opaque core through the neck while leaving
      // room for the head and collar to have different horizontal anchors.
      for (let y = headY + 12; y <= shoulder; y++) {
        const progress = (y - headY) / (shoulder - headY);
        const x = Math.round(headX + (width / 2 - headX) * progress);
        let span = 0;
        for (let offset = -27; offset <= 27; offset++) span += core[y * width + x + offset];
        collar = Math.min(collar, span);
      }
      return { eyes: [a, b], separation: right.x - left.x, collar, tilt: Math.atan2(right.y - left.y, right.x - left.x) };
    }

    const result = [];
    for (const { id, design } of roster) {
      if (design) await bridge.applyStudioAppearance(design, 'motion-' + id);
      else await bridge.useBundledAvatar(id);
      const frame = sample({});
      const shoulder = shoulderRow(frame);
      result.push({ id, neutral: measure({}, shoulder, frame), moves: poses.map(pose => measure(pose, shoulder)) });
    }
    return result;
  }, avatars);
}

const starters = styleRegistryV2.flatMap(({ id: style }) =>
  Object.values(appearancePresetsV2[style]).map(design => ({
    id: `${style.toLowerCase()}-${design.parts.body}`,
    design: { ...design, style },
  })));
const outfits = starters.map(({ id, design }) => {
  const options = appearanceOptions[design.style];
  const palette = options.palettes[0];
  return {
    id: id + '-outfit',
    design: {
      ...design,
      parts: { ...design.parts, clothes: design.parts.clothes === 'track-jacket' ? 'suit' : 'track-jacket' },
      colors: { ...design.colors, secondary: palette.outfit, accent: palette.trim },
      art: { finish: options.finishes[1].id, pattern: options.patterns[1].id },
    },
  };
});
const rosters = [
  { label: 'V2 designer starting avatars', avatars: starters },
  { label: 'illustrated V2 avatars', avatars: null },
  { label: 'V2 designer avatars with custom outfits', avatars: outfits },
] as const;

for (const { label, avatars } of rosters) {
  test(`all ${label} keep their collars attached and both eyes visible during combined head motion`, async ({ page }) => {
    test.setTimeout(90_000);
    const portraits = await inspectRoster(page, avatars ? [...avatars] : null);
    expect(portraits).toHaveLength(avatars?.length ?? 18);
    for (const { id, neutral, moves } of portraits) {
      expect.soft(neutral.collar, `${id} neutral collar`).toBeGreaterThan(10);
      for (const [index, pose] of moves.entries()) {
        const label = `${id} pose ${index + 1}`;
        expect.soft(pose.collar, `${label} connected collar span`).toBeGreaterThan(Math.max(8, neutral.collar * .34));
        expect.soft(pose.separation, `${label} eye spacing`).toBeGreaterThan(neutral.separation * .45);
        for (const [side, eye] of pose.eyes.entries()) {
          expect.soft(eye.total, `${label} eye ${side + 1} can blink`).toBeGreaterThan(neutral.eyes[side].total * .14);
          expect.soft(eye.attached, `${label} eye ${side + 1} connects to torso`).toBeGreaterThan(.84);
        }
      }
      expect.soft(moves[1].tilt - moves[0].tilt, `${id} downward tilt range`).toBeGreaterThan(.055);
      expect.soft(moves[3].tilt - moves[2].tilt, `${id} upward tilt range`).toBeGreaterThan(.055);
    }
  });
}
