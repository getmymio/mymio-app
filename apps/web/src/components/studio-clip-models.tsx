'use client';

import { useEffect, useState } from 'react';
import { API, api, type Job } from '@/lib/api';
import { validStudioId } from '@/lib/studio-video';
import type { ImportConfig, ImportRuntime } from '@/lib/voice-import';

const setupKey = 'mymio:clip-model-setup:v1:' + API;
const speech = [
  ['whisper-large-v3', 'Whisper Large v3'],
  ['whisper-large-v3-turbo', 'Whisper Large v3 Turbo'],
  ['whisper-small', 'Whisper Small'],
  ['whisper-base', 'Whisper Base'],
  ['whisper-tiny', 'Whisper Tiny'],
];
const emotions = ['distilhubert-ser', 'silero-vad'];
const events = ['yamnet'];
const problem = (error: unknown) => error instanceof Error ? error.message : 'Check the local tools and try again.';

export function ClipModels({ language, transcribe, reactions }: {
  language: string;
  transcribe: boolean;
  reactions: boolean;
}) {
  const [runtime, setRuntime] = useState<ImportRuntime | null>(null);
  const [jobId, setJobId] = useState('');
  const [job, setJob] = useState<Job | null>(null);
  const [action, setAction] = useState<'starting' | 'stopping' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  function saveJob(id: string) {
    setJobId(id);
    try {
      if (id) localStorage.setItem(setupKey, id);
      else localStorage.removeItem(setupKey);
    } catch { /* The open panel can still monitor progress without persistent storage. */ }
  }

  useEffect(() => {
    try {
      const id = localStorage.getItem(setupKey);
      if (validStudioId(id)) setJobId(id);
    } catch { /* Storage is optional. */ }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        if (jobId) {
          const task = await api<Job>('/api/jobs/' + jobId, { signal });
          if (signal.aborted) return;
          setJob(task);
          setError('');
          if (task.status === 'queued' || task.status === 'running') {
            timer = setTimeout(check, 1300);
            return;
          }
          setNotice(['complete', 'completed'].includes(task.status)
            ? 'Setup finished. Run a new scan to use the installed models.'
            : task.message || 'Setup stopped. You can retry the missing downloads.');
          saveJob('');
          return;
        }
        const config = await api<ImportConfig>('/api/voice-import/config', { signal });
        if (signal.aborted) return;
        if (!Array.isArray(config.runtime?.models)) throw Error('Studio could not read the installed models.');
        setRuntime(config.runtime);
        setError('');
      } catch (e) {
        if (signal.aborted) return;
        if (jobId && (e as { status?: number }).status === 404) {
          saveJob('');
          setNotice('Setup left the task history. Check which models are installed.');
        } else if (jobId) {
          setError('Cannot check setup progress. Retrying automatically…');
          timer = setTimeout(check, 3000);
        } else setError(problem(e));
      }
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [jobId, attempt]);

  async function install(ids: string[]) {
    if (jobId || action || runtime?.installing) return;
    setAction('starting');
    setError('');
    setNotice('');
    try {
      const task = await api<Job>('/api/voice-import/runtime/install', {
        method: 'POST', body: JSON.stringify({ model_ids: ids }),
      });
      if (!validStudioId(task.id)) throw Error('No setup receipt. Check the installed models before retrying.');
      setRuntime(null);
      setJob(task);
      saveJob(task.id);
    } catch (e) { setError(problem(e)); }
    finally { setAction(null); }
  }

  async function cancel() {
    if (action || !jobId) return;
    setAction('stopping');
    try { await api('/api/voice-import/runtime/install/' + jobId + '/cancel', { method: 'POST' }); }
    catch (e) { setError(problem(e)); }
    finally { setAction(null); }
  }

  const model = (id: string) => runtime?.models.find(m => m.id === id);
  const installed = (id: string) => Boolean(model(id)?.ready);
  const recognizer = speech.find(([id]) => installed(id))?.[1];
  const tools = runtime && (runtime.python_ready ?? runtime.ready) && (runtime.packages_ready ?? runtime.ready);
  const status = [
    transcribe ? recognizer || 'Speech model missing' : 'Transcription off',
    reactions ? (emotions.every(installed) ? 'Voice emotions ready' : 'Voice emotions missing') : 'Reactions off',
    reactions && !events.every(installed) && 'Sound events missing',
  ].filter(Boolean).join(' · ');
  function row(ids: string[], name: string, hint: string) {
    const missing = ids.filter(id => !installed(id));
    const bytes = missing.reduce((sum, id) => sum + (model(id)?.size_bytes ?? model(id)?.bytes ?? 0), 0);
    const size = bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(1) + ' GiB' : Math.ceil(bytes / 1024 ** 2) + ' MiB';
    const suffix = bytes > 0 ? ' · ' + size : '';
    return (
      <div className="cf-row cf-wrap cf-between">
        <div><strong>{name[0].toUpperCase() + name.slice(1)}</strong><small>{hint}</small></div>
        {!missing.length ? <span>Installed</span> : missing.some(id => !model(id))
          ? <span>Update Yap! to install</span>
          : <button type="button" disabled={!!action || runtime?.installing} aria-label={'Install ' + name + suffix}
              onClick={() => void install(missing)}>Install{suffix}</button>}
      </div>
    );
  }

  return (
    <div>
      <p role="status">{jobId ? job?.message || 'Checking setup progress…'
        : action === 'starting' ? 'Starting setup…'
        : runtime ? (tools ? status : 'Local audio tools need setup.')
        : error ? 'Model status unavailable.' : 'Checking local models…'}</p>
      {error && <p role="alert">{error}</p>}
      {notice && <p>{notice}</p>}
      <details>
        <summary>Speech and emotion models</summary>
        {jobId ? (
          <div className="cf-row cf-wrap">
            <progress aria-label="Model setup progress" max={100} value={job?.progress ?? undefined} />
            {typeof job?.progress === 'number' && <span>{Math.round(job.progress)}%</span>}
            <button type="button" disabled={!!action} onClick={() => void cancel()}>
              {action === 'stopping' ? 'Stopping…' : 'Stop shared setup'}
            </button>
          </div>
        ) : (
          <>
            {runtime && <>
              <p>New scans use the highest quality installed model. Downloads stay on this computer.</p>
              {row([speech[0][0]], speech[0][1], language === 'pl' ? 'Recommended for Polish. Slower on CPU.' : 'Best accuracy. Slower on CPU.')}
              {row([speech[1][0]], speech[1][1], 'Faster for long streams.')}
              {row(emotions, 'voice emotions', 'Estimates happiness and excitement from speech. Trained on English.')}
              {row(events, 'YAMNet', 'Finds laughter, screams and cheers.')}
              {!tools && <p>Setup also installs the shared audio libraries.</p>}
              {!tools && !runtime.installing && <button type="button" disabled={!!action}
                onClick={() => void install([])}>Install shared tools only</button>}
              {runtime.installing && <p>Shared setup is running. Check again when it finishes.</p>}
            </>}
            {(error || runtime?.installing) && <button type="button" onClick={() => {
              setError(''); setRuntime(null); setAttempt(n => n + 1);
            }}>Check again</button>}
          </>
        )}
      </details>
    </div>
  );
}
