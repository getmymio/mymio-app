/** One local pending recording. Saved references remain in Heart's data folder. */
import type {SpeechType,VoiceEmotion} from './api';
import {SPEECH_TYPES,VOICE_EMOTIONS} from './voice-samples';
export const VOICE_DRAFT_LIMIT_BYTES = 25 * 1024 * 1024;
const DATABASE = 'mymio-voice-draft';
const STORE = 'draft';
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
export type VoiceDraft = { file: File; source?:'record'|'upload'; name: string; transcript: string; gain: number; emotion?:VoiceEmotion; speech_type?:SpeechType; louder_reference?:boolean; language_id?:string; savedAt: number };
type StoredDraft = Omit<VoiceDraft, 'file'> & { audio: Blob; filename: string; lastModified: number };
let writes: Promise<void> = Promise.resolve();

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error('This browser cannot keep a recording draft. Download your WAV before leaving.')); return; }
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('The recording draft could not be saved in this browser. Download your WAV before leaving.'));
    request.onblocked = () => reject(new Error('Another Mymio tab is blocking draft storage. Close it or download your WAV before leaving.'));
  });
}

async function mutate(value: StoredDraft | null): Promise<void> {
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE, 'readwrite');
      if (value) transaction.objectStore(STORE).put(value, 'current');
      else transaction.objectStore(STORE).delete('current');
      transaction.oncomplete = () => resolve();
      transaction.onerror = transaction.onabort = () => reject(new Error('Your browser could not keep this recording draft, possibly because storage is full. Download your WAV before leaving.'));
    });
  } catch {
    throw new Error('Your browser could not keep this recording draft, possibly because storage is full. Download your WAV before leaving.');
  } finally { database.close(); }
}

export function saveVoiceDraft(draft: Omit<VoiceDraft, 'savedAt'>): Promise<void> {
  if (draft.file.size > VOICE_DRAFT_LIMIT_BYTES) return Promise.reject(new Error('Browser drafts support WAV files up to 25 MB. Download this recording before leaving, or choose a smaller reference.'));
  const value: StoredDraft = { source:draft.source, audio: draft.file, filename: draft.file.name, lastModified: draft.file.lastModified, name: draft.name.slice(0, 80), transcript: draft.transcript.slice(0, 5000), gain: draft.gain, emotion:draft.emotion??'neutral', speech_type:draft.speech_type??'normal', louder_reference:draft.louder_reference===true, language_id:draft.language_id, savedAt: Date.now() };
  const next = writes.catch(() => {}).then(() => mutate(value));
  writes = next;
  return next;
}

export function clearVoiceDraft(): Promise<void> {
  const next = writes.catch(() => {}).then(() => mutate(null));
  writes = next;
  return next;
}

export async function loadVoiceDraft(): Promise<VoiceDraft | null> {
  await writes.catch(() => {});
  const database = await openDatabase();
  let value: StoredDraft | undefined;
  try {
    value = await new Promise((resolve, reject) => {
      const request = database.transaction(STORE, 'readonly').objectStore(STORE).get('current');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error('Your recording draft could not be restored. You can still record or upload a new WAV.'));
    });
  } finally { database.close(); }
  if (!value) return null;
  if (!(value.audio instanceof Blob) || value.audio.size > VOICE_DRAFT_LIMIT_BYTES || !Number.isFinite(value.savedAt) || Date.now() - value.savedAt > MAX_AGE || typeof value.name !== 'string' || typeof value.transcript !== 'string') {
    await clearVoiceDraft(); return null;
  }
  return { source:value.source==='upload'?'upload':'record', file: new File([value.audio], typeof value.filename === 'string' ? value.filename : 'my-reference.wav', { type: value.audio.type || 'audio/wav', lastModified: value.lastModified }), name: value.name.slice(0, 80), transcript: value.transcript.slice(0, 5000), gain: Number.isFinite(value.gain) ? Math.min(2, Math.max(0.2, value.gain)) : 1, emotion:VOICE_EMOTIONS.some(item=>item.id===value.emotion)?value.emotion:'neutral', speech_type:SPEECH_TYPES.some(item=>item.id===value.speech_type)?value.speech_type:'normal', louder_reference:value.louder_reference===true, language_id:typeof value.language_id==='string'?value.language_id:'', savedAt: value.savedAt };
}
