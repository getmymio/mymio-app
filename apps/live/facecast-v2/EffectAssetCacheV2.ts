import { effectAssetCatalogV2, type EffectAssetId } from './effectPromptBuilderV2.js';
import type { StyleId } from './styleRegistryV2.js';

const assetApi = '/api/facecast/v2/effect-assets';
const warmSize = 384;
const maxAtlasSize = 4096;
const validAsset = (value: string): value is EffectAssetId => Object.hasOwn(effectAssetCatalogV2, value);

type SavedAsset = { key: string; style: StyleId; asset: EffectAssetId; revision: string; png: Blob };
type Sprite = { image: ImageBitmap; x: number; y: number; width: number; height: number; bundled: boolean };
type WarmAsset = Sprite & { revision: string };
type BundledAtlas = { image: ImageBitmap; sprites: Map<EffectAssetId, Sprite> };
type StyleSession = {
  style: StyleId;
  controller: AbortController;
  files: Set<EffectAssetId>;
  images: Map<EffectAssetId, WarmAsset>;
  atlas?: BundledAtlas;
  bundleLoading?: Promise<void>;
  seeded: boolean;
  manifestReady: boolean;
  refreshing?: Promise<void>;
  refreshAgain?: boolean;
};

async function loadBundledAtlas(style: StyleId, signal: AbortSignal): Promise<BundledAtlas | undefined> {
  const url = new URL(`../art/effects/${style}`, import.meta.url);
  const manifest = await fetch(`${url}.json`, { signal });
  if (!manifest.ok) return;
  const { sprites } = await manifest.json() as { sprites?: Record<string, unknown> };
  if (!sprites || typeof sprites !== 'object') return;

  const sheet = await fetch(`${url}.png`, { signal });
  if (!sheet.ok) return;
  const image = await createImageBitmap(await sheet.blob());
  if (signal.aborted || image.width > maxAtlasSize || image.height > maxAtlasSize) {
    image.close();
    return;
  }
  const frames = new Map<EffectAssetId, Sprite>();
  for (const [id, bounds] of Object.entries(sprites)) {
    if (!validAsset(id) || !Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isSafeInteger)) continue;
    const [x, y, width, height] = bounds;
    if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > image.width || y + height > image.height) continue;
    frames.set(id, { image, x, y, width, height, bundled: true });
  }
  if (frames.size === 0) {
    image.close();
    return;
  }
  return { image, sprites: frames };
}

let database: Promise<IDBDatabase | undefined> | undefined;

function openDatabase() {
  return database ??= new Promise<IDBDatabase | undefined>(resolve => {
    try {
      const request = indexedDB.open('mymio-facecast-effect-art-v2', 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('sprites', { keyPath: 'key' });
        store.createIndex('style', 'style');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

async function cachedStyle(style: StyleId): Promise<SavedAsset[]> {
  const db = await openDatabase();
  if (!db) return [];
  return new Promise(resolve => {
    try {
      const transaction = db.transaction('sprites', 'readonly');
      const request = transaction.objectStore('sprites').index('style').getAll(style);
      transaction.oncomplete = () => resolve(request.result as SavedAsset[]);
      transaction.onerror = transaction.onabort = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

async function remember(asset: SavedAsset) {
  const db = await openDatabase();
  if (!db) return;
  // Browser storage is an offline accelerator. The on-disk pack is authoritative.
  await new Promise<void>(resolve => {
    try {
      const transaction = db.transaction('sprites', 'readwrite');
      transaction.objectStore('sprites').put(asset);
      transaction.oncomplete = transaction.onerror = transaction.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function prefetch<T>(entries: T[], signal: AbortSignal, load: (entry: T) => Promise<void>) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(3, entries.length) }, async () => {
    while (index < entries.length && !signal.aborted) {
      const entry = entries[index++];
      // One unavailable or corrupt sprite leaves the procedural art in use.
      try { await load(entry); } catch {}
    }
  }));
}

async function trimSprite(source: Blob, style: StyleId): Promise<Blob> {
  const image = await createImageBitmap(source);
  try {
    if (!image.width || !image.height || image.width > 1024 || image.height > 1024)
      throw new Error('This effect image is larger than the 1024 px sprite canvas.');
    const scan = document.createElement('canvas');
    scan.width = image.width;
    scan.height = image.height;
    const scanContext = scan.getContext('2d', { willReadFrequently: true });
    if (!scanContext) throw new Error('This browser could not prepare the sprite.');
    scanContext.drawImage(image, 0, 0);
    const { data } = scanContext.getImageData(0, 0, scan.width, scan.height);
    let left = scan.width, top = scan.height, right = 0, bottom = 0, clear = false;
    for (let y = 0; y < scan.height; y++) {
      for (let x = 0; x < scan.width; x++) {
        const alpha = data[(y * scan.width + x) * 4 + 3];
        if (alpha < 12) clear = true;
        else {
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x + 1);
          bottom = Math.max(bottom, y + 1);
        }
      }
    }
    if (!clear || right <= left || bottom <= top) {
      throw new Error('The image needs visible artwork on a transparent background.');
    }
    const width = right - left, height = bottom - top;
    const scale = Math.min(1, (warmSize - 4) / Math.max(width, height));
    const innerWidth = Math.max(1, Math.round(width * scale));
    const innerHeight = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    // Keep two pixels of clean alpha for effects such as the sticker outline.
    canvas.width = innerWidth + 4;
    canvas.height = innerHeight + 4;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('This browser could not prepare the sprite.');
    context.imageSmoothingEnabled = style !== 'CHIBI_PIXEL';
    context.drawImage(image, left, top, width, height, 2, 2, innerWidth, innerHeight);
    return await new Promise((resolve, reject) => canvas.toBlob(
      blob => blob ? resolve(blob) : reject(new Error('This browser could not encode the sprite.')), 'image/png',
    ));
  } finally {
    image.close();
  }
}

export class EffectAssetCacheV2 {
  #session?: StyleSession;
  #listeners = new Set<(asset?: EffectAssetId) => void>();

  constructor(onChange?: (asset?: EffectAssetId) => void) {
    if (onChange) this.#listeners.add(onChange);
  }

  subscribe(listener: (asset?: EffectAssetId) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(asset?: EffectAssetId) {
    for (const listener of this.#listeners) listener(asset);
  }

  get(asset: EffectAssetId): Sprite | undefined {
    const session = this.#session;
    return session?.images.get(asset) ?? session?.atlas?.sprites.get(asset);
  }

  has(asset: EffectAssetId): boolean {
    return this.#session?.files.has(asset) || this.get(asset) !== undefined;
  }

  get ready(): boolean {
    return this.#session?.manifestReady ?? false;
  }

  get loading(): boolean {
    return Boolean(this.#session?.refreshing);
  }

  async setStyle(style: StyleId): Promise<void> {
    if (this.#session?.style !== style) {
      this.dispose();
      const session: StyleSession = {
        style, controller: new AbortController(), files: new Set(), images: new Map(),
        seeded: false, manifestReady: false,
      };
      this.#session = session;
      session.bundleLoading = this.#warmBundled(session);
      void this.refresh();
    }
    await Promise.all([this.#session.bundleLoading, this.#session.refreshing]);
  }

  dispose(): void {
    const session = this.#session;
    this.#session = undefined;
    if (!session) return;
    session.controller.abort();
    session.atlas?.image.close();
    for (const { image } of session.images.values()) image.close();
    session.images.clear();
  }

  async #warmBundled(session: StyleSession) {
    try {
      const atlas = await loadBundledAtlas(session.style, session.controller.signal);
      if (!atlas) return;
      if (this.#session !== session) {
        atlas.image.close();
        return;
      }
      session.atlas = atlas;
      this.#changed();
    } catch {
      // The corresponding Canvas artwork is available while the static pack loads.
    }
  }

  refresh(): Promise<void> {
    const session = this.#session;
    if (!session) return Promise.resolve();
    if (session.refreshing) {
      session.refreshAgain = true;
      return session.refreshing;
    }
    session.refreshing = this.#load(session).finally(() => {
      session.refreshing = undefined;
      if (session.refreshAgain && this.#session === session) {
        session.refreshAgain = false;
        void this.refresh();
      } else if (this.#session === session) {
        this.#changed();
      }
    });
    this.#changed();
    return session.refreshing;
  }

  async #show(session: StyleSession, asset: EffectAssetId, png: Blob, revision: string) {
    if (this.#session !== session) return;
    const image = await createImageBitmap(png);
    if (this.#session !== session) {
      image.close();
      return;
    }
    session.images.get(asset)?.image.close();
    session.images.set(asset, { image, x: 0, y: 0, width: image.width, height: image.height, bundled: false, revision });
    this.#changed(asset);
  }

  async #load(session: StyleSession): Promise<void> {
    const { signal } = session.controller;
    try {
      if (!session.seeded) {
        session.seeded = true;
        const fromBrowser = await cachedStyle(session.style);
        await prefetch(fromBrowser.filter(item => validAsset(item.asset)), signal, async entry => {
          if (!session.images.has(entry.asset)) await this.#show(session, entry.asset, entry.png, entry.revision);
        });
      }
      const endpoint = `${assetApi}/${session.style}`;
      const response = await fetch(endpoint, { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      if (!response.ok) return;
      const manifest = await response.json() as { assets?: unknown; revisions?: Partial<Record<EffectAssetId, string>> };
      if (!Array.isArray(manifest.assets) || signal.aborted) return;
      const files = Array.from(new Set(manifest.assets.filter(
        (key): key is EffectAssetId => typeof key === 'string' && validAsset(key),
      )));
      session.files = new Set(files);
      session.manifestReady = true;
      this.#changed();

      await prefetch(files, signal, async asset => {
        const expectedRevision = manifest.revisions?.[asset] ?? '';
        if (session.images.get(asset)?.revision === expectedRevision) return;
        const assetResponse = await fetch(`${endpoint}/${asset}`, {
          cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
        });
        if (!assetResponse.ok) return;
        const revision = assetResponse.headers.get('X-Mymio-Asset-Revision') ?? expectedRevision;
        const png = await trimSprite(await assetResponse.blob(), session.style);
        if (signal.aborted || session.images.get(asset)?.revision === revision) return;
        await this.#show(session, asset, png, revision);
        await remember({ key: `${session.style}/${asset}`, style: session.style, asset, revision, png });
      });
    } catch {
      // A local server restart or browser storage failure leaves the warmed images usable.
    }
  }

}
