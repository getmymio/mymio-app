'use client';

import {useEffect, useRef, useState, type FormEvent} from 'react';
import {Clapperboard, ExternalLink, FileVideo, Flag, Radio, RefreshCw, Video} from 'lucide-react';
import {api, mediaUrl} from '@/lib/api';
import {VIDEO_ACCEPT,type VideoSource} from '@/lib/studio-video';
import type {StudioSourceCue} from '@/lib/studio-markers';
import {StudioObsReplay} from './studio-obs-replay';
import './studio-stream-sources.css';

type Props = {onChooseRecording?: (cue?: StudioSourceCue) => void; onClipFile?: (file: File) => void; onEditReplay: (source: VideoSource) => void; obsRequest?: number; active?: boolean};
type Collection = 'clips' | 'markers' | 'kick';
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
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [clipBusy, setClipBusy] = useState('');
  const [download,setDownload]=useState({bytes:0,total:0});
  const [manual, setManual] = useState<{id: string; url: string} | null>(null);
  const task = useRef<AbortController | null>(null);
  const tokenTask = useRef<AbortController | null>(null);
  const path = kick ? 'kick' : 'twitch/' + collection;

  useEffect(() => {
    const request = new AbortController();
    setLoading(true); setError(''); setData(null); setManual(null);
    api<Sources>('/api/studio/platforms/' + path, {signal:request.signal, cache:'no-store'})
      .then(next => {if (!request.signal.aborted) setData(next);})
      .catch(e => {
        if (request.signal.aborted) return;
        setError(e.message);
        if (e.status === 401) setData({connected:false,channel:null});
      })
      .finally(() => {if (!request.signal.aborted) setLoading(false);});
    return () => request.abort();
  }, [version, path]);
  useEffect(() => () => {
    task.current?.abort(); task.current = null;
    tokenTask.current?.abort();
  }, []);

  async function connect(event: FormEvent) {
    event.preventDefault();
    if (connecting || !token.trim()) return;
    const controller = new AbortController();
    tokenTask.current = controller;
    setConnecting(true); setError('');
    try {
      await api('/api/launchpad/' + provider.toLowerCase(), {method:'PUT', headers:{'X-Mymio-Launchpad':'1'},
        body:JSON.stringify({token:token.trim(),studio_task:!kick&&collection==='clips'&&data?.connected?'download':collection}), signal:controller.signal});
      if (!controller.signal.aborted) {setToken(''); setVersion(v => v + 1);}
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
        if ((e as {status?:number}).status === 401) setData({connected:false,channel:null});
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
      <button type="button" className="button small" disabled={loading || !!clipBusy || connecting} onClick={() => setVersion(v => v + 1)}><RefreshCw size={14}/> Refresh</button></div>
    {loading && <p role="status">Checking {provider}…</p>}
    {error && <p role="alert" className="notice">{error}</p>}
    {allowConnect && <details key={String(data.connected)} open={!data.connected} className="studio-source-connect">
      <summary>{data.connected ? (kick?'Enable Kick broadcast details':collection==='markers'?'Enable Twitch markers':'Enable clip downloads') : 'Connect ' + provider}</summary>
      <p>{kick ? 'Read your channel title, category and live start time.' : collection === 'markers' ? 'Find timestamps you marked on your most recent Twitch archive.' : 'Browse clips made from your channel. Clip downloads need broadcaster or editor permission.'}</p>
      <form onSubmit={connect}><label>{provider} user access token<input type="password" autoComplete="off" value={token} maxLength={4096} onChange={e => setToken(e.target.value)}/></label>
        <button className="button small" disabled={!token.trim() || connecting}>{connecting ? 'Connecting…' : data.connected ? 'Update connection' : 'Connect ' + provider}</button></form>
      <p>{data.connected?'Use a token for '+data.channel+' with its existing permissions plus ':'Studio shares this channel connection with Live. The token needs '}{permission}. <a href={kick ? 'https://docs.kick.com/getting-started/generating-tokens-oauth2-flow' : 'https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/'} target="_blank" rel="noreferrer">Token setup</a></p>
    </details>}
    {data?.connected && collection === 'clips' && <>
      {!twitchClipRows.length && <p>No clips in the last seven days. A saved recording also works.</p>}
      <ul>{twitchClipRows.map(clip => <li key={clip.id}><div><strong>{clip.title}</strong><small>{clip.duration != null ? clock(clip.duration) + ' · ' : ''}{clip.views.toLocaleString()} views</small></div>
        <div className="studio-source-actions"><a className="button small" href={clip.url} target="_blank" rel="noreferrer">Watch <ExternalLink size={13}/></a>
          {clip.start != null && clip.duration && clip.video_id && onChooseRecording ? <button className="button small" onClick={() => onChooseRecording({title:clip.title, start:clip.start!, end:clip.start!+clip.duration!, source:'Twitch VOD ' + clip.video_id})}>Use VOD time</button> : null}
          {data.can_download && <button className="button primary small" disabled={!!clipBusy} onClick={() => void openClip(clip)}>{clipBusy === clip.id ? 'Preparing clip…' : onClipFile ? 'Edit clip' : 'Get MP4'}</button>}
          {clipBusy === clip.id && <button className="button small" onClick={() => {
            task.current?.abort(); task.current = null; setClipBusy('');
          }}>Cancel transfer</button>}
          {manual?.id === clip.id && <a className="button small" href={manual.url} target="_blank" rel="noreferrer">Save MP4 <ExternalLink size={13}/></a>}
        </div>{clipBusy===clip.id&&download.bytes>0&&<div className="studio-clip-progress"><progress aria-label="Clip download progress" value={download.total>0?Math.min(download.bytes,download.total):undefined} max={download.total||1}/><span>{(download.bytes/MB).toFixed(1)} MB{download.total>0?' of '+(download.total/MB).toFixed(1)+' MB':''}</span></div>}</li>)}</ul>
    </>}
    {collection === 'markers' && data?.can_read_markers && <>
      {markers.length ? <p>Choose a marker, then match it to your local recording in the video editor.</p> : <p>No markers were found on the most recent saved broadcast.</p>}
      <ul>{markers.map(m => <li key={m.video_id + '/' + m.id}><div><strong>{m.title}</strong><small>{clock(m.position)} · Twitch VOD {m.video_id}</small></div><div className="studio-source-actions">
        <a className="button small" target="_blank" rel="noreferrer" href={'https://www.twitch.tv/videos/' + m.video_id + '?t=' + Math.floor(m.position) + 's'}>Watch <ExternalLink size={13}/></a>
        {onChooseRecording && <button className="button small" onClick={() => onChooseRecording({title:m.title,start:Math.max(0,m.position-10),end:m.position+20,moment:m.position,source:'Twitch VOD '+m.video_id})}>Use marker</button>}
      </div></li>)}</ul>
    </>}
    {kick && <><p>Kick provides channel and live broadcast details. Choose your OBS recording or a clip you saved from Kick for the actual footage.</p>
      {broadcast && <div className="studio-source-broadcast"><div><strong>{broadcast.title || data?.channel}</strong><small>{broadcast.live ? 'Live now' : 'Offline'}{broadcast.category && ' · '+broadcast.category}</small></div>
        {canMarkKick && onChooseRecording && <button type="button" className="button small" onClick={() => {
          const end = Math.max(1, Math.floor((Date.now()-started)/1000));
          onChooseRecording({title:broadcast.title || 'Kick highlight',start:Math.max(0,end-30),end,moment:end,source:'Kick broadcast '+broadcast.started_at});
        }}>Mark the last 30 seconds</button>}
      </div>}
      {canMarkKick && <p>Marks use elapsed time from the start of this broadcast. Check the timing against your recording.</p>}
      {data?.can_read_channel&&(!broadcast?<p>Kick has no broadcast details for this channel yet. Refresh when the stream starts, or choose a saved recording below.</p>:broadcast.live&&!canMarkKick?<p>Kick hasn’t supplied a usable start time yet. Refresh to check again, or enter a timestamp in the video editor.</p>:null)}
    </>}
    {onChooseRecording && <div className="studio-source-local"><button className="button" onClick={() => onChooseRecording()}><FileVideo size={16}/> Choose a local recording</button></div>}
  </div>;
}

export function StudioStreamSources(props: Props) {
  const [selected, setSelected] = useState<Collection|'obs'|null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  function remember(id:Collection|'obs',replace=false){
    setSelected(id);
    const url=new URL(location.href);
    if(url.searchParams.get('source')===id)return;
    url.searchParams.set('source',id);
    if(replace)history.replaceState(history.state,'',url);
    else history.pushState(history.state,'',url);
  }
  useEffect(()=>{
    const restore=()=>{
      const id=new URL(location.href).searchParams.get('source');
      setSelected(collections.find(item=>item.id===id)?.id??'obs');
    };
    restore();window.addEventListener('popstate',restore);return()=>window.removeEventListener('popstate',restore);
  },[]);
  useEffect(()=>{if(props.obsRequest)remember('obs',true);},[props.obsRequest]);
  function chooseRecording(cue?:StudioSourceCue){
    if(cue||!props.onClipFile){props.onChooseRecording?.(cue);return;}
    fileInput.current?.click();
  }
  return <section className="studio-stream-sources panel" aria-label="Stream sources">
    <input ref={fileInput} type="file" accept={VIDEO_ACCEPT} className="sr-only" tabIndex={-1} aria-label="Local footage for Studio" onChange={event=>{
      const chosen=event.target.files?.[0];event.target.value='';if(chosen)props.onClipFile?.(chosen);
    }}/>
    <div className="studio-source-select" role="group" aria-label="Stream source">
      {collections.map(({id,label,icon:Icon}) => <button key={id} type="button" aria-pressed={selected===id} onClick={() => {if(id!==selected)remember(id);}}><Icon size={16}/>{label}</button>)}
    </div>
    <div hidden={selected!=='obs'}><StudioObsReplay active={selected==='obs'&&props.active!==false} onEdit={props.onEditReplay} onLocal={chooseRecording}/></div>
    {selected&&selected!=='obs'&&props.active!==false&&<SourceCollection key={selected} collection={selected} onChooseRecording={chooseRecording} onClipFile={props.onClipFile}/>}
  </section>;
}
