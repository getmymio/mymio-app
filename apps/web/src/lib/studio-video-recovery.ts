import { API } from './api';
import { loadWorkFile, readWork, storeWorkFiles } from './studio-progress';
import {
  firstStudioCut,
  readVideoDraft,
  restoreVideoDraft,
  writeVideoDraft,
  type VideoCut,
  type VideoDraft,
  type VideoSource,
} from './studio-video';

export type WorkView = {
  input: string;
  output: string;
  cutTitle: string;
  editing: string | null;
  selectedCut: string | null;
  inspector: 'cut' | 'tools' | 'captions' | 'export';
  position: number;
};
export type History = { past: VideoCut[][]; future: VideoCut[][] };
type Point = { time: number; draft: VideoDraft; fallback?: string };
const prefix = 'mymio:studio-video:v1:' + API + ':';
export const signature = (raw: string | null) => {
  if (!raw) return 'empty';
  let sum = 2166136261;
  for (let i = 0; i < raw.length; i++) sum = Math.imul(sum ^ raw.charCodeAt(i), 16777619);
  return raw.length + '-' + (sum >>> 0);
};
function legacy(id: string) {
  try {
    return localStorage.getItem(prefix + id);
  } catch {
    return null;
  }
}
function tabCopy(id: string) {
  try {
    return !!sessionStorage.getItem(prefix + 'tab:' + id);
  } catch {
    return false;
  }
}
const previous = new Map<string, Point>();
function remember(id: string, point: Point) {
  previous.delete(id);
  previous.set(id, point);
  // Don't keep large transcripts alive as users cycle through their library.
  if (previous.size > 2) previous.delete(previous.keys().next().value!);
}
export function readView(source: VideoSource, draft: VideoDraft) {
  const view = readWork<WorkView | null>(
    source.id + ':view',
    null,
    (v) =>
      !!v &&
      [v.input, v.output, v.cutTitle].every((f) => typeof f === 'string' && f.length <= 512) &&
      ['cut', 'tools', 'captions', 'export'].includes(v.inspector) &&
      Number.isFinite(v.position)
  );
  if (!view) return null;
  const has = (id: unknown) => draft.cuts.some((c) => c.key === id);
  return {
    ...view,
    position: Math.min(source.duration, Math.max(0, view.position)),
    selectedCut: has(view.selectedCut) ? view.selectedCut : null,
    editing: has(view.editing) ? view.editing : null,
  };
}

export async function reopenEdit(source: VideoSource, seed?: () => VideoDraft) {
  const id = source.id;
  const [file, undo] = await Promise.all([
    loadWorkFile<Point>(id + ':draft').catch(() => undefined),
    loadWorkFile<History & { current: VideoCut[] }>(id + ':undo').catch(() => undefined),
  ]);
  const original = readVideoDraft(id, firstStudioCut(source));
  const raw = legacy(id);
  const privateDraft = tabCopy(id);
  const hasSaved = privateDraft || raw !== null || file?.draft?.sourceId === id;
  const fromDisk = file?.draft?.sourceId === id && !privateDraft && (!raw || file.fallback === signature(raw));
  // An empty sequence is a valid saved edit. Carry over the source cuts only
  // when a finished copy has never had its own working draft.
  const draft = fromDisk ? restoreVideoDraft(id, file.draft, firstStudioCut(source))
    : !hasSaved && seed ? seed() : original;
  remember(id, { time: file?.time || Date.now(), draft });
  const history: History = { past: [], future: [] };
  if (undo && JSON.stringify(draft.cuts) === JSON.stringify(undo.current)) {
    const clean = (v: VideoCut[][]) =>
      Array.isArray(v)
        ? v
            .slice(0, 40)
            .filter(
              (row) =>
                Array.isArray(row) &&
                row.length <= 180 &&
                row.every(
                  (c) =>
                    c &&
                    typeof c.key === 'string' &&
                    typeof c.title === 'string' &&
                    Number.isFinite(c.start) &&
                    Number.isFinite(c.end) &&
                    c.start >= 0 &&
                    c.end > c.start &&
                    c.end <= source.duration
                )
            )
        : [];
    history.past = clean(undo.past);
    history.future = clean(undo.future);
  }
  return { draft, history, view: readView(source, draft), hasSaved };
}
export function archivePoint(id: string) {
  return loadWorkFile<Point>(id + ':previous');
}
export function forgetEdit(id: string) {
  previous.delete(id);
}
// Keep one pre-change snapshot, separate from immutable named versions. Never
// restore a prior task submission or silently replay a previous export.
export async function persistEdit(draft: VideoDraft, history?: History) {
  const id = draft.sourceId;
  const target = writeVideoDraft(draft, true);
  if (target === 'tab') return target;
  const last = previous.get(id);
  const point: Point = { draft, time: Date.now() };
  if (target === 'disk') point.fallback = signature(legacy(id));
  remember(id, point);
  const writes: [string, unknown][] = [[id + ':draft', point]];
  if (history) writes.push([id + ':undo', { ...history, current: draft.cuts }]);
  if (
    last &&
    last.draft !== draft &&
    !last.draft.pending &&
    !draft.pending &&
    JSON.stringify(last.draft) !== JSON.stringify(draft)
  ) {
    writes.push([id + ':previous', last]);
  }
  try {
    await storeWorkFiles(writes);
  } catch (error) {
    if (target === 'disk') throw error;
    return 'local-only';
  }
  return target;
}
