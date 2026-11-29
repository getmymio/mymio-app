'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Film, LoaderCircle, Save } from 'lucide-react';
import { api } from '@/lib/api';
import { validStudioId, videoTime, type VideoSource } from '@/lib/studio-video';
import { studioCaptureChanged, studioRecordingStatusEvent } from '@/lib/use-studio-capture-events';

type RecordingStatus = {
  enabled: boolean;
  status: 'idle' | 'checking' | 'detected' | 'importing' | 'ready' | 'failed';
  message: string;
  can_import: boolean;
};

const endpoint = '/api/studio/obs/recordings';
const actionHeaders = { 'X-Mymio-Launchpad': '1' };

function failureText(error: unknown) {
  if ((error as {status?: number})?.status === 404) {
    return 'Quit Mymio from its tray icon and reopen Mymio Live to use recording intake.';
  }
  return error instanceof Error ? error.message : 'Studio could not check for finished recordings.';
}

export function StudioObsRecordings({ active, recordings, opening, onEdit }:
  {active: boolean; recordings: VideoSource[]; opening: string; onEdit: (recording: VideoSource) => void}) {
  const [status, setStatus] = useState<RecordingStatus | null>(null);
  const [busy, setBusy] = useState<'save' | 'import' | null>(null);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const statusRead = useRef<AbortController | null>(null);
  const action = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (action.current) return;
    statusRead.current?.abort();
    const controller = new AbortController();
    statusRead.current = controller;
    try {
      const next = await api<RecordingStatus>(endpoint, { cache: 'no-store', signal: controller.signal });
      if (!controller.signal.aborted) {
        if (typeof next.enabled !== 'boolean') throw new Error('Reopen Mymio Live to use recording intake.');
        setStatus(next);
        setLoadError('');
      }
    } catch (reason) {
      if (!controller.signal.aborted) setLoadError(failureText(reason));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void refresh();
    function update() { void refresh(); }
    window.addEventListener('mymio:studio:replay-saved', update);
    window.addEventListener(studioRecordingStatusEvent, update);
    window.addEventListener('focus', update);
    return () => {
      statusRead.current?.abort();
      window.removeEventListener('mymio:studio:replay-saved', update);
      window.removeEventListener(studioRecordingStatusEvent, update);
      window.removeEventListener('focus', update);
    };
  }, [active, refresh]);
  useEffect(() => () => action.current?.abort(), []);

  async function run(task: 'save' | 'import', enabled?: boolean) {
    if (action.current) return;
    statusRead.current?.abort();
    const controller = new AbortController();
    action.current = controller;
    setBusy(task);
    const previousStatus = status;
    if (task === 'save' && previousStatus) setStatus({...previousStatus, enabled: enabled === true});
    setError('');
    let completed: VideoSource | null = null;
    try {
      const options = { headers: actionHeaders, signal: controller.signal };
      if (task === 'save') {
        const next = await api<RecordingStatus>(endpoint, { ...options, method: 'PUT', body: JSON.stringify({enabled}) });
        if (!controller.signal.aborted) setStatus(next);
      } else {
        completed = await api<VideoSource>(endpoint + '/last', { ...options, method: 'POST' });
        if (!validStudioId(completed?.id)) throw new Error('Check Recent recordings for the completed import.');
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        if (task === 'save') setStatus(previousStatus);
        setError(failureText(reason));
      }
    } finally {
      action.current = null;
      if (!controller.signal.aborted) {
        setBusy(null);
        void refresh();
        if (completed) studioCaptureChanged();
      }
    }
  }

  const checking = status?.status === 'checking' || status?.status === 'importing';
  return <details className="studio-source-connect studio-finished-recordings">
    <summary><Film size={15} aria-hidden="true"/>Finished OBS recordings
      {recordings.length > 0 && <span className="studio-recording-count">{recordings.length} recent</span>}
    </summary>
    <p>Stop recording in OBS to make the file available here. Automatic import keeps separate local copies in Studio. For long sessions, split the recording in OBS into files up to 2 GiB each.</p>
    {loadError && <p className="notice" role="alert">{loadError} <button type="button" className="sve-text-button"
      onClick={() => void refresh()}>Check recordings again</button></p>}
    {error && <p className="notice" role="alert">{error}</p>}
    {status && <div className="studio-obs-actions studio-recording-choices">
      <label><input type="checkbox" checked={status.enabled} disabled={busy !== null || !!loadError}
        onChange={event => void run('save', event.currentTarget.checked)}/>Automatically import finished recordings</label>
      {status.can_import && (status.status !== 'ready' || recordings.length === 0) && <button type="button" className="button small" disabled={busy !== null || !!loadError}
        onClick={() => void run('import')}><Save size={14}/>Import last recording</button>}
    </div>}
    {(status || busy) && <p className="studio-recording-status" role="status">
      {(checking || busy) && <LoaderCircle size={14} className="spin"/>}
      {busy === 'save' ? 'Saving preference…' : busy === 'import' ? 'Copying the finished recording into Studio…' : status?.message}
    </p>}
    {!status && !loadError && <p role="status">Checking for finished recordings…</p>}
    {recordings.length > 0 && <div className="studio-obs-saved">
      <ul aria-label="Finished OBS recordings">{recordings.map(recording => <li key={recording.id}>
        <div><strong>{recording.name}</strong><small>{videoTime(recording.duration)} · {recording.width} × {recording.height}</small></div>
        <button type="button" className="button small" disabled={!!opening}
          aria-label={'Edit recording ' + recording.name} onClick={() => onEdit(recording)}>
          {opening === recording.id ? 'Opening…' : 'Edit recording'} <ArrowRight size={14}/>
        </button>
      </li>)}</ul>
    </div>}
  </details>;
}
