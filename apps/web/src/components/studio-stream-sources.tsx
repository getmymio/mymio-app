'use client';

import {useEffect, useRef, useState, type FormEvent} from 'react';
import {Clapperboard, ExternalLink, FileVideo, Flag, Radio, RefreshCw, Video} from 'lucide-react';
import {api, mediaUrl} from '@/lib/api';
import {roomMemory} from '@/lib/studio-progress';
import {VIDEO_ACCEPT,type VideoSource} from '@/lib/studio-video';
import type {StudioSourceCue} from '@/lib/studio-markers';
import {StudioObsReplay} from './studio-obs-replay';
import {CleanRecordings} from './production-capture-tools';
import {ShowTimeline} from './show-timeline';
import './studio-stream-sources.css';

type Props = {onChooseRecording?: (cue?: StudioSourceCue) => void; onClipFile?: (file: File) => void; onEditReplay: (source: VideoSource) => void; onOpenHighlight?: (cue:StudioSourceCue,source?:VideoSource)=>void; obsRequest?: number; active?: boolean};
type Collection = 'clips' | 'markers' | 'kick';
type Selection=Collection|'obs'|'show';
type Clip = {id: string; title: string; url: string; duration: number | null; views: number; video_id: string | null; start: number | null};
type Marker = {id: string; title: string; video_id: string; position: number};
type Broadcast = {title: string; category: string; started_at: string; live: boolean};
type Sources = {
  connected: boolean; channel: string | null;
  can_download?: boolean; can_read_markers?: boolean; can_read_channel?: boolean;
  clips?: Clip[]; markers?: Marker[]; broadcast?: Broadcast | null;
};
const collections = [
  {id: 'obs', label: 'OBS replay', icon: Video},
  {id: 'show', label: 'Show highlights', icon: Flag},
  {id: 'clips', label: 'Twitch clips', icon: Clapperboard},
  {id: 'markers', label: 'Twitch markers', icon: Flag},
  {id: 'kick', label: 'Kick broadcast', icon: Radio},
] as const;
const MB = 1024 * 1024;

function clock(seconds: number) {
  const n = Math.floor(seconds);
  const hh = Math.floor(n / 3600);
  return (hh ? hh + ':' : '') + String(Math.floor(n / 60) % 60).padStart(hh ? 2 : 1, '0') + ':' + String(n % 60).padStart(2, '0');
}

async function fetchClipFile(url: string, clip: Clip, signal: AbortSignal, progress:(bytes:number,total:number)=>void, headers?: HeadersInit) {
  const response = await fetch(url, {signal, headers, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error'});
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (!response.ok || !response.body || (type && type !== 'video/mp4' && type !== 'application/octet-stream')) {
    await response.body?.cancel();
    throw new Error('Twitch blocked the direct transfer. Save the MP4, then open that file in the editor.');
  }
  const maximum = 160 * MB;
  const tooLarge = 'This clip exceeds the 160 MB direct-transfer limit. Save the MP4 and open the file in the editor.';
  const total=Number(response.headers.get('Content-Length'));
  if (total > maximum) {
    await response.body.cancel();
    throw new Error(tooLarge);
  }
  const reader = response.body.getReader();
  const chunks: ArrayBuffer[] = [];
  let size = 0;
  let lastUpdate=-Infinity;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        throw new Error(tooLarge);
      }
      chunks.push(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer);
      if(performance.now()-lastUpdate>=180){lastUpdate=performance.now();progress(size,total);}
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) throw new Error('Twitch returned an empty clip. Try the original clip on Twitch.');
  if(total>0&&total!==size&&!response.headers.get('Content-Encoding'))throw new Error('The download ended early. Retry Edit clip or choose Save MP4.');
  return new File(chunks, (clip.title.replace(/[<>:"/\\|?*]/g, '').slice(0, 85) || clip.id) + '.mp4', {type:'video/mp4'});
}

function SourceCollection({collection, onChooseRecording, onClipFile}: Pick<Props,'onChooseRecording'|'onClipFile'> & {collection: Collection}) {
  const kick = collection === 'kick';
  const provider = kick ? 'Kick' : 'Twitch';
  const [data, setData] = useState<Sources | null>(null);
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [clipBusy, setClipBusy] = useState('');
  const [download,setDownload]=useState({bytes:0,total:0});
  const [manual, setManual] = useState<{id: string; url: string} | null>(null);
  const task = useRef<AbortController | null>(null);
  const tokenTask = useRef<AbortController | null>(null);
  const accessTokenInput = useRef<HTMLInputElement>(null);
  const focusReconnect = useRef(false);
  const path = kick ? 'kick' : 'twitch/' + collection;

  useEffect(() => {
    const request = new AbortController();
    setLoading(true); setLoadError('');
    api<Sources>('/api/studio/platforms/' + path, {signal:AbortSignal.any([request.signal,AbortSignal.timeout(15000)]), cache:'no-store'})
      .then(next => {
        if (request.signal.aborted) return;
        if (typeof next?.connected !== 'boolean') throw new Error('Studio could not read this source. Refresh to try again.');
        setData(next);
        setManual(previous => previous && next.connected && next.can_download && next.clips?.some(clip=>clip.id===previous.id) ? previous : null);
      })
      .catch(e => {
        if (request.signal.aborted) return;
        setLoadError(e.name==='TimeoutError' ? `${provider} took too long to respond. Refresh to try again.` : e.message);
        if (e.status === 401 || e.status === 403) {
          setData(e.status===401?{connected:false,channel:null}:null);setManual(null);
        }
      })
      .finally(() => {if (!request.signal.aborted) setLoading(false);});
    return () => request.abort();
  }, [version, path, provider]);
  useEffect(() => () => {
    task.current?.abort(); task.current = null;
    tokenTask.current?.abort();
  }, []);
  useEffect(()=>{
    if (data?.connected===false && focusReconnect.current) {
      focusReconnect.current=false;
      accessTokenInput.current?.focus();
    }
  },[data?.connected]);

  async function connect(event: FormEvent) {
    event.preventDefault();
    if (connecting || !token.trim()) return;
    const controller = new AbortController();
    tokenTask.current = controller;
    setConnecting(true); setError('');setLoadError('');
    try {
      await api('/api/launchpad/' + provider.toLowerCase(), {method:'PUT', headers:{'X-Mymio-Launchpad':'1'},
        body:JSON.stringify({token:token.trim(),studio_task:!kick&&collection==='clips'&&data?.connected?'download':collection}), signal:controller.signal});
      if (!controller.signal.aborted) {setToken(''); setData(null); setManual(null); setVersion(v => v + 1);}
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {if (!controller.signal.aborted) setConnecting(false);}
  }

  async function openClip(clip: Clip) {
    if (task.current) return;
    const controller = new AbortController(); task.current = controller;
    setClipBusy(clip.id); setDownload({bytes:0,total:0});setError(''); setManual(null);
    try {
      const endpoint = '/api/studio/platforms/twitch/clips/' + encodeURIComponent(clip.id);
      const {url} = await api<{url:string}>(endpoint + '/download',
        {signal:controller.signal, cache:'no-store'});
      if (controller.signal.aborted) return;
      setManual({id:clip.id, url});
      if (onClipFile) {
        const progress = (bytes:number,total:number) => {if(!controller.signal.aborted)setDownload({bytes,total});};
        let file: File;
        try {
          file = await fetchClipFile(url, clip, controller.signal, progress);
        } catch (error) {
          if (!(error instanceof TypeError) || controller.signal.aborted) throw error;
          setDownload({bytes:0,total:0});
          try {
            file = await fetchClipFile(mediaUrl(endpoint + '/media'), clip, controller.signal, progress, {'X-Mymio-Launchpad':'1'});
          } catch {
            throw error; // Preserve the original manual-download instructions if both routes fail.
          }
        }
        if (!controller.signal.aborted) onClipFile(file);
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        if ((e as {status?:number}).status === 401) {
          focusReconnect.current=true;setData({connected:false,channel:null});setManual(null);
        }
        setError(e instanceof TypeError
          ? 'The browser could not open the clip directly. Use Save MP4, then choose the saved recording.'
          : (e as Error).message);
      }
    } finally {
      if (task.current === controller) {setClipBusy(''); task.current = null;}
    }
  }

  const needsScope = data?.connected && (kick ? !data.can_read_channel : collection === 'markers' ? !data.can_read_markers : !data.can_download);
  const permission = kick ? 'user:read and channel:read' : collection === 'markers' ? 'user:read:broadcast or channel:manage:broadcast' : 'channel:manage:clips or editor:manage:clips to download clips';
  const allowConnect = data && (!data.connected || needsScope);
  const twitchClipRows = data?.clips ?? [];
  const markers = data?.markers ?? [];
  const broadcast = data?.broadcast;
  const started = broadcast?.started_at ? Date.parse(broadcast.started_at) : NaN;
  const canMarkKick = broadcast?.live && Number.isFinite(started) && started < Date.now();

  return <div className="studio-source-results">
    <div className="studio-source-heading"><div><h3>{kick ? 'Your Kick broadcast' : collection === 'markers' ? 'Latest Twitch broadcast markers' : 'Top Twitch clips from the last seven days'}</h3>
      {data?.connected && <p>Connected as {data.channel}.</p>}</div>
      <button type="button" className="button small" disabled={loading || !!clipBusy || connecting} onClick={() => {setError('');setVersion(v => v + 1);}}><RefreshCw size={14} className={loading?'spin':undefined}/> Refresh</button></div>
    {loading && <p role="status">{data ? `Refreshing ${provider}…` : `Checking ${provider}…`}</p>}
    {loadError && <p role="alert" className="notice">{data?.connected ? 'Showing the last loaded results. ' : ''}{loadError}</p>}
    {error && <p role="alert" className="notice">{error}</p>}
    {allowConnect && <details key={String(data.connected)} open={!data.connected} className="studio-source-connect">
      <summary>{data.connected ? (kick?'Enable Kick broadcast details':collection==='markers'?'Enable Twitch markers':'Enable clip downloads') : 'Connect ' + provider}</summary>
      <p>{kick ? 'Read your channel title, category and live start time.' : collection === 'markers' ? 'Find timestamps you marked on your most recent Twitch archive.' : 'Browse clips made from your channel. Clip downloads need broadcaster or editor permission.'}</p>
      <form onSubmit={connect}><label>{provider} user access token<input ref={accessTokenInput} type="password" autoComplete="off" value={token} maxLength={4096} onChange={e => setToken(e.target.value)}/></label>
        <button className="button small" disabled={!token.trim() || connecting}>{connecting ? 'Connecting…' : data.connected ? 'Update connection' : 'Connect ' + provider}</button></form>
      <p>{data.connected?'Use a token for '+data.channel+' with its existing permissions plus ':'Studio shares this channel connection with Live. The token needs '}{permission}. <a href={kick ? 'https://docs.kick.com/getting-started/generating-tokens-oauth2-flow' : 'https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/'} target="_blank" rel="noreferrer">Token setup</a></p>
    </details>}
    {data?.connected && collection === 'clips' && <>
      {!twitchClipRows.length && <p>No clips in the last seven days. You can still choose a saved recording.</p>}
      <ul aria-label="Twitch clips">{twitchClipRows.map(clip => <li key={clip.id}><div className="studio-source-item"><strong>{clip.title}</strong><small>{clip.duration != null ? clock(clip.duration) + ' · ' : ''}{clip.views.toLocaleString()} views</small></div>
        <div className="studio-source-actions"><a className="button small" href={clip.url} target="_blank" rel="noreferrer">Watch <ExternalLink size={13}/></a>
          {clip.start != null && clip.duration && clip.video_id && onChooseRecording ? <button className="button small" title="Use this clip’s timestamp with a local recording" onClick={() => onChooseRecording({title:clip.title, start:clip.start!, end:clip.start!+clip.duration!, source:'Twitch VOD ' + clip.video_id})}>Use VOD time</button> : null}
          {data.can_download && <button type="button" className={`button small${manual?.id===clip.id&&!clipBusy?'':' primary'}`} disabled={!!clipBusy||connecting} data-studio-clip-action onClick={() => void openClip(clip)}>{clipBusy === clip.id ? 'Preparing clip…' : onClipFile ? 'Edit clip' : 'Get MP4'}</button>}
          {clipBusy === clip.id && <button type="button" className="button small" onClick={event => {
            task.current?.abort(); task.current = null; setClipBusy('');
            const edit=event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('[data-studio-clip-action]');
            requestAnimationFrame(()=>edit?.focus());
          }}>Cancel transfer</button>}
          {manual?.id === clip.id && <a className={`button small${clipBusy?'':' primary'}`} href={manual.url} target="_blank" rel="noreferrer">Save MP4 <ExternalLink size={13}/></a>}
        </div>{clipBusy===clip.id&&<div className="studio-clip-progress"><progress aria-label="Clip download progress" value={download.total>0?Math.min(download.bytes,download.total):undefined} max={download.total||1}/>
          {download.bytes>0?<span>{(download.bytes/MB).toFixed(1)} MB{download.total>0?' of '+(download.total/MB).toFixed(1)+' MB':''}</span>:<span role="status">Preparing {clip.title} for the editor…</span>}
        </div>}</li>)}</ul>
    </>}
    {collection === 'markers' && data?.can_read_markers && <>
      {markers.length ? <p>Choose a marker, then match it to your local recording in the video editor.</p> : <p>No markers were found on the most recent saved broadcast. Open a local recording to set your own marks.</p>}
      <ul aria-label="Twitch markers">{markers.map(m => <li key={m.video_id + '/' + m.id}><div className="studio-source-item"><strong>{m.title}</strong><small>{clock(m.position)} · Twitch VOD {m.video_id}</small></div><div className="studio-source-actions">
        <a className="button small" target="_blank" rel="noreferrer" href={'https://www.twitch.tv/videos/' + m.video_id + '?t=' + Math.floor(m.position) + 's'}>Watch <ExternalLink size={13}/></a>
        {onChooseRecording && <button className="button small" onClick={() => onChooseRecording({title:m.title,start:Math.max(0,m.position-10),end:m.position+20,moment:m.position,source:'Twitch VOD '+m.video_id})}>Use marker</button>}
      </div></li>)}</ul>
    </>}
    {kick && <><p>Use Kick’s live timestamp with an OBS recording or a clip you saved from Kick.</p>
      {broadcast && <div className="studio-source-broadcast"><div><strong>{broadcast.title || data?.channel}</strong><small>{broadcast.live ? 'Live now' : 'Offline'}{broadcast.category && ' · '+broadcast.category}</small></div>
        {canMarkKick && onChooseRecording && <button type="button" className="button small" onClick={() => {
          const end = Math.max(1, Math.floor((Date.now()-started)/1000));
          onChooseRecording({title:broadcast.title || 'Kick highlight',start:Math.max(0,end-30),end,moment:end,source:'Kick broadcast '+broadcast.started_at});
        }}>Mark the last 30 seconds</button>}
      </div>}
      {canMarkKick && <p>Marks use elapsed time from the start of this broadcast. Check the timing against your recording.</p>}
      {data?.can_read_channel&&(!broadcast?<p>Kick has no broadcast details for this channel yet. Refresh when the stream starts, or choose a saved recording below.</p>:broadcast.live&&!canMarkKick?<p>Kick hasn’t supplied a usable start time yet. Refresh to check again, or enter a timestamp in the video editor.</p>:null)}
    </>}
  </div>;
}

export function StudioStreamSources(props: Props) {
  const [selected, setSelected] = useState<Selection|null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(()=>{
    if(selected&&props.active!==false)try{localStorage.setItem(roomMemory+':provider',selected);}catch{/* Optional preference. */}
  },[selected,props.active]);
  function remember(id:Selection,replace=false){
    setSelected(id);
    const url=new URL(location.href);
    if(url.searchParams.get('source')===id)return;
    url.searchParams.set('source',id);
    if(replace)history.replaceState(history.state,'',url);
    else history.pushState(history.state,'',url);
  }
  useEffect(()=>{
    if(props.active===false)return;
    const restore=()=>{
      const id=new URL(location.href).searchParams.get('source');
      setSelected(collections.find(item=>item.id===id)?.id??'obs');
    };
    restore();window.addEventListener('popstate',restore);return()=>window.removeEventListener('popstate',restore);
  },[props.active]);
  useEffect(()=>{if(props.obsRequest)remember('obs',true);},[props.obsRequest]);
  function chooseRecording(cue?:StudioSourceCue){
    if(cue||!props.onClipFile){props.onChooseRecording?.(cue);return;}
    fileInput.current?.click();
  }
  return <section className="studio-stream-sources panel" aria-label="Stream sources">
    <input ref={fileInput} type="file" accept={VIDEO_ACCEPT} className="sr-only" tabIndex={-1} aria-label="Local footage for Studio" onChange={event=>{
      const chosen=event.target.files?.[0];event.target.value='';if(chosen)props.onClipFile?.(chosen);
    }}/>
    <div className="studio-source-toolbar">
      <div className="studio-source-select" role="group" aria-label="Stream source">
        {collections.map(({id,label,icon:Icon}) => <button key={id} type="button" aria-pressed={selected===id} onClick={() => {if(id!==selected)remember(id);}}><Icon aria-hidden="true" size={16}/>{label}</button>)}
      </div>
      {(props.onChooseRecording||props.onClipFile)&&<button type="button" className="button small studio-source-local" onClick={()=>chooseRecording()}><FileVideo size={15} aria-hidden="true"/>Choose a local recording</button>}
    </div>
    <div hidden={selected!=='obs'}><StudioObsReplay active={selected==='obs'&&props.active!==false} onEdit={props.onEditReplay}/>
      {selected==='obs'&&props.active!==false&&<CleanRecordings/>}
    </div>
    {selected==='show'&&props.active!==false&&props.onOpenHighlight&&<ShowTimeline onOpen={props.onOpenHighlight}/>}
    {selected&&selected!=='obs'&&selected!=='show'&&props.active!==false&&<SourceCollection key={selected} collection={selected} onChooseRecording={chooseRecording} onClipFile={props.onClipFile}/>}
  </section>;
}
