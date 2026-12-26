import { expect, test } from '@playwright/test';
import {
  atScene,
  categories,
  cropScene,
  full,
  initialSpec,
  layout,
  reframe,
  mergeScenes,
  layouts,
  paintPanel,
  panel,
  parseCaptions,
  region,
  sizes,
  startConfig,
  trim,
  type Box,
  type Candidate,
  type Layout,
  type Panel,
  type Ratio,
  type Scene,
  type Spec,
} from '../src/lib/studio-clip-farm';

const left = { x: 0, y: 0, w: 0.25, h: 0.5 };
const right = { x: 0.5, y: 0.75, w: 0.5, h: 0.25 };
const middle = { x: 0.25, y: 0.375, w: 0.375, h: 0.375 };

function shot(): Scene {
  return {
    start: 3600,
    end: 3610,
    regions: { camera: left, chat: right, object: full },
    track: [{ time: 3601, ...left }, { time: 3609, ...right }],
  };
}

function candidate(): Candidate {
  return {
    start: 3600, end: 3620, peak: 3605, id: 'clip', title: 'Listen!', score: 87,
    category: 'trigger', ai: false, reason: 'Spoken phrase', signals: [], warnings: [],
    status: 'pending', revision: 0, spec: null, files: null,
    scenes: [shot(), { start: 3610, end: 3620, regions: { camera: right, camera2: left } }],
  };
}

test('scan defaults fit short recordings as well as long streams and preserve the audio track', () => {
  for (const duration of [1, 1.75, 4, 16, 42, 30 * 60, 4 * 60 * 60]) {
    const cfg = startConfig(duration, 2);
    expect(cfg.min_seconds).toBeGreaterThanOrEqual(1);
    expect(cfg.max_seconds).toBeGreaterThanOrEqual(cfg.min_seconds);
    expect(cfg.max_seconds).toBeLessThanOrEqual(Math.min(300, duration));
    expect(cfg.audio_track).toBe(2);
    expect(cfg.threshold).toBeGreaterThanOrEqual(0);
    expect(cfg.threshold).toBeLessThanOrEqual(100);
    expect(cfg.categories).toEqual(expect.arrayContaining(['trigger', 'laughter', 'scream', 'hot_take']));
    expect(cfg.triggers.length).toBeGreaterThan(0);
  }
  expect(new Set(categories).size).toBe(categories.length);
  const edited = startConfig(300, 0);
  edited.categories.length = 0;
  expect(startConfig(300, 0).categories).toContain('laughter');
});

test('automatic framing uses a camera only when it spans the whole portrait clip', () => {
  const clip = candidate();
  const cfg = startConfig(4000, 1);
  const auto = initialSpec(clip, cfg, 'vertical', 'auto');
  expect(auto).toMatchObject({ start: 3600, end: 3620, audio_track: 1, panels: layout('duo', 'vertical') });
  expect(initialSpec(clip, cfg, 'landscape', 'auto').panels).toEqual(layout('center', 'landscape'));
  delete clip.scenes[1].regions.camera;
  expect(initialSpec(clip, cfg, 'vertical', 'auto').panels).toEqual(layout('center', 'vertical'));
  expect(initialSpec(clip, cfg, 'vertical', 'guests').panels).toEqual(layout('guests', 'vertical'));
});

test('all layout presets fit the export canvas and cover it without accidental gutters', () => {
  expect(sizes).toEqual({ vertical: [720, 1280], square: [720, 720], landscape: [1280, 720] });
  for (const ratio of Object.keys(sizes) as Ratio[]) {
    for (const key of Object.keys(layouts) as Layout[]) {
      const panels = layout(key, ratio);
      const name = ratio + ' / ' + key;
      expect(panels.length, name).toBeGreaterThan(0);
      expect(panels.length, name).toBeLessThanOrEqual(6);
      const xs = new Set([0, 1]);
      const ys = new Set([0, 1]);
      for (const p of panels) {
        expect(p.x >= 0 && p.y >= 0 && p.w > 0 && p.h > 0, name).toBe(true);
        expect(p.x + p.w, name).toBeLessThanOrEqual(1.0001);
        expect(p.y + p.h, name).toBeLessThanOrEqual(1.0001);
        xs.add(p.x).add(p.x + p.w);
        ys.add(p.y).add(p.y + p.h);
      }
      // One probe per partition tests the full composition including irregular split points.
      const centers = (edges: Set<number>) => {
        const sorted = [...edges].sort((a, b) => a - b);
        return sorted.slice(1).map((end, i) => (end + sorted[i]) / 2);
      };
      for (const x of centers(xs)) for (const y of centers(ys)) {
        const layers = panels.filter(p => p.x <= x && x < p.x + p.w && p.y <= y && y < p.y + p.h);
        expect(layers.length, name).toBeGreaterThan(0);
        if (key !== 'pip') expect(layers.length, name).toBe(1);
      }
    }
  }
});

test('camera pairs stack in portrait, sit side by side in landscape and chat keeps its full text', () => {
  const tall = layout('guests', 'vertical');
  const wide = layout('guests', 'landscape');
  expect(tall.map(p => p.source)).toEqual(['camera', 'camera2']);
  expect(tall.map(p => p.y)).toEqual([0, 0.5]);
  expect(wide.map(p => p.x)).toEqual([0, 0.5]);
  expect(layout('read', 'vertical').map(p => p.source)).toEqual(['object', 'chat']);
  expect(layout('pip', 'square').map(p => p.source)).toEqual(['screen', 'camera']);
  for (const key of ['read', 'trio', 'side'] as const) {
    expect(layout(key, 'landscape').find(p => p.source === 'chat')?.fit).toBe('contain');
  }
});

test('scene changes use absolute stream time and do not leak missing regions from earlier shots', () => {
  const { scenes } = candidate();
  const at = (t: number) => scenes[atScene(scenes, t)];
  expect(region(at(3609.999), 'camera', 3609.999)).toEqual(left);
  expect(region(at(3610), 'camera', 3610)).toEqual(right);
  expect(region(at(3610), 'chat', 3610)).toBeUndefined();
  expect(region(at(3610), 'screen', 3610)).toEqual(full);
  expect(at(3620)).toBe(scenes[1]);
  expect(at(3599)).toBe(scenes[0]);
});

test('tracking interpolates position and size between keyframes, holding before and after', () => {
  const s = shot();
  expect(region(s, 'object', 3600)).toEqual(left);
  expect(region(s, 'object', 3605)).toEqual(middle);
  expect(region(s, 'object', 3610)).toEqual(right);
  expect(region(s, 'camera', 3605)).toEqual(left);
  expect(region({ ...s, track: [] }, 'object', 3605)).toEqual(full);
  expect(region({ ...s, track: [{ time: 3602, ...left }] }, 'object', 3607)).toEqual(left);
});

test('cutting entirely between tracking samples interpolates both new endpoints', () => {
  const original = shot();
  const cropped = cropScene(original, 3603, 3607);
  expect(cropped.track?.map(p => p.time)).toEqual([3603, 3607]);
  for (const time of [3603, 3604.75, 3605, 3607]) {
    expect(region(cropped, 'object', time)).toEqual(region(original, 'object', time));
  }
  expect(cropScene(original, 3601, 3609).track).toEqual(original.track);
  expect(original).toEqual(shot());
});

test('camera layers interpolate independently, survive trimming and allow a fixed duplicate', () => {
  const scene: Scene = {...shot(), camera_tracks:{
    camera:[{time:3601,...right},{time:3609,...left}],
    camera2:[{time:3601,...left},{time:3609,...right}],
  }};
  expect(region(scene,'camera',3605)).toEqual(middle);
  expect(region(scene,'camera',3605,false)).toEqual(left);
  const cut=cropScene(scene, 3603, 3607);
  expect(cut.camera_tracks?.camera?.map(p=>p.time)).toEqual([3603,3607]);
  expect(region(cut,'camera2',3604)).toEqual({x:0.1875,y:0.28125,w:0.34375,h:0.40625});
  expect(region(cut,'camera',3604)).toEqual({x:0.3125,y:0.46875,w:0.40625,h:0.34375});
  expect(scene.camera_tracks?.camera?.[0].time).toBe(3601);
});

test('camera framing follows the source through a preset and orientation change', () => {
  const wide = reframe('duo','landscape',[{...panel('camera'),zoom:1.6,focus_y:.3,follow:false},panel('screen')]);
  expect(wide[0]).toEqual(panel('screen',0,0,.69,1));
  expect(wide[1]).toMatchObject({source:'camera',x:.69,zoom:1.6,focus_y:.3,follow:false});
  expect(reframe('host','vertical',wide)[0]).toMatchObject({source:'camera',w:1,zoom:1.6,focus_y:.3,follow:false});
});

test('camera and subject motion survive splitting and merging scenes, including a jump cut',()=>{
  const scene: Scene = {...shot(), camera_tracks:{camera:[{time:3600,...left},{time:3610,...right}]}};
  const a=cropScene(scene,3600,3605);
  const b=cropScene(scene,3605,3610);
  const joined=mergeScenes(a,b);
  for(const t of [3600,3603,3605,3607,3610]) {
    for(const source of ['camera','object'] as const) {
      const actual=region(joined,source,t)!,expected=region(scene,source,t)!;
      for(const k of ['x','y','w','h'] as const) expect(actual[k]).toBeCloseTo(expected[k],10);
    }
  }
  const cut=mergeScenes(a,{...b,regions:{camera:right},camera_tracks:undefined});
  expect(region(cut,'camera',3605)).toEqual(right);
  expect(region(cut,'camera',3604)?.x).toBeCloseTo(.2,3);
});

test('camera layout library applies placement without replacing scene detections',()=>{
  const clip=candidate();
  const cfg=startConfig(4000,1);
  cfg.custom_panels=[panel('screen'),{...panel('camera2',0.2,0.1,0.25,0.4),zoom:1.4,focus_x:0.1}];
  const spec=initialSpec(clip,cfg,'square','center');
  expect(spec.panels[1]).toMatchObject({source:'camera2',x:0.2,zoom:1.4,focus_x:0.1});
  expect(spec.scenes[1].regions.camera2).toEqual(left);
});

test('camera layer zoom and subject anchor determine the cover crop in source coordinates',()=>{
  const draws:number[][]=[];
  const ctx={canvas:{width:400,height:400},drawImage:(_:unknown,...args:number[])=>draws.push(args)} as unknown as CanvasRenderingContext2D;
  const video={videoWidth:1600,videoHeight:900} as HTMLVideoElement;
  paintPanel(ctx,video,{...panel('camera'),zoom:2,focus_x:1,focus_y:0},{x:.25,y:0,w:.5,h:.5});
  expect(draws[0]).toEqual([975,0,225,225,0,0,400,400]);
});

test('manual trims preserve accepted layout and audio, discard empty scenes and retain absolute cuts', () => {
  const spec: Spec = initialSpec(candidate(), startConfig(5000, 2), 'square', 'read');
  const tracked = trim(spec, 3605, 3616);
  expect(tracked).toMatchObject({ start: 3605, end: 3616, audio_track: 2, format: 'square', panels: spec.panels });
  expect(tracked.scenes.map(s => [s.start, s.end])).toEqual([[3605, 3610], [3610, 3616]]);
  expect(tracked.scenes[0].track?.[0]).toEqual({ time: 3605, ...middle });
  expect(trim(tracked, 3610, 3614).scenes.map(s => s.regions.camera)).toEqual([right]);
  expect(trim(tracked, 3606, 3610).scenes.map(s => s.regions.camera)).toEqual([left]);
  expect(spec.scenes).toEqual(candidate().scenes);
});

test('extending the range holds the first and last tracked poses without duplicate timestamps', () => {
  const shotOnly = { ...initialSpec(candidate(), startConfig(5000, 0), 'vertical', 'follow'),
                     scenes: [shot()], end: 3610 };
  const extended = trim(shotOnly, 3599, 3612).scenes[0];
  expect(extended.track?.map(p => p.time)).toEqual([3599, 3601, 3609, 3612]);
  expect(region(extended, 'object', 3599)).toEqual(left);
  expect(region(extended, 'object', 3612)).toEqual(right);
});

test('SRT import keeps Polish text and repeated phrases in chronological order across hours', () => {
  const srt = '\uFEFF2\r\n01:02:03,027 --> 01:02:05,500\r\n<i>Ej czat,</i>\r\n  słuchajcie!\r\n\r\n' +
    '1\r\n00:00:00,500 --> 00:00:02,190\r\nEj czat, słuchajcie!\r\n';
  expect(parseCaptions(srt)).toEqual([
    { start: 0.5, end: 2.19, text: 'Ej czat, słuchajcie!' },
    { start: 3723.027, end: 3725.5, text: 'Ej czat, słuchajcie!' },
  ]);
});

test('WebVTT cue identifiers, styles and timing options do not enter the scan text', () => {
  const vtt = 'WEBVTT\n\nNOTE ignore this comment\n\nfirst\n00:12.125 --> 00:16.750 align:start position:5%\n' +
    '<v Guest><b>Hey chat!</b> <00:13.220>Listen.</v>\n\n00:16.750 --> 00:19.000\n<c.loud>Wow!</c>';
  expect(parseCaptions(vtt)).toEqual([
    { start: 12.125, end: 16.75, text: 'Hey chat! Listen.' },
    { start: 16.75, end: 19, text: 'Wow!' },
  ]);
});

test('subtitle markup is removed without eating comparisons or exposing encoded punctuation', () => {
  const text = '00:03.000 --> 00:05.000\n<font color="red">A < B, C > D</font>&nbsp;&amp; &quot;100 &lt; 200&quot;';
  expect(parseCaptions(text)[0].text).toBe('A < B, C > D & "100 < 200"');
});

test('untimed, reversed, oversized and invalid subtitle lines cannot reach the scan', () => {
  for (const invalid of ['untimed text', 'WEBVTT\n\nNOTE no captions',
    '00:12.000 --> 00:12.000\nNo time', '00:13.000 --> 00:12.000\nBackwards',
    '00:65.000 --> 01:09.000\nBad seconds', '00:01.000 --> 00:02.000\n' + 'x'.repeat(501)]) {
    expect(() => parseCaptions(invalid)).toThrow();
  }
});

test('preview draws a centered cover, letterboxed fit and stretch inside the selected layer', () => {
  function draw(selected: Panel, box: Box) {
    const calls: number[][] = [];
    const ctx = {
      canvas: { width: 720, height: 1280 },
      fillRect: (...coords: number[]) => calls.push(coords),
      drawImage: (_video: unknown, ...coords: number[]) => calls.push(coords),
    } as unknown as CanvasRenderingContext2D;
    const source = { videoWidth: 1920, videoHeight: 1080 } as HTMLVideoElement;
    paintPanel(ctx, source, selected, box);
    return calls;
  }
  const layer = panel('screen', 0, 0.5, 1, 0.5);
  expect(draw(layer, full)).toEqual([[352.5, 0, 1215, 1080, 0, 640, 720, 640]]);
  expect(draw({ ...layer, fit: 'contain' }, full)).toEqual([
    [0, 640, 720, 640], [0, 0, 1920, 1080, 0, 757.5, 720, 405],
  ]);
  expect(draw({ ...layer, fit: 'stretch' }, right)).toEqual([[960, 810, 960, 270, 0, 640, 720, 640]]);
  const [portrait] = draw(layer, left);
  expect(portrait[1]).toBeCloseTo((540 - 640 / 1.5) / 2);
  expect(portrait[3]).toBeCloseTo(640 / 1.5);
});
