import type { DemoStill } from './studio-demo-input';

export type Point = { x: number; y: number };
export type Box = Point & { w: number; h: number };
export type Footage = { asset: File | string; offset: number; duration: number; gain: number; name: string };
export type Inset = { image: Blob; clip?: Footage };
export type Layout =
  | 'screen'
  | 'left'
  | 'right'
  | 'pip'
  | 'pair'
  | 'detail'
  | 'title'
  | 'compare'
  | 'full'
  | 'cutaway'
  | 'planar';
export type Motion =
  | 'focus'
  | 'rise'
  | 'drift'
  | 'depth'
  | 'laptop'
  | 'phone'
  | 'tablet'
  | 'object'
  | 'path'
  | 'static';
export type Join =
  | 'slide'
  | 'fade'
  | 'cut'
  | 'dissolve'
  | 'push'
  | 'iris'
  | 'split'
  | 'zoom'
  | 'curtain'
  | 'dip';
export type Track = { points: import('./studio-scene-track').SceneTrackPoint[]; kind: 'face' | 'point' };
export type Step = DemoStill & {
  occurrence?: { source: string; key: string; start: number; end: number };
  clip?: Footage;
  inset?: Inset;
  layout?: Layout;
  plane?: { area: Box; paths?: import('./studio-scene-track').SceneTrackPoint[][] };
  motion?: Motion;
  model?: File;
  light?: 'day' | 'studio' | 'warm';
  amount?: number;
  join?: Join;
  joinSeconds?: number;
  direction?: -1 | 1;
  captionStyle?: 'line' | 'type' | 'highlight' | 'label' | 'underline' | 'words';
  emphasis?: 'ring' | 'spot' | 'arrow' | 'magnify' | 'off';
  tone?: 'clean' | 'mono' | 'warm' | 'cool' | 'soft' | 'bold';
  exposure?: number;
  contrast?: number;
  saturation?: number;
  track?: Track;
  follow?: 'target' | 'mouth' | 'eyes' | 'leftEye' | 'rightEye' | 'frame' | 'privacy' | 'off';
  locked?: boolean;
  endFocus?: Point;
  startFocus?: Point;
  easing?: 'linear' | 'smooth' | 'out';
  insetSize?: number;
  insetSide?: 'auto' | 'left' | 'right';
  insetKey?: string;
  cutout?: boolean;
  tolerance?: number;
  overlayText?: string;
  motionLabel?: string;
  holdMin?: number;

  id: string;
  seconds: number;
  zoom: number;
  hidden: Box[];
  marker: boolean;
  pointer?: boolean;
  mouse?: import('./studio-demo-mouse').MouseStyle;
};
export type Demo = {
  product: string;
  title: string;
  subtitle: string;
  closing: string;
  theme: 'ink' | 'paper' | 'forest';
  portrait: boolean;
  transition: Join;
  square?: boolean;
  accent?: string;
  logo?: Blob;
  font?: 'system' | 'serif' | 'mono';
  progress?: boolean;
  duck?: boolean;
  subtitles?: boolean;
  project?: string;
  intro: boolean;
  outro: boolean;
  still: boolean;
  steps: Step[];
};
export type Scene = { kind: 'intro' | 'step' | 'outro'; index: number; start: number; end: number };
export const MAX_STEPS = 24;
export const DEFAULT_SCREEN_ZOOM = 1.12;
export const MAX_TIME = 120;
export const clamp = (n: number, min = 0, max = 1) => Math.max(min, Math.min(n, max));
export function newDemo(): Demo {
  return {
    product: '',
    title: '',
    subtitle: '',
    closing: '',
    theme: 'ink',
    portrait: false,
    transition: 'slide',
    intro: true,
    outro: true,
    still: false,
    steps: [],
  };
}

export function scenesFor(demo: Demo) {
  const scenes: Scene[] = [];
  if (!demo.steps.length) return scenes;
  let elapsed = 0;
  function add(kind: Scene['kind'], index: number, duration: number) {
    const start = elapsed;
    elapsed = Math.round((elapsed + duration) * 30) / 30;
    scenes.push({ kind, index, start, end: elapsed });
  }
  // Use a wide view of the outcome as the opening teaser.
  if (demo.intro && demo.title.trim()) add('intro', demo.steps.length - 1, 3.5);
  demo.steps.forEach((step, index) => add('step', index, step.seconds));
  if (demo.outro && demo.closing.trim()) add('outro', demo.steps.length - 1, 3);
  return scenes;
}

export function sceneAt(scenes: Scene[], time: number) {
  return scenes.find((scene) => scene.end > time) ?? scenes[scenes.length - 1];
}

export function demoScript(demo: Demo) {
  return scenesFor(demo).map((scene) =>
    scene.kind === 'intro'
      ? [demo.title, demo.subtitle].filter(Boolean).join(' — ')
      : scene.kind === 'outro'
        ? demo.closing
        : demo.steps[scene.index].title
  );
}
export function demoSrt(demo: Demo) {
  const clock = (seconds: number) =>
    new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace('.', ',');
  const lines = demoScript(demo);
  return scenesFor(demo)
    .flatMap((s, i) => (lines[i].trim() ? [{ ...s, text: lines[i].trim() }] : []))
    .map((s, i) => [i + 1, clock(s.start) + ' --> ' + clock(s.end), s.text, ''].join('\n'))
    .join('\n');
}

export function reorder(steps: Step[], from: number, to: number) {
  if (from === to || from < 0 || to < 0 || from >= steps.length || to >= steps.length) return steps;
  const list = steps.slice();
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item);
  return list;
}

// Store original blobs in the local database. The default key also opens older drafts.
export type SavedDemo = { demo: Demo; audio: File | null; volume: number };
export async function draftDb() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('yap-studio-presentation', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('draft');
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
}
export async function namedDemos() {
  const db = await draftDb();
  try {
    const tx = db.transaction('draft', 'readonly');
    const query = tx.objectStore('draft').getAllKeys();
    return await new Promise<string[]>((resolve, reject) => {
      query.onsuccess = () =>
        resolve(
          query.result
            .filter((k): k is string => typeof k === 'string' && k.startsWith('version:'))
            .map((k) => k.slice(8))
        );
      query.onerror = () => reject(query.error);
    });
  } finally {
    db.close();
  }
}
export function demoChapterTimes(demo: Demo) {
  const script = demoScript(demo);
  return scenesFor(demo).map((scene, i) => {
    const at = new Date(Math.floor(scene.start) * 1000).toISOString().slice(14, 19);
    return at + ' ' + (script[i].trim() || 'Scene ' + (scene.index + 1));
  });
}
export function demoChapters(demo: Demo) {
  const intro = demo.intro && !!demo.title.trim();
  return [demo.product, intro ? demo.title : '', intro ? demo.subtitle : '', '', ...demoChapterTimes(demo)]
    .join('\n')
    .trim();
}
export async function localPresentation(
  action: 'read' | 'clear' | 'save',
  draft?: SavedDemo,
  key = 'current',
  overwrite = true
): Promise<SavedDemo | undefined> {
  const db = await draftDb();
  try {
    return await new Promise<SavedDemo | undefined>((resolve, reject) => {
      const tx = db.transaction('draft', action === 'read' ? 'readonly' : 'readwrite');
      const store = tx.objectStore('draft');
      const request =
        action === 'read' ? store.get(key) : action === 'clear' ? store.delete(key) :
        overwrite ? store.put(draft,key) : store.add(draft,key);
      tx.oncomplete = () => resolve(action === 'read' ? request.result : undefined);
      tx.onabort = () => reject(tx.error?.name==='ConstraintError'
        ? Error('Another tab already saved this name. Choose a different version name.')
        : tx.error);
    });
  } finally {
    db.close();
  }
}
