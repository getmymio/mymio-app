import {test, expect, type Page} from '@playwright/test';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import ts from 'typescript';
import {sampleSceneTrack, trackScene, type SceneTrackPoint} from '../src/lib/studio-scene-track';

if (process.env.PLAYWRIGHT_CHANNEL) test.use({channel: process.env.PLAYWRIGHT_CHANNEL});

test('seek interpolates face controls in source time and hides an effect at a gap', () => {
  const points: SceneTrackPoint[] = [
    {time: 41, x: .5, y: .3, confidence: 1, leftEye: [.4, .25], open: 0},
    {time: 41.1, x: .6, y: .4, confidence: .8, leftEye: [.5, .3], open: 1},
    {time: 41.2, x: .6, y: .4, confidence: 0},
    {time: 41.3, x: .7, y: .4, confidence: .7},
    {time: 49, x: .8, y: .4, confidence: .9},
  ];
  const p = sampleSceneTrack(points, 41.05)!;
  expect(p.x).toBeCloseTo(.55);
  expect(p.leftEye?.[1]).toBeCloseTo(.275);
  expect(p.open).toBeCloseTo(.5);
  expect(p.confidence).toBe(.8);
  expect(sampleSceneTrack(points, 41.3)).toEqual(points[3]);
  for (const time of [40, 41.15, 41.2, 41.25, 43, 50, NaN]) expect(sampleSceneTrack(points, time)).toBeNull();
  expect(sampleSceneTrack([], 0)).toBeNull();
});

test('invalid durations, points and cancellation stop before decoding or loading the model', async () => {
  const controller = new AbortController();
  const track = (end: number, x = .1) => trackScene({} as HTMLVideoElement, {
    kind: 'face', start: 1, end, x, y: .5, signal: controller.signal, progress: () => {},
  });
  await expect(track(1)).rejects.toThrow(/two minutes/);
  await expect(track(122)).rejects.toThrow(/two minutes/);
  await expect(track(4, 1.5)).rejects.toThrow(/inside/);
  controller.abort();
  await expect(track(4)).rejects.toBe(controller.signal.reason);
});

const origin = 'http://127.0.0.1:18245';
const portrait = resolve(__dirname, '../../../.venv/Lib/site-packages/matplotlib/mpl-data/sample_data/grace_hopper.jpg');
const assets = resolve(__dirname, '../../studio/public/scene-track');
type Helpers = typeof import('../src/lib/studio-scene-track') & typeof import('../src/lib/studio-demo-export');

test('all offline models and runtime files match the release manifest', () => {
  const manifest = JSON.parse(readFileSync(resolve(assets,'assets.json'),'utf8'));
  expect(existsSync(resolve(assets,manifest.license))).toBe(true);
  expect(manifest.files).toHaveLength(5);
  for (const {name,sha256} of manifest.files) {
    expect(createHash('sha256').update(readFileSync(resolve(assets,name))).digest('hex')).toBe(sha256);
  }
});

async function openHarness(page: Page) {
  const requests: string[] = [];
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    requests.push(url.href);
    if (url.origin !== origin) return route.abort();
    if (path === '/') return route.fulfill({contentType: 'text/html', body:
      '<script type="importmap">{"imports":{"mediabunny":"/encoder"}}</script>' +
      '<script type="module">import * as tracks from "./studio-scene-track";' +
      'import {renderDemo} from "./studio-demo-export"; window.tracking={...tracks,renderDemo};</script>'});
    if (path === '/encoder') return route.fulfill({contentType: 'text/javascript',
      path: resolve(dirname(require.resolve('mediabunny')), 'mediabunny.min.mjs')});
    if (path === '/portrait.jpg') return route.fulfill({path: portrait});
    if (path.startsWith('/studio/scene-track/')) return route.fulfill({path: resolve(assets, path.split('/').at(-1)!)});
    if (!['/studio-scene-track', '/studio-demo-export', '/studio-demo-click-audio', '/studio-demo-mouse', '/studio-demo'].includes(path)) return route.abort();
    const source = readFileSync(resolve(__dirname, '../src/lib', path.slice(1) + '.ts'), 'utf8');
    const script = ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}});
    return route.fulfill({contentType:'text/javascript', body:script.outputText});
  });
  await page.goto(origin);
  return requests;
}

test('point tracking follows a moving label, stops at a hard cut and leaves the playhead alone', async ({page}) => {
  const requests = await openHarness(page);
  const result = await page.evaluate(async () => {
    const {renderDemo, trackScene, sampleSceneTrack} = (window as typeof window & {tracking: Helpers}).tracking;
    const {signal} = new AbortController();
    const clip = await renderDemo({width: 320, height: 180, duration: 2, signal, audio: null, volume: 1,
      progress: () => {}, draw: (ctx, t) => {
        ctx.fillStyle = t >= 1.5 ? '#edf6e9' : '#0d322a';
        ctx.fillRect(0, 0, 320, 180);
        const x = Math.round(48 + 64 * t);
        ctx.fillStyle = '#fff';
        ctx.fillRect(x, 90, 34, 15);
        ctx.fillStyle = '#030303';
        ctx.fillRect(x + 4, 94, 6, 6);
      }});
    const v = document.createElement('video');
    const url = URL.createObjectURL(clip);
    v.src = url;
    const fractions: number[] = [];
    try {
      const options = {start: .25, end: 2, kind: 'point' as const, x: .2, y: .5, signal,
        progress: (f: number) => fractions.push(f)};
      const points = await trackScene(v, options);
      const corrected = await trackScene(v, {...options, anchorTime: 1, prior: points, x:.35, y:.5, progress:()=>{}});
      const prefix = (track: typeof points) => track.filter(p => p.time < 1);
      let missing = '', cancelled = false;
      try { await trackScene(v, {...options, x:.95, y:.05, progress: () => {}}); }
      catch (error) { missing = (error as Error).message; }
      const controller = new AbortController();
      try { await trackScene(v, {...options, signal: controller.signal, progress: f => {if(f>0)controller.abort();}}); }
      catch (error) { cancelled = error === controller.signal.reason; }
      return {begin: points[0], mid: sampleSceneTrack(points, 1), post: sampleSceneTrack(points, 1.7),
        kept: JSON.stringify(prefix(points)) === JSON.stringify(prefix(corrected)),
        anchors: corrected.filter(p => p.anchor).map(p => p.time),
        position: v.currentTime, fractions, missing, cancelled};
    } finally { URL.revokeObjectURL(url); }
  });
  expect(result.begin.time).toBe(.25);
  expect(result.mid?.x).toBeCloseTo(.35, 1);
  expect(result.mid?.y).toBeCloseTo(.5, 2);
  expect(result.post).toBeNull();
  expect(result.position).toBe(0);
  expect(result.kept).toBe(true);
  expect(result.anchors).toEqual([.25, 1]);
  expect(result.fractions[0]).toBe(0);
  expect(result.fractions.at(-1)).toBe(1);
  expect(result.missing).toMatch(/visible detail/);
  expect(result.cancelled).toBe(true);
  expect(requests.some(url => /\.wasm|\.task/.test(url))).toBe(false);
});

test('bundled landmark worker runs offline and rejects footage without a face', async ({page}) => {
  const requests = await openHarness(page);
  const message = await page.evaluate(async () => {
    const {renderDemo, trackScene} = (window as typeof window & {tracking: Helpers}).tracking;
    const {signal} = new AbortController();
    const clip = await renderDemo({width: 320, height: 180, duration: .3, signal, audio: null, volume: 1,
      progress: () => {}, draw: ctx => { ctx.fillStyle='#303030';ctx.fillRect(0,0,320,180); }});
    const v = document.createElement('video');
    const url = URL.createObjectURL(clip);
    v.src = url;
    try {
      await trackScene(v, {start:0, end:.3, kind:'face', x:.5,y:.5,signal,progress:()=>{}});
      return '';
    } catch (error) { return (error as Error).message; }
    finally { URL.revokeObjectURL(url); }
  });
  expect(message).toMatch(/clear face/);
  expect(requests.some(url => url.endsWith('face_landmarker.task'))).toBe(true);
  expect(requests.some(url => url.endsWith('.wasm'))).toBe(true);
  expect(requests.filter(url => !url.startsWith(origin + '/') && !url.startsWith('blob:'))).toEqual([]);
});

test('face, eyes and lips follow a real portrait on decoded frames', async ({page}) => {
  test.skip(!existsSync(portrait), 'Needs the optional local Matplotlib sample portrait.');
  await openHarness(page);
  const points = await page.evaluate(async () => {
    const {renderDemo, trackScene} = (window as typeof window & {tracking: Helpers}).tracking;
    const {signal} = new AbortController();
    const photo = new Image();
    photo.src = '/portrait.jpg';
    await photo.decode();
    const clip = await renderDemo({width: 640, height: 400, duration: 1, signal, audio:null,volume:1,
      progress:()=>{}, draw:(ctx,t)=>{ctx.drawImage(photo,40+t*120,0,340,400);}});
    const v = document.createElement('video');
    const url = URL.createObjectURL(clip);
    v.src = url;
    try { return await trackScene(v, {start:0,end:1,kind:'face',x:.33,y:.4,signal,progress:()=>{}}); }
    finally { URL.revokeObjectURL(url); }
  });
  expect(points.length).toBeGreaterThan(10);
  for (const point of points) {
    expect(point.confidence).toBeGreaterThan(.5);
    expect(point.leftEye![0]).toBeLessThan(point.rightEye![0]);
    expect(point.mouth![1]).toBeGreaterThan(point.leftEye![1]);
    expect(point.leftBrow![1]).toBeLessThan(point.leftEye![1]);
    expect(point.open!).toBeGreaterThanOrEqual(0);
  }
  expect(points.at(-1)!.mouth![0] - points[0].mouth![0]).toBeGreaterThan(.12);
});

test('offline presenter matte preserves a foreground, clears the room and releases the model', async ({page}) => {
  test.skip(!existsSync(portrait), 'Needs the optional local Matplotlib sample portrait.');
  const requests = await openHarness(page);
  const stats = await page.evaluate(async () => {
    const {createPresenterMatte} = (window as typeof window & {tracking: Helpers}).tracking;
    const photo = new Image();
    photo.src = '/portrait.jpg';
    await photo.decode();
    const matte = createPresenterMatte();
    const out = await matte.cutout(photo, 510, 600);
    const ctx = out.getContext('2d')!;
    const alpha = (x:number,y:number) => ctx.getImageData(x,y,1,1).data[3];
    const center = alpha(250, 215), corner = alpha(10, 10);
    const again = await matte.cutout(photo, 510, 600);
    const repeated = again === out && alpha(250, 215) === center && alpha(10, 10) === corner;
    const controller = new AbortController();
    const job = matte.cutout(photo, 510, 600, controller.signal);
    controller.abort();
    let aborted = false;
    try { await job; } catch (error) { aborted = error === controller.signal.reason; }
    matte.close();
    return {center, corner, repeated, aborted, released: out.width === 0};
  });
  expect(stats.center).toBeGreaterThan(245);
  expect(stats.corner).toBeLessThan(15);
  expect(stats.repeated && stats.aborted && stats.released).toBe(true);
  expect(requests.filter(url => url.endsWith('selfie_segmenter.tflite'))).toHaveLength(1);
  expect(requests.some(url => url.endsWith('face_landmarker.task'))).toBe(false);
});
