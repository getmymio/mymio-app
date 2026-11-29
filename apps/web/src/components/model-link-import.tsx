'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {useJobCompletion} from '@/lib/use-job-completion';
import { Check, Link2, LoaderCircle, Search } from 'lucide-react';
import { api, type Job } from '@/lib/api';

const active = (job: Job | null) => job?.status === 'queued' || job?.status === 'running';
const failureMessage = (error: unknown) => error instanceof Error ? error.message : 'The Hugging Face source could not be checked.';
export type SpeechArchitecture = 'OmniVoice';

export function useModelSourceCheck({ online, jobs, onComplete }: {
  online: boolean; jobs: Job[]; onComplete: (job: Job) => void;
}) {
  const [job, setJob] = useState<Job | null>(null);
  const [starting, setStarting] = useState(false), [error, setError] = useState(''), [pollError, setPollError] = useState('');
  const [pollVersion, setPollVersion] = useState(0);
  const mounted = useRef(false), submission = useRef<AbortController | null>(null), completed = useRef(new Set<string>());
  const completion=useJobCompletion(job?.id,online&&active(job));
  const complete = useRef(onComplete); complete.current = onComplete;
  const report = useCallback((value: Job) => {
    setJob(value);
    if (value.status === 'complete' && !completed.current.has(value.id)) {
      completed.current.add(value.id); complete.current(value);
    }
  }, []);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; submission.current?.abort(); }; }, []);
  useEffect(() => {
    if (job || starting) return;
    const running = [...jobs].reverse().find(item => item.kind === 'catalog:link' && active(item));
    if (running) report(running);
  }, [jobs, job, starting, report]);
  useEffect(() => {
    if (!online || !active(job) || pollError) return;
    const identifier = job!.id, controller = new AbortController();
    let disposed = false, timer: ReturnType<typeof setTimeout>, deadline: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let timedOut = false;
      deadline = setTimeout(() => { timedOut = true; controller.abort(); }, 10000);
      try {
        const value = await api<Job>(`/api/jobs/${encodeURIComponent(identifier)}`, { signal: controller.signal });
        if (disposed || controller.signal.aborted) return;
        report(value);
        if (active(value)) timer = setTimeout(() => void poll(), 1500);
      } catch (failure) {
        if (!disposed && (!controller.signal.aborted || timedOut)) {
          if([404,410].includes((failure as {status?:number})?.status??0)){
            report({...job!,status:'failed',progress:null,eta_seconds:null,message:'This source-check status is no longer available. Your link is kept; retry the source check when you are ready.'});
            setPollError('');
          }else setPollError(timedOut ? 'Heart did not return the source-check status. The check may still be running.' : failureMessage(failure));
        }
      } finally { clearTimeout(deadline); }
    };
    if(completion)void poll();else timer = setTimeout(() => void poll(), 600);
    return () => { disposed = true; clearTimeout(timer); clearTimeout(deadline); controller.abort(); };
  }, [online, job?.id, job?.status, pollError, pollVersion, report,completion]);

  async function check(url: string, architecture?: SpeechArchitecture) {
    if (!online || starting || active(job) || !url.trim()) return;
    const controller = new AbortController(); submission.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 12000);
    setStarting(true); setError(''); setPollError(''); setJob(null);
    try {
      const value = await api<Job>('/api/catalog/from-link', { method: 'POST', body: JSON.stringify({ url: url.trim(), ...(architecture ? { architecture } : {}) }), signal: controller.signal });
      if (mounted.current && !controller.signal.aborted) report(value);
    } catch (failure) {
      if (mounted.current && (!controller.signal.aborted || timedOut)) setError(timedOut ? 'Heart did not confirm the source check. Retry the same link to recover an active check.' : failureMessage(failure));
    } finally {
      clearTimeout(timer); submission.current = null;
      if (mounted.current) setStarting(false);
    }
  }

  return { job, starting, error, pollError, check, busy: starting || active(job), retryStatus: () => { setPollError(''); setPollVersion(value => value + 1); } };
}

/** Inspecting a link adds metadata only. Each weight keeps its own explicit download action. */
export function ModelLinkImport({ online, jobs, onComplete }: {
  online: boolean; jobs: Job[]; onComplete: (job: Job) => void;
}) {
  const id = useId(), [url, setUrl] = useState('');
  const { job, error, pollError, check, busy, retryStatus } = useModelSourceCheck({ online, jobs, onComplete });
  useEffect(() => { const source = job?.source_url; if (source) setUrl(current => current || source); }, [job?.id, job?.source_url]);
  const inspect = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); void check(url); };

  const result = job?.result;
  const count = Array.isArray(result?.model_ids) ? result.model_ids.length : null;
  const verified = result?.counts && typeof result.counts === 'object' ? (result.counts as Record<string, unknown>).verified : null;
  return <section className="catalog-link-import" aria-labelledby={`${id}-title`}>
    <div className="catalog-link-heading"><Link2 size={20}/><div><h3 id={`${id}-title`}>Add an OmniVoice repository</h3><p>Have another model in mind? Paste its Hugging Face link to check the complete package.</p></div></div>
    <form onSubmit={inspect}>
      <label htmlFor={`${id}-url`}>Hugging Face link</label>
      <div className="catalog-link-controls"><input id={`${id}-url`} type="text" inputMode="url" autoComplete="off" spellCheck={false} maxLength={2048} placeholder="https://huggingface.co/k2-fsa/OmniVoice" value={url} onChange={event => setUrl(event.target.value)} disabled={busy} aria-describedby={`${id}-help${error ? ` ${id}-error` : ''}`} aria-invalid={Boolean(error)}/><button className="button primary" type="submit" disabled={!online || busy || !url.trim()}>{busy ? <LoaderCircle size={15} className="spin"/> : <Search size={15}/>} {busy ? 'Checking source...' : job?.status === 'failed' || error ? 'Retry source check' : 'Find model weights'}</button></div>
      <p id={`${id}-help`} className="catalog-link-help">OmniVoice requires its model configuration, text tokenizer, weights and audio tokenizer together. Standalone legacy checkpoints are not compatible.</p>
    </form>
    {error && <p id={`${id}-error`} className="catalog-link-error" role="alert">{error}</p>}
    {job && <div className={`catalog-task ${job.status}`} role="status"><div><strong>{active(job) ? <LoaderCircle size={14} className="spin"/> : job.status === 'complete' ? <Check size={14}/> : null}{job.status === 'complete' ? `${count === null ? 'Source' : `${count} weight variant${count === 1 ? '' : 's'}`} added to the library` : job.status === 'failed' ? 'Source check could not finish' : 'Checking Hugging Face files'}</strong>{typeof job.progress === 'number' && <span>{Math.round(job.progress)}%</span>}</div><p>{job.message}</p>{job.status === 'complete' && <><p>{verified === 0 ? 'No download is confirmed yet. Review the file and configuration requirements below.' : 'Compare the results below, then choose Download model for the weight you want.'}{typeof result?.remaining === 'number' && result.remaining > 0 ? ` ${result.remaining} more weights need a compatibility check; use Check matching weights below.` : ''}</p><button className="button small" type="button" onClick={() => onComplete(job)}>Show checked models</button></>}{active(job) && <progress max={100} value={job.progress ?? undefined} aria-label="Hugging Face source check progress"/>}</div>}
    {pollError && <div className="catalog-link-error" role="alert"><p>{pollError} Your link and task are kept.</p><button className="button small" type="button" disabled={!online} onClick={retryStatus}>Check task status</button></div>}
    {!online && <p className="catalog-link-help">Connect to Heart to check a link. You can still paste it here.</p>}
  </section>;
}
