'use client';

import Link from '@/components/app-link';
import { useEffect, useState, type FormEvent } from 'react';
import { AudioLines, Check, Download, FolderOpen } from 'lucide-react';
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

  return <section id="fish-drama3" className="panel" aria-label="Fish Audio Drama 3 setup">
    <div className="panel-header"><h2>Fish Audio Drama 3</h2><AudioLines size={18}/></div>
    <div className="panel-content">
      <p>Optional local speech for expressive dialogue and voice cloning. It uses your saved recordings and can take longer to generate speech, especially on CPU.</p>
      {!online && <p className="muted" role="status">Start Mymio Heart to check this model.</p>}
      {online && checking && <p className="muted" role="status">Checking the local model…</p>}
      {error && <div className="notice" role="alert"><p>{error}</p><button type="button" className="button small" onClick={() => setRetry(value => value + 1)}>Check status</button></div>}
      {online && !checking && status?.available && <div className="section-row">
        <span className="tag success"><Check size={14}/> {needsMemoryCheck?'Installed':'Ready'}{device && ` · ${device}`}{device === 'Vulkan' && status.device_name && ` · ${status.device_name}`}</span>
        <Link className="button small" href={`/voices/?checkpoint=${FISH_DRAMA3_CHECKPOINT}&section=create#create-voice-profile`}>Use this model in My Voices</Link>
      </div>}
      {online && !checking && status?.available && status.device_message && <p className="muted">{status.device_message}</p>}
      {online && !checking && status?.available && needsMemoryCheck && status.memory_message &&
        <div className="notice" role="status"><p>{status.memory_message}</p><button type="button" className="button small" onClick={() => setRetry(value => value + 1)}>Check memory again</button></div>}
      {online && !checking && status && !status.available && !busy && <>
        {status.message && <p className="muted" role="status">{status.message}</p>}
        {status.supported_platform && status.can_install && <>
          <button type="button" className="button" disabled={!canInstall} onClick={() => void install()}><Download size={15}/> {job?.status === 'cancelled' && job.setup_source !== 'existing' ? 'Resume Fish Audio setup' : 'Download Fish Audio Drama 3'}</button>
          <p className="muted">The download is {downloadSize}. Speech is generated on this device.</p>
          <details className="spaced">
            <summary>Use an existing model file</summary>
            <form onSubmit={useLocalFile}>
              <label>Full path to the Fish Audio Drama 3 GGUF file<input value={path} onChange={event => setPath(event.target.value)} placeholder="D:\Models\drama3.gguf" required maxLength={4096} disabled={busy}/></label>
              <p className="muted">Mymio checks the file and uses it from its current location.</p>
              <button type="submit" className="button small" disabled={!canInstall || !path.trim()}><FolderOpen size={15}/> Use model file</button>
            </form>
          </details>
        </>}
      </>}
      {installing && <p role="status">Starting Fish Audio setup…</p>}
      {job && (!status?.available || active(job)) && <div className={`job-progress ${job.status}`} role="status">
        <strong>{active(job) ? 'Preparing Fish Audio Drama 3' : job.status === 'complete' ? 'Setup complete' : 'Setup stopped'}</strong>
        <p>{job.message}</p>
        {active(job) && <>
          <progress max={100} value={job.progress ?? undefined} aria-label="Fish Audio setup progress"/>
          <button type="button" className="button small" disabled={!online || stopping || job.stage === 'stopping'} onClick={() => void stopInstall()}>{stopping || job.stage === 'stopping' ? 'Stopping setup…' : 'Stop Fish Audio setup'}</button>
        </>}
      </div>}
      <p className="muted">Built with Fish Audio. <a href="https://huggingface.co/fishaudio/drama-3/blob/main/LICENSE" target="_blank" rel="noreferrer">Model license</a></p>
    </div>
  </section>;
}
