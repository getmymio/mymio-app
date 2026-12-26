'use client';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Download, Link2, LoaderCircle, MessagesSquare } from 'lucide-react';
import { api, type Job } from '@/lib/api';
import type { LibraryStart } from './studio-clip-library';
import { parseVideoTime, validStudioId, videoTime, type VideoSource } from '@/lib/studio-video';

const base = '/api/studio/video';
const storageKey = 'studio:clip-farm:twitch-job';
const clipsLink = /^(?:https?:\/\/)?(?:(?:www|m|go)\.)?twitch\.tv\/([a-z0-9_]{1,25})\/clips\/?(?:[?#][^\s]*)?$/i;
const vodLink = /^(?:(?:https?:\/\/)?(?:(?:www|m|go)\.)?twitch\.tv\/(?:videos|[a-z0-9_]+\/video)\/)?[1-9][0-9]{0,18}\/?(?:[?#][^\s]*)?$/i;
const message = (e: unknown) => e instanceof Error ? e.message : 'Unable to open this recording.';

function youtubeVideo(value: string) {
  if (!value || /[\s\\]/.test(value)) return '';
  try {
    const link = new URL(value.includes('://') ? value : 'https://' + value);
    if (link.protocol !== 'https:' || link.port || link.username || link.password || link.searchParams.getAll('v').length > 1) return '';
    const path = link.pathname.replace(/\/$/, '');
    const id = link.hostname === 'youtu.be' ? path.slice(1)
      : !/^(?:(?:www|m|music)\.)?youtube\.com$/.test(link.hostname) ? ''
      : path === '/watch' ? link.searchParams.get('v')
      : /^\/(?:shorts|live|embed)\/([^/]+)$/.exec(path)?.[1];
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? 'https://www.youtube.com/watch?v=' + id : '';
  } catch { return ''; }
}

export function pendingImport() {
  try {
    const id = sessionStorage.getItem(storageKey);
    if (validStudioId(id)) return id;
  } catch { /* Progress still works in this panel. */ }
  return '';
}

function remember(id: string) {
  try {
    if (id) sessionStorage.setItem(storageKey, id);
    else sessionStorage.removeItem(storageKey);
  } catch { /* Storage may be disabled. */ }
}

function linkedTime(link: string) {
  const query = new URLSearchParams(link.split('?')[1]?.split('#')[0]);
  const fragment = new URLSearchParams(link.split('#')[1]);
  const value = query.get('t') ?? query.get('start') ?? fragment.get('t') ?? fragment.get('start');
  const parts = value?.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/i);
  if (!parts) return 0;
  const seconds = Number(parts[1] || 0)*3600 + Number(parts[2] || 0)*60 + Number(parts[3] || 0);
  return seconds < 172800 ? seconds : 0;
}

type Props = {
  back: () => void;
  initialChannel: string;
  onSaved: (start:LibraryStart) => void;
  onOpen: (source: VideoSource, parts?: VideoSource[]) => void;
  prepare?: boolean;
  onPrepared?: (message:string) => void;
  freshId: () => string;
};

export function TwitchImport({back, onOpen, freshId, initialChannel, onSaved, prepare=false, onPrepared}: Props) {
  const [url, setUrl] = useState(initialChannel ? 'https://www.twitch.tv/'+initialChannel+'/clips' : '');
  const [token, setToken] = useState('');
  const channel = clipsLink.exec(url.trim())?.[1].toLowerCase();
  const youtube = youtubeVideo(url.trim());
  const twitch = vodLink.test(url.trim());
  const [shorts, setShorts] = useState(prepare);
  const [quality, setQuality] = useState('source');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [chat, setChat] = useState(true);
  const [emotes, setEmotes] = useState(true);
  const [error, fail] = useState('');
  const [working, submitting] = useState(false);
  const [jobId, track] = useState(pendingImport);
  const [job, show] = useState<Job | null>(null);
  const [stopping, stop] = useState(false);
  const [retry, refresh] = useState(0);
  const [offline, setOffline] = useState(false);
  const open = useRef(onOpen);
  open.current = onOpen;
  const saved = useRef(onSaved);
  saved.current = onSaved;
  const prepared = useRef(onPrepared);
  prepared.current = onPrepared;
  const time = linkedTime(url);
  const start = from.trim() ? parseVideoTime(from) : 0;
  const end = to.trim() ? parseVideoTime(to) : null;

  function reset() {
    remember('');
    track('');
    stop(false);
    setOffline(false);
    show(null);
  }

  useEffect(() => {
    if (!jobId) return;
    let timer: number;
    const controller = new AbortController();
    const options = {signal: controller.signal, cache: 'no-store' as const};
    async function poll() {
      try {
        const current = await api<Job>('/api/jobs/' + jobId, options);
        if (controller.signal.aborted) return;
        if (!['studio_video_twitch','studio_video_youtube'].includes(current.kind) || current.id !== jobId)
          throw Error('The saved import could not be found. Check Recent recordings.');
        show(current);
        if (current.status === 'complete') {
          if (typeof current.result?.channel === 'string') {
            remember('');
            saved.current({channel:current.result.channel, message:current.message,
              warning:typeof current.result.warning === 'string' ? current.result.warning : ''});
            return;
          }
          const id = current.result?.source_id;
          if (!validStudioId(id)) throw Error('Open the saved video from Recent recordings.');
          const parts = current.result?.source_ids;
          const all = Array.isArray(parts) && parts.length > 1
            ? (await api<{sources:VideoSource[]}>(base + '/sources', options)).sources
              .filter(s => s.twitch?.group === id).sort((a,b) => a.twitch!.start - b.twitch!.start)
            : [];
          const recording = all.find(s => s.id === id) ?? await api<VideoSource>(base + '/sources/' + id, options);
          if (controller.signal.aborted) return;
          open.current(recording, all);
          remember('');
          if (current.result?.prepared !== undefined) prepared.current?.(current.message);
        } else if (['queued','running'].includes(current.status)) {
          timer = window.setTimeout(poll, 1100);
        } else {
          reset();
          fail(current.message || 'Import stopped. Try a different link.');
        }
      } catch (e) {
        if (controller.signal.aborted) return;
        setOffline(true);
        fail(message(e));
      }
    }
    void poll();
    return () => {controller.abort(); window.clearTimeout(timer);};
  }, [jobId, retry]);

  async function submit() {
    if (jobId || working) return;
    if (!channel && !youtube && !twitch) return fail('Paste a YouTube video, Short, completed stream, Twitch VOD or Twitch clips page.');
    if (!channel && ![start, end ?? 0].every(t => Number.isInteger(t) && t >= 0 && t <= 172800))
      return fail('Use whole seconds or a time like 1:24:30, up to 48 hours.');
    if (!channel && end !== null && end <= start) return fail('End time must be after the start time.');
    if (youtube && end !== null && end - start > 14400) return fail('Choose up to four hours of this YouTube recording.');
    submitting(true);
    fail('');
    try {
      const recording = {url:youtube || url.trim(), start, end, quality, prepare:shorts || undefined};
      const created = await api<Job>(base + (youtube ? '/clip-youtube' : channel ? '/clip-twitch/clips' : '/clip-twitch'), {
        method:'POST', headers:{'X-Mymio-Request-Id': freshId()},
        body:JSON.stringify(channel ? {url:url.trim(),token:token.trim() || undefined}
          : youtube ? recording : {...recording, chat, seven_tv:chat && emotes}),
      });
      if (!validStudioId(created.id)) throw Error('Yap! did not return an import job. Check Recent recordings.');
      remember(created.id);
      track(created.id);
    } catch (e) { fail(message(e)); }
    finally { setToken(''); submitting(false); }
  }

  async function cancel() {
    if (!jobId || stopping) return;
    stop(true);
    try { await api(base + '/jobs/' + jobId + '/cancel', {method:'POST'}); }
    catch (e) { fail(message(e)); stop(false); }
  }

  if (jobId) return <div className="cf-processing">
    <LoaderCircle className="spin" size={32} />
    <h3 role="status">{offline ? 'Couldn’t check progress' : stopping ? 'Stopping import…' : job?.message || 'Opening recording…'}</h3>
    <progress aria-label="Recording import" max={100} value={job?.progress ?? 0}/>
    <span>{job?.progress ?? 0}%{job?.eta_seconds ? ' · About ' + videoTime(job.eta_seconds) + ' left' : ''}</span>
    <p>Keep Yap! running. You can close this panel and reopen Clip Farm to check progress.</p>
    {error && <p role="alert">{error}</p>}
    {offline ? <div className="cf-row">
      <button onClick={()=>{ reset(); fail('Check Recent recordings before starting another import.'); }}>Back</button>
      <button className="cf-primary" onClick={()=>{fail('');setOffline(false);refresh(n=>n+1);}}>Check again</button>
    </div> : <button disabled={stopping || job?.status === 'complete'} onClick={()=>void cancel()}>Cancel import</button>}
  </div>;

  return <div className="cf-vod-shell cf-scroll">
    <form className="cf-vod" onSubmit={e=>{e.preventDefault();void submit();}}>
      <div className="cf-row"><Link2 size={22}/><h3>Import from YouTube or Twitch</h3></div>
      <p>Use a public video, finished stream or clips you have permission to download.</p>
      <label>YouTube video, Twitch VOD link or channel clips page
        <input autoFocus autoComplete="off" spellCheck={false} maxLength={2048} value={url}
          placeholder="Paste a YouTube or Twitch link"
          onChange={e=>{setUrl(e.target.value);setToken('');fail('');}}/>
      </label>
      {channel ? <>
        <div className="cf-vod-chat" role="status">
          <h4>All public clips from {channel}</h4>
          <p>We’ll check the full channel history, even if your link has a date filter. Each clip downloads separately at the best available quality.</p>
          <p>Find them in Saved clips → Twitch originals. Large channels can use many gigabytes. Stop anytime and paste the same link to skip saved clips.</p>
        </div>
        <details className="cf-clip-access" open={!!initialChannel || !!error}>
          <summary>Twitch access for larger channels</summary>
          <p>Yap! uses your connected Twitch session when available. If Twitch limits the public list, enter a Twitch access token to fetch more pages.</p>
          <label>Access token for this import only
            <input type="password" autoComplete="off" spellCheck={false} maxLength={4096}
              value={token} placeholder="Optional" onChange={e=>setToken(e.target.value)}/>
          </label>
        </details>
      </> : <>
      <div className="cf-vod-range">
        <label>Quality<select value={quality} onChange={e=>setQuality(e.target.value)}>
          <option value="source">Source · best available</option>
          {['1080p60','720p60','720p','480p','360p','160p'].map(q=><option key={q}>{q}</option>)}
        </select></label>
        <label>Start time<input value={from} placeholder="0:00" onChange={e=>setFrom(e.target.value)}/></label>
        <label>End time<input value={to} placeholder="End of video" onChange={e=>setTo(e.target.value)}/></label>
      </div>
      {time > 0 && time !== start && <button type="button" onClick={()=>setFrom(videoTime(time))}>Start at {videoTime(time)}</button>}
      <small>Leave both times blank for the full recording. {youtube ? 'YouTube imports support up to four hours and 32 GiB.' : twitch ? 'Long streams and busy chats are split into parts in Recent recordings.' : ''}</small>
      <div className="cf-vod-chat">
        {twitch && <label><input type="checkbox" checked={chat} onChange={e=>setChat(e.target.checked)}/>Download chat replay</label>}
        {twitch && chat && <>
          <label><input type="checkbox" checked={emotes} onChange={e=>setEmotes(e.target.checked)}/>Include channel and global 7TV emotes</label>
          <small><MessagesSquare size={14}/> Chat helps find highlights. You decide whether viewers see it in exported clips.</small>
        </>}
        <label><input type="checkbox" checked={shorts} onChange={e=>setShorts(e.target.checked)}/>Prepare Shorts after import</label>
        {shorts && <small>Find highlights and prepare clips for review. Nothing is published automatically.</small>}
      </div>
      </>}
      {(youtube || twitch || channel) && <small>Yap! installs {youtube ? 'the YouTube downloader' : 'TwitchDownloader'} on first use if needed.</small>}
      {error && <div role="alert">{error}</div>}
      <div className="cf-row cf-between">
        <button type="button" disabled={working} onClick={back}><ArrowLeft size={15}/>Back</button>
        {channel && <button type="button" disabled={working} onClick={()=>onSaved({channel})}>View saved clips</button>}
        <button type="submit" className="cf-primary" disabled={working || !url.trim()}><Download size={16}/>{working?'Starting…':channel?'Download all clips':shorts?'Import and prepare':'Import recording'}</button>
      </div>
    </form>
  </div>;
}
