'use client';
import { useEffect, useRef, useState } from 'react';
import { Radio, RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';

const path = '/api/studio/video/clip-watch';
type Watch = {
  enabled: boolean; channel: string; chat: boolean; connected: boolean; include_latest: boolean;
  checked_at: string; checking: boolean; running: boolean; progress: number;
  job_id: string; queued: number; last_source_ids: string[]; message: string;
};

export function ClipWatch({ onChanged }: { onChanged: () => void }) {
  const [status, setStatus] = useState<Watch>();
  const [channel, setChannel] = useState('');
  const [chat, setChat] = useState(true);
  const [latest, setLatest] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const changed = useRef(onChanged);
  const previous = useRef<Watch | undefined>(undefined);
  useEffect(() => { changed.current = onChanged; }, [onChanged]);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const current = await api<Watch>(path, {signal:controller.signal, cache:'no-store'});
        if (controller.signal.aborted) return;
        const before = previous.current;
        if (!before || current.channel !== before.channel || (before.connected && !current.connected)) {
          setChannel(current.channel ?? '');
          setChat(current.chat ?? true);
          setLatest(current.include_latest ?? false);
        }
        previous.current = current;
        setStatus(current);
        setPollError('');
        if (before && current.last_source_ids?.length && current.last_source_ids.join() !== before.last_source_ids?.join()) {
          changed.current();
        }
        if (current.enabled) timer = setTimeout(poll, current.checking || current.running ? 1800 : 15000);
      } catch (reason) {
        if (!controller.signal.aborted) setPollError(reason instanceof Error ? reason.message : 'Could not check monitoring.');
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [busy, refresh]);

  async function submit(action: 'start' | 'stop' | 'check' | 'skip') {
    if (busy || !status) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'skip') {
        await api('/api/studio/video/jobs/' + status.job_id + '/cancel', {method:'POST'});
      } else {
        const start = action === 'start';
        const payload = start ? {enabled:true, channel:channel.trim(), chat, include_latest:latest,
          token:token.trim() || undefined} : {enabled:false};
        const next = await api<Watch>(action === 'check' ? path + '/check' : path,
          {method:'POST', headers:{'X-Mymio-YouTube':'1'}, body:action === 'check' ? undefined : JSON.stringify(payload)});
        setStatus(next);
        if (start) {
          setLatest(false);
          setChannel(next.channel);
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not update monitoring.');
    } finally {
      setToken('');
      setBusy(false);
    }
  }

  if (!status && !pollError) return <p role="status">Checking Twitch settings…</p>;
  return <div className="cw-stack">
    {status && <>
      {status.enabled && <div className="cw-stack">
        <div className="cf-row cf-wrap cf-between">
          <strong>Watching {status.channel}{status.queued > 0 ? ' · ' + status.queued + ' waiting' : ''}</strong>
          {status.checked_at && <small>Last checked {new Date(status.checked_at).toLocaleString()}</small>}
        </div>
        <div role="status">{status.running ? status.message : status.checking ? 'Checking Twitch…' : status.message}</div>
        {status.running && <progress max={100} value={status.progress} aria-label="Preparing Twitch recording" style={{width:'100%'}}/>}
        <div className="cf-row cf-wrap">
          {status.running
            ? <button type="button" disabled={busy} onClick={()=>void submit('skip')}>Skip this recording</button>
            : <button type="button" disabled={busy || status.checking} onClick={()=>void submit('check')}>
              <RefreshCw size={14} aria-hidden/>{status.checking ? 'Checking…' : 'Check now'}
            </button>}
          <button type="button" disabled={busy} onClick={()=>void submit('stop')}>
            {status.running ? 'Stop monitoring and current job' : 'Stop monitoring'}
          </button>
        </div>
      </div>}
      <p>While Yap! is open, Clip Farm checks every five minutes, downloads new finished broadcasts and prepares clips for review. Nothing is published automatically.</p>
      {(!status.enabled || !status.connected) && <form className="cw-stack" onSubmit={e=>{e.preventDefault(); void submit('start');}}>
        <label>Twitch channel
          <input type="text" autoComplete="off" spellCheck={false} placeholder="Channel name or twitch.tv/channel"
            value={channel} required maxLength={255} onChange={e=>setChannel(e.target.value)}/>
        </label>
        <label><input type="checkbox" checked={chat} onChange={e=>setChat(e.target.checked)}/>Include chat replay and 7TV emotes</label>
        <label><input type="checkbox" checked={latest} onChange={e=>setLatest(e.target.checked)}/>Also import the latest finished broadcast</label>
        {status.connected ? <small>Using your connected Twitch session.</small> : <>
          <label>Twitch access token for this session
            <input type="password" value={token} required autoComplete="off" spellCheck={false}
              maxLength={4096} onChange={e=>setToken(e.target.value)}/>
          </label>
          <small>Connect Twitch in Yap! and refresh, or paste your Twitch OAuth token here. Clip Farm keeps it in memory for this session only.</small>
        </>}
        <small>Only monitor broadcasts you have permission to download. Full streams can take several GB each.</small>
        <div className="cf-row cf-wrap">
          <button className="cf-primary" disabled={busy || !channel.trim() || (!status.connected && !token.trim())}>
            <Radio size={15} aria-hidden/>{busy ? 'Saving…' : status.enabled ? 'Reconnect Twitch' : 'Start monitoring'}
          </button>
          {!status.connected && <>
            <button type="button" disabled={busy} onClick={()=>setRefresh(n=>n+1)}>Refresh connection</button>
            <a href="https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/" target="_blank" rel="noreferrer">Twitch token setup</a>
          </>}
        </div>
      </form>}
    </>}
    {error && <span className="cw-error" role="alert">{error}</span>}
    {pollError && <div className="cf-row cf-wrap"><span className="cw-error" role="alert">{pollError}</span>
      <button type="button" disabled={busy} onClick={()=>setRefresh(n=>n+1)}>Refresh status</button></div>}
  </div>;
}
