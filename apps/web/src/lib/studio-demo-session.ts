import { draftDb, MAX_STEPS, type SavedDemo } from './studio-demo';

// Working copies are isolated from the user's explicit saves, styles and named versions.
// Keep media separate. Scrubbing a playhead or typing a letter shouldn't rewrite a video.
type Entry = { revision: string; data: string; media: string[]; at: number };
const keyFor = (source?: string) => 'working:' + (source || 'standalone');
const token = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
const marker = '__yapPresentationAsset';
export class DemoConflict extends Error {
  constructor() {
    super('Another tab changed this demo. Save your edit as a named version before closing.');
  }
}

function write(
  db: IDBDatabase,
  key: string,
  expected?: string | null,
  next?: Entry,
  assets?: Map<string, Blob>
) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('draft', 'readwrite');
    const store = tx.objectStore('draft');
    const read = store.get(key);
    let problem: unknown;
    read.onsuccess = () => {
      try {
        const previous = read.result as Entry | undefined;
        if (expected !== undefined && (previous?.revision ?? null) !== expected) throw new DemoConflict();
        const existing = new Set(previous?.media ?? []);
        for (const id of existing) if (!assets?.has(id) && id.startsWith('media:')) store.delete(id);
        assets?.forEach((blob, id) => {
          if (!existing.has(id)) store.add(blob, id);
        });
        if (next) store.put(next, key);
        else store.delete(key);
      } catch (error) {
        problem = error;
        tx.abort();
      }
    };
    tx.onabort = () => reject(problem ?? tx.error);
    tx.oncomplete = () => resolve();
  });
}

export async function forgetDemoSession(source: string) {
  const db = await draftDb();
  try {
    await write(db, keyFor(source));
  } finally {
    db.close();
  }
}

export class DemoSession<T extends SavedDemo> {
  private key: string;
  private media = new WeakMap<Blob, string>();
  private current?: Entry;
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private db: IDBDatabase,
    source?: string
  ) {
    this.key = keyFor(source);
  }

  read() {
    return new Promise<{ at: number; edit: T } | undefined>((resolve, reject) => {
      const tx = this.db.transaction('draft', 'readonly');
      const store = tx.objectStore('draft');
      const read = store.get(this.key);
      const assets = new Map<string, Blob>();
      read.onsuccess = () => {
        this.current = read.result;
        for (const id of this.current?.media ?? []) {
          if (typeof id !== 'string' || !id.startsWith('media:')) {
            tx.abort();
            return;
          }
          const file = store.get(id);
          file.onsuccess = () => {
            if (!(file.result instanceof Blob)) {
              tx.abort();
              return;
            }
            this.media.set(file.result, id);
            assets.set(id, file.result);
          };
        }
      };
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        try {
          if (!this.current) return resolve(undefined);
          const edit: T = JSON.parse(this.current.data, (_, value) => {
            if (value && typeof value === 'object' && Object.hasOwn(value, marker)) {
              const file = assets.get(value[marker]);
              if (!file) throw Error('An original screen is missing.');
              return file;
            }
            return value;
          });
          if (
            !Array.isArray(edit?.demo?.steps) ||
            edit.demo.steps.length > MAX_STEPS ||
            edit.demo.steps.some(
              (s) => !(s.image instanceof Blob) || !Number.isFinite(s.seconds) || !Array.isArray(s.hidden)
            ) ||
            !Number.isFinite(edit.volume) ||
            !Number.isFinite(this.current.at)
          )
            throw Error('Unreadable demo.');
          resolve({ at: this.current.at, edit });
        } catch (error) {
          reject(error);
        }
      };
    });
  }

  // Queue transactions in edit order. A competing tab must never overwrite this tab's copy.
  save(value: T | null) {
    const assets = new Map<string, Blob>();
    const data = JSON.stringify(value, (_, item) => {
      if (!(item instanceof Blob)) return item;
      let id = this.media.get(item);
      if (!id) {
        id = 'media:' + token();
        this.media.set(item, id);
      }
      assets.set(id, item);
      return { [marker]: id };
    });
    const commit = async () => {
      if (value ? this.current?.data === data : !this.current) return this.current?.at;
      const next = value ? { data, media: [...assets.keys()], revision: token(), at: Date.now() } : undefined;
      await write(this.db, this.key, this.current?.revision ?? null, next, assets);
      this.current = next;
      return next?.at;
    };
    const result = this.pending.then(commit);
    this.pending = result.then(
      () => {},
      () => {}
    );
    return result;
  }
  close() {
    void this.pending.then(() => this.db.close());
  }
}
