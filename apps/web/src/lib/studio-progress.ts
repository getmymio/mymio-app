'use client';

import { useLayoutEffect, useRef, useState, type SetStateAction } from 'react';
import { API } from './api';

export const roomMemory = 'yap:studio:room:v1:' + API;
const prefix = 'yap:studio:work:v1:' + API + ':';
const observed = new Map<string, string | null>();
const removed = new Set<string>();
export const progressProblem = 'yap-studio-save-problem';
export function saveProblem(
  message = 'This browser could not save all of your changes. Keep the editor open and check free space.'
) {
  window.dispatchEvent(new CustomEvent(progressProblem, { detail: message }));
}

export function readWork<T>(key: string, fallback: T, valid?: (value: T) => boolean): T {
  try {
    const name = prefix + key;
    const raw = localStorage.getItem(name);
    observed.set(name, raw);
    const privateCopy = sessionStorage.getItem('tab:' + name);
    const text = privateCopy ?? raw;
    if (!text) return fallback;
    const parsed = JSON.parse(text);
    if (valid) return valid(parsed) ? parsed : fallback;
    if (parsed === null || fallback === null) return fallback;
    return typeof parsed === typeof fallback && Array.isArray(parsed) === Array.isArray(fallback)
      ? parsed
      : fallback;
  } catch {
    return fallback;
  }
}

// Small controls are written synchronously so even the last keystroke survives a reload.
export function writeWork(key: string, value: unknown) {
  if (!key || removed.has(key.split(':')[0])) return;
  const name = prefix + key,
    tab = 'tab:' + name;
  try {
    const next = value === undefined ? null : JSON.stringify(value);
    const raw = localStorage.getItem(name);
    const branch = sessionStorage.getItem(tab);
    if (next !== raw && (branch !== null || (observed.has(name) && observed.get(name) !== raw))) {
      sessionStorage.setItem(tab, next ?? 'null');
      if (branch === null)
        saveProblem('Another tab changed this setup. This tab keeps its own settings until you close it.');
      return;
    }
    if (next !== raw) {
      if (next === null) localStorage.removeItem(name);
      else localStorage.setItem(name, next);
    }
    observed.set(name, next);
    sessionStorage.removeItem(tab);
  } catch {
    saveProblem();
  }
}

// Use on controls mounted with their project or track as React key.
export function useWorkField<T>(key: string, initial: T, valid?: (value: T) => boolean) {
  const [value, set] = useState<T>(() => readWork(key, initial, valid));
  const previous = useRef(value);
  useLayoutEffect(() => {
    if (!Object.is(previous.current, value)) {
      previous.current = value;
      writeWork(key, value);
    }
  }, [key, value]);
  return [value, set] as [T, (value: SetStateAction<T>) => void];
}

// Coalesce the playhead and pointer drags, always flush when hiding or switching projects.
export function useWorkSnapshot(key: string | null, value: unknown, delay = 240) {
  const state = useRef<{ data: unknown; changed: boolean }>({ data: null, changed: false });
  const timer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!key) return;
    const flush = () => {
      clearTimeout(timer.current);
      timer.current = undefined;
      if (state.current.changed) writeWork(key, state.current.data);
      state.current.changed = false;
    };
    const hidden = () => {
      if (document.hidden) flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      flush();
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [key]);
  useLayoutEffect(() => {
    if (!key) return;
    state.current = { data: value, changed: true };
    if (timer.current === undefined)
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        if (state.current.changed) writeWork(key, state.current.data);
        state.current.changed = false;
      }, delay);
  }, [key, value, delay]);
}

// Bigger edits, media attachments and undo stacks live outside the small localStorage quota.
let connection: Promise<IDBDatabase> | undefined;
function database() {
  return (connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('yap-studio-edit-history', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('work');
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Close other editor windows to update local storage.'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        connection = undefined;
      };
      resolve(db);
    };
  }).catch((e) => {
    connection = undefined;
    throw e;
  }));
}
export async function loadWorkFile<T>(key: string): Promise<T | undefined> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const r = db
      .transaction('work')
      .objectStore('work')
      .get(prefix + key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export function storeWorkFile(key: string, value: unknown) {
  return storeWorkFiles([[key, value]]);
}
export async function storeWorkFiles(entries: [string, unknown][]) {
  const db = await database();
  if (entries.some(([key]) => removed.has(key.split(':')[0]))) return;
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('work', 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    const store = tx.objectStore('work');
    try {
      for (const [key, value] of entries) {
        if (value === undefined) store.delete(prefix + key);
        else store.put(value, prefix + key);
      }
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}
export async function forgetWork(source: string) {
  removed.add(source);
  const match = prefix + source + ':';
  for (const key of observed.keys()) if (key.startsWith(match)) observed.delete(key);
  for (const [storage, start] of [
    [localStorage, match],
    [sessionStorage, 'tab:' + match],
  ] as const) {
    for (const key of Object.keys(storage)) if (key.startsWith(start)) storage.removeItem(key);
  }
  const db = await database();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('work', 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.objectStore('work').delete(IDBKeyRange.bound(match, match + '\uffff'));
  });
}
export function oneOf<const T extends string>(...choices: T[]) {
  return (value: T) => choices.includes(value);
}
