'use client';

import Link from '@/components/app-link';
import { useEffect, useState, type FormEvent } from 'react';
import { Check, Download, FolderOpen } from 'lucide-react';
import { api, type Job } from '@/lib/api';
import { FISH_DRAMA3_CHECKPOINT } from '@/lib/voice-checkpoint';
import { useHeart } from './heart-context';

type FishStatus = {
  available: boolean;
  installed: boolean;
  supported_platform: boolean;
  can_install: boolean;
  message?: string | null;
  download_bytes: number;
  backend?: string | null;
  device_name?: string | null;
  device_message?: string | null;
  can_start?: boolean | null;
  readiness_state?: string;
  memory_message?: string | null;
};

const route = '/api/fish-drama3';
const active = (job?: Job) => job?.status === 'queued' || job?.status === 'running';
const setupError = (failure: unknown) => failure instanceof Error ? failure.message : 'Fish Audio setup could not finish.';

type FishSetupJob = Job & {stage?: string; setup_source?: 'existing' | 'download'};

export function FishDrama3Setup({job, onJob}: {job?: FishSetupJob; onJob: (job: Job) => void}) {
  const {health} = useHeart();
  const online = Boolean(health);
  const [status, setStatus] = useState<FishStatus | null>(null);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [retry, setRetry] = useState(0);
  const [path, setPath] = useState('');
  const settledJob = active(job) ? undefined : job?.status;

  useEffect(() => {
    if (!online) return;
    const request = new AbortController();
    let current = true;
    setChecking(true);
    setError('');
    const timer = setTimeout(() => request.abort(), 12000);
    void api<FishStatus>(`${route}/status`, {signal: request.signal}).then(value => {
      if (current) setStatus(value);
    }).catch(failure => {
      if (current) setError(request.signal.aborted ? 'The local status check timed out. Check again before starting setup.' : setupError(failure));
    }).finally(() => {
      clearTimeout(timer);
      if (current) setChecking(false);
    });
    return () => {current = false; clearTimeout(timer); request.abort();};
  }, [online, retry, settledJob]);

  const busy = installing || active(job);
  const canInstall = online && status?.can_install && !status.available && !busy && !checking && !error;

  async function install(modelPath?: string) {
    if (!canInstall) return;
    setInstalling(true);
    setError('');
    try {
      onJob(await api<Job>(`${route}/install`, {method: 'POST', body: JSON.stringify(modelPath ? {model_path: modelPath} : {})}));
    } catch (failure) {
      setError(setupError(failure));
    } finally {
      setInstalling(false);
    }
  }

  function useLocalFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (path.trim()) void install(path.trim());
  }

  async function stopInstall() {
    if (!job || !active(job) || stopping || job.stage === 'stopping') return;
    setStopping(true);
    setError('');
    try {
      onJob(await api<Job>(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, {method: 'POST'}));
    } catch (failure) {
      setError(setupError(failure));
    } finally {
      setStopping(false);
    }
  }

  const backend = status?.backend?.toLowerCase();
  const device = backend?.startsWith('vulkan') ? 'Vulkan' : backend?.startsWith('cpu') ? 'CPU' : '';
  const needsMemoryCheck = status?.can_start === false || status?.can_start === null;
  const downloadSize = status?.download_bytes ? `about ${(status.download_bytes / 1e9).toFixed(1)} GB` : 'about 17.1 GB';

  const verified = online && !checking && !error && !busy;
  const ready = verified && status?.available && !needsMemoryCheck;
  const setupOffered = verified && status && !status.available && status.supported_platform && status.can_install;
  const phase = !online ? 'Offline' : busy ? 'Setting up…' : error ? 'Check failed' : checking || !status ? 'Checking…'
    : ready ? 'Ready' : status.available ? 'Installed' : setupOffered ? 'Not installed' : 'Unavailable';

  return <section id="fish-drama3" className="speech-engine" aria-label="Fish Audio Drama 3 setup">
    <div className="engine-copy">
      <div className="engine-heading">
        <h2>Fish Audio Drama 3</h2>
        <span className="engine-state" role="status" data-ready={!!ready}>
          {ready&&<Check size={15}/>}{phase}
          {verified && status?.available && device && ` · ${device}`}
          {verified && status?.available && device === 'Vulkan' && status.device_name && ` · ${status.device_name}`}
        </span>
      </div>
      <p>Optional for expressive dialogue. Uses your saved recordings and can run slowly on CPU.
        {' '}<a href="https://huggingface.co/fishaudio/drama-3/blob/main/LICENSE" target="_blank" rel="noreferrer">Model license</a>
      </p>
      {setupOffered && <p>Local download, {downloadSize}.</p>}
      {verified && status?.available && status.device_message && <p>{status.device_message}</p>}
      {verified && status && !status.available && status.message && <p role="status">{status.message}</p>}
    </div>
    <div className="engine-actions">
      {error && online && <button type="button" className="button small" onClick={() => setRetry(value => value + 1)}>Check status</button>}
      {verified && status?.available && <Link className="button" href={`/voices/?checkpoint=${FISH_DRAMA3_CHECKPOINT}&section=create#create-voice-profile`}>Use this model in My Voices</Link>}
      {setupOffered && <button type="button" className="button" disabled={!canInstall} onClick={() => void install()}>
        <Download size={15}/> {job?.status === 'cancelled' && job.setup_source !== 'existing' ? 'Resume Fish Audio setup' : 'Download Fish Audio Drama 3'}
      </button>}
    </div>
    <div className="engine-progress">
      {error && online && <div className="notice" role="alert">{error}</div>}
      {verified && status?.available && needsMemoryCheck &&
        <div className="notice" role="status"><p>{status.memory_message || 'Check available memory before generating speech.'}</p><button type="button" className="button small" onClick={() => setRetry(value => value + 1)}>Check memory again</button></div>}
      {setupOffered &&
          <details className="spaced">
            <summary>Use an existing model file</summary>
            <form onSubmit={useLocalFile}>
              <label>Full path to the Fish Audio Drama 3 GGUF file<input value={path} onChange={event => setPath(event.target.value)} placeholder="D:\Models\drama3.gguf" required maxLength={4096} disabled={busy}/></label>
              <p className="muted">Mymio checks the file and uses it from its current location.</p>
              <button type="submit" className="button small" disabled={!canInstall || !path.trim()}><FolderOpen size={15}/> Use model file</button>
            </form>
          </details>
      }
      {installing && <p role="status">Starting Fish Audio setup…</p>}
      {job && (!status?.available || active(job)) && <div className={`job-progress ${job.status}`} role="status">
        <strong>{active(job) ? 'Preparing Fish Audio Drama 3' : job.status === 'complete' ? 'Setup complete' : 'Setup stopped'}</strong>
        <p>{job.message}</p>
        {active(job) && <>
          <progress max={100} value={job.progress ?? undefined} aria-label="Fish Audio setup progress"/>
          <button type="button" className="button small" disabled={!online || stopping || job.stage === 'stopping'} onClick={() => void stopInstall()}>{stopping || job.stage === 'stopping' ? 'Stopping setup…' : 'Stop Fish Audio setup'}</button>
        </>}
      </div>}
    </div>
  </section>;
}
