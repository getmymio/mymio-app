'use client';

import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Archive, ArrowUpRight, CalendarClock, Check, ChevronDown, Clapperboard, Download, Film,
  FolderPlus, RefreshCw, Upload, X, SquarePlay} from 'lucide-react';
import {api, mediaUrl} from '@/lib/api';
import {useLeaveWarning} from '@/lib/use-leave-warning';
import {videoTime} from '@/lib/studio-video';
import {descriptionSize, isReceipt, isSending, metadataProblem, origins, revisionOf, sortTime, stageOf,
  stages, stamp, statusText, type PublishingVideo as Video, type Stage} from '@/lib/studio-publishing';
import {ChatDialog} from './chat-dialog';
import {YouTubeConnect, type YouTubeStatus} from './studio-clip-connect';
import {Schedule, type Clip} from './studio-clip-week';
import './studio-clip-farm.css';
import './studio-publish.css';

const root='/api/studio/video/clip-week';
const headers={'X-Mymio-YouTube':'1'};
const post=<T,>(path:string, data:unknown)=>api<T>(root+path,{
  method:'POST',headers,body:data instanceof FormData?data:JSON.stringify(data),
});
type Props={
  active:boolean;
  focusVideo?:{id:string;variant:'video'|'vertical'}|null;
  onFocusHandled:()=>void;
  onOpenEditor:()=>void;
};
type Saved={item:Video;added:boolean};
type Library={items:Video[];aliases?:Pick<Video,'id'|'edit_id'|'variant'>[]};
type Draft={title:string;description:string;revision:number};
const defaults=(row:Video):Draft=>({
  title:row.title,description:row.description??'',revision:row.revision,
});
const problem=(e:unknown)=>e instanceof Error?e.message:'Could not update the library. Refresh and try again.';
const heading=(v:Video)=>[origins[v.kind],v.format,videoTime(v.duration)].filter(Boolean).join(' · ');
const publishingStatus=(v:Video,now:number)=>v.schedule_existing&&v.status==='uploading'?'Scheduling':statusText(v,now);
function displayName(v:Video) {
  if(v.source_name && ((v.kind==='edit'&&v.title==='Studio edit') || (v.kind==='local'&&v.title==='Local video')))return v.source_name;
  return v.title;
}

function VideoPreview({item}:{item:Video}) {
  const [failed,setFailed]=useState(false);
  if(item.missing)return <p className="pub-warning">The local file is missing. Choose Add MP4 and select the original file to restore it.</p>;
  return <>
    <video className="pub-player" aria-label="Video preview" controls playsInline preload="metadata"
      src={mediaUrl(item.mp4_url)} onError={()=>setFailed(true)} onLoadedMetadata={()=>setFailed(false)}/>
    {failed&&<p>Preview unavailable. Download the MP4 to check this video.</p>}
  </>;
}

export function StudioPublish({active,focusVideo,onFocusHandled,onOpenEditor}:Props) {
  const [items,setItems]=useState<Video[]>([]);
  const [loaded,setLoaded]=useState(false);
  const [stage,setStage]=useState<Stage>('all');
  const [origin,setOrigin]=useState('');
  const [query,setQuery]=useState('');
  const [chosen,select]=useState('');
  const [drafts,setDrafts]=useState<Record<string,Draft>>({});
  const [now,setNow]=useState(Date.now);
  const [channel,setChannel]=useState<YouTubeStatus>();
  const [connect,setConnect]=useState(false);
  const [lineup,setLineup]=useState<Video[]>([]);
  const [busy,setBusy]=useState('');
  const [loadError,setLoadError]=useState('');
  const [error,setError]=useState('');
  const [notice,say]=useState('');
  const [revision,refresh]=useState(0);
  const [oldest,reverse]=useState(false);
  const file=useRef<HTMLInputElement>(null);
  const room=useRef<HTMLElement>(null);
  const waiting=items.some(isSending);
  const transferring=items.some(v=>v.status==='uploading');
  const reload=useCallback(()=>refresh(n=>n+1),[]);
  const showVideo=useCallback((id:string)=>{
    setStage('all');setQuery('');setOrigin('');select(id);setError('');
  },[]);
  useLeaveWarning(!!busy || Object.keys(drafts).length>0,'This library has unsaved changes. Leave anyway?');

  // Keep editing state when switching workspaces, but never keep a preview playing.
  useEffect(()=>{
    if(!active){
      room.current?.querySelector('video')?.pause();
      setLineup([]);setConnect(false);
      return;
    }
    const controller=new AbortController();
    void api<YouTubeStatus>('/api/studio/video/youtube/status',{signal:controller.signal,cache:'no-store'})
      .then(data=>{if(!controller.signal.aborted)setChannel(data);})
      .catch(()=>{if(!controller.signal.aborted)setChannel(undefined);});
    return ()=>controller.abort();
  },[active]);

  useEffect(()=>{
    if(!active || busy)return;
    const controller=new AbortController();
    const {signal}=controller;
    let timer=0;
    async function load(){
      try{
        const result=await api<Library>(root+'/library',{cache:'no-store',signal});
        if(signal.aborted)return;
        setItems(result.items);
        setLoaded(true);setLoadError('');setNow(Date.now());
        if(focusVideo){
          const found=[...result.items,...(result.aliases??[])].find(row=>row.edit_id===focusVideo.id && row.variant===focusVideo.variant);
          if(found){showVideo(found.id);say('Opened the finished edit for review.');}
          else setError('This export is no longer available. Check the original edit and export it again.');
          onFocusHandled();
        }
      }catch(e){
        if(signal.aborted)return;
        setLoadError((e as {status?:number}).status===404?
          'Restart Yap! to load the updated publishing tools. If this continues, update the desktop app.':problem(e));
      }
      if(!signal.aborted && waiting)timer=window.setTimeout(load,transferring?2400:30000);
    }
    void load();
    const visible=()=>{if(!document.hidden)reload();};
    document.addEventListener('visibilitychange',visible);
    return ()=>{controller.abort();window.clearTimeout(timer);document.removeEventListener('visibilitychange',visible);};
  },[active,busy,revision,waiting,transferring,reload,focusVideo,onFocusHandled,showVideo]);

  useEffect(()=>{
    if(!active)return;
    const next=Math.min(...items.filter(row=>stageOf(row,now)==='upcoming').map(row=>Date.parse(row.publish_at!)));
    if(!Number.isFinite(next))return;
    const timer=window.setTimeout(()=>setNow(Date.now()),Math.min(86400000,Math.max(1,next-Date.now()+1)));
    return ()=>window.clearTimeout(timer);
  },[active,items,now]);

  const {seen,counts}=useMemo(()=>{
    const q=query.trim().toLowerCase();
    const counts=Object.fromEntries(Object.keys(stages).map(k=>[k,0])) as Record<Stage,number>;
    const seen=items.filter(row=>{
      if(origin && origin!==row.kind)return false;
      if(q && ![row.title,row.source_name,row.channel_title,row.description].some(text=>text?.toLowerCase().includes(q)))return false;
      const group=stageOf(row,now);
      counts.all++;counts[group]++;
      return stage==='all'||group===stage;
    });
    const direction=(stage==='upcoming'?!oldest:oldest)?1:-1;
    seen.sort((a,b)=>direction*(sortTime(a,stage)-sortTime(b,stage)));
    return {seen,counts};
  },[items,origin,query,stage,oldest,now]);
  const row=seen.find(v=>v.id===chosen)??seen[0];
  const detached=Object.entries(drafts).filter(([id])=>!items.some(v=>v.id===id));
  const ready=seen.filter(v=>v.status==='approved'&&!v.missing&&!drafts[v.id]);
  const plannable=seen.filter(v=>(v.status==='draft'||v.status==='approved')&&!v.missing&&!drafts[v.id]);
  const privateUploads=seen.filter(v=>v.status==='private'&&(!channel?.connected||v.channel_id===channel.channel_id));
  const changingDates=lineup[0]?.status==='private';
  const dirty=row && drafts[row.id];
  const fields=row && (dirty || defaults(row));
  const stale=dirty && (dirty.revision!==row.revision || !['available','draft'].includes(row.status));
  const invalid=fields && metadataProblem(fields.title,fields.description);
  const editable=row && !row.missing && ['available','draft','approved','rejected'].includes(row.status);
  useEffect(()=>{
    const area=room.current?.querySelector('.pub-list');
    if(!area)return;
    const selected=area.querySelector<HTMLElement>('[aria-current="true"]');
    if(!selected)return;
    const box=selected.getBoundingClientRect(),viewport=area.getBoundingClientRect();
    if(box.top<viewport.top || box.bottom>viewport.bottom)area.scrollTop+=box.top-viewport.top;
  },[row?.id,active,stage,oldest]);
  function discard(id:string) {
    setDrafts(prev=>{const next={...prev};delete next[id];return next;});
  }
  function change(values:Partial<Draft>){
    const next={...fields,...values};
    if(next.title===row.title && next.description===(row.description??''))discard(row.id);
    else setDrafts(prev=>({...prev,[row.id]:next}));
  }
  async function run(label:string, action:()=>Promise<void>){
    if(busy)return;
    setBusy(label);setError('');say('');
    try{await action();}
    catch(e){setError(problem(e));}
    finally{setBusy('');reload();}
  }
  function ingest(files:FileList|null){
    const input=files?.[0];
    if(!input)return;
    if(!/\.mp4$/i.test(input.name) || !input.size || input.size>2*1024**3){
      setError('Choose an MP4 file up to 2 GB.');return;
    }
    void run('Saving a local copy…',async()=>{
      const data=new FormData();
      data.append('file',input);
      const saved=await post<Saved>('/import',data);
      showVideo(saved.item.id);say(saved.added?'Saved as a local draft.':'Already in the library. Opened the saved copy.');
    });
  }
  function reviewAgain(item:Clip){
    setLineup([]);showVideo(item.id);
    if(item.status==='draft')return;
    void run('Opening draft…',async()=>{
      await post('/review',{...revisionOf(item),status:'draft',title:item.title,description:item.description});
      say('Back in review. Approve your changes before uploading.');
    });
  }
  function save(status:'draft'|'approved'|'rejected'){
    if(stale||invalid||!editable)return;
    void run('Saving video…',async()=>{
      let item=row;
      if(row.status==='available'){
        const source=row.edit_id?{id:row.edit_id,variant:row.variant}:{id:row.id};
        const saved=await post<Saved>(row.edit_id?'/edit':'/add',source);
        if(!saved.added){
          showVideo(saved.item.id);
          say('This video already exists. Opened the saved copy without changing it.');
          return;
        }
        item=saved.item;
        if(dirty)setDrafts(prev=>({...prev,[row.id]:{...dirty,revision:item.revision}}));
      }
      const saved=await post<Video>('/review',{...revisionOf(item),status,title:fields.title.trim(),description:fields.description});
      discard(row.id);showVideo(saved.id);
      say(status==='approved'?'Approved. Choose when to upload.':status==='draft'?'Draft saved on this computer.':'Set aside. You can restore this video later.');
    });
  }
  function chooseStage(next:Stage){
    setStage(next);select('');reverse(false);say('');setError('');
  }
  function openSchedule(videos:Video[]){
    room.current?.querySelector('video')?.pause();
    setLineup(videos);say('');setError('');
  }
  return <section className="cf-app pub-workspace" aria-label="YouTube library" ref={room}>
    <header className="pub-heading">
      <div><h2>Video library</h2><p>Finished edits, Clip Farm exports and local videos.</p></div>
      <div className="cf-row cf-wrap">
        <button onClick={()=>{room.current?.querySelector('video')?.pause();setConnect(true);}}>
          <SquarePlay size={17}/>{channel?.connected?channel.channel_title:'Connect YouTube'}<ChevronDown size={14}/>
        </button>
        {(stage==='all'||stage==='review')&&plannable.length>0&&
          <button className="cf-primary" disabled={!!busy} onClick={()=>openSchedule(plannable)}
            title="Plan saved drafts and ready videos in the current list order. Unsaved edits are excluded.">
            <CalendarClock size={16}/>Plan {plannable.length} {plannable.length===1?'release':'releases'}
          </button>}
        {stage==='history'&&privateUploads.length>0&&<button className="cf-primary" disabled={!!busy}
          onClick={()=>openSchedule(privateUploads)}><CalendarClock size={16}/>Plan private uploads ({privateUploads.length})</button>}
        <button className="cf-primary" disabled={!!busy} onClick={()=>file.current?.click()} title="Save a local MP4 up to 2 GB">
          <FolderPlus size={16}/>Add MP4
        </button>
        <input ref={file} type="file" aria-label="Add a local MP4" hidden accept="video/mp4,.mp4"
          onChange={event=>{ingest(event.currentTarget.files);event.currentTarget.value='';}}/>
      </div>
    </header>
    <div className="pub-stages" role="group" aria-label="Publishing stage">
      {(Object.keys(stages) as Stage[]).map(key=>
        <button key={key} aria-pressed={key===stage} onClick={()=>chooseStage(key)}
          className={key==='attention'&&counts[key]?'pub-alert-tab':''}>
          {stages[key]}<span>{counts[key]}</span>
        </button>)}
    </div>
    {(error||loadError)&&<div className="pub-feedback pub-warning" role="alert">
      <span>{error||loadError}</span><button onClick={()=>{setError('');reload();}}>Refresh</button>
    </div>}
    {(busy||notice)&&<div className="pub-feedback" role="status">
      {busy||notice}
      {!busy&&<button onClick={()=>say('')} aria-label="Dismiss notice"><X size={14}/></button>}
    </div>}
    {detached.map(([id,draft])=><details className="pub-recover" key={id}>
      <summary>Unsaved details from another copy</summary>
      <p>The original entry changed. Copy your text before discarding it.</p>
      <textarea aria-label="Unsaved text" readOnly value={[draft.title,draft.description].join('\n\n')}/>
      <button onClick={()=>discard(id)}>Discard unsaved text</button>
    </details>)}
    {!loaded ? (!loadError && <p role="status">Finding finished videos…</p>) :
      !items.length ? <div className="pub-empty">
        <Clapperboard size={38} strokeWidth={1.5}/><h3>Start with a finished video</h3>
        <p>Export a video in Studio or Clip Farm and it will appear here. You can also add a finished MP4 up to 2 GB from your computer.</p>
        <button onClick={onOpenEditor}>Open video editor <ArrowUpRight size={15}/></button>
        <small>You can prepare drafts before connecting a channel.</small>
      </div> :
      <div className="pub-grid">
        <div className="pub-catalog">
          <div className="pub-tools">
            <input type="search" aria-label="Search videos" placeholder="Search videos" value={query} onChange={e=>setQuery(e.target.value)}/>
            <select value={origin} aria-label="Video source" onChange={e=>setOrigin(e.target.value)}>
              <option value="">All sources</option>
              {Object.entries(origins).map(([key,label])=><option value={key} key={key}>{label}</option>)}
            </select>
            <button aria-label="Refresh library" title="Refresh library" onClick={reload} disabled={!!busy}><RefreshCw size={15}/></button>
          </div>
          <div className="cf-row cf-between pub-sort">
            <small>{seen.length} {seen.length===1?'video':'videos'}</small>
            <button onClick={()=>reverse(old=>!old)}>{stage==='upcoming'?(oldest?'Latest first':'Soonest first'):(oldest?'Oldest first':'Newest first')} ↕</button>
          </div>
          <div className="pub-list cf-scroll" role="group" aria-label="Videos">
            {seen.map(v=><button key={v.id} aria-current={row?.id===v.id} disabled={!!busy}
              onClick={()=>{select(v.id);say('');setError('');}}>
              <span className="pub-icon" data-format={v.format}><Film size={16}/></span>
              <span className="pub-row-copy"><strong title={displayName(v)}>{displayName(v)}</strong>
                <small>{heading(v)}</small>
                <small>{v.publish_at&&['queued','uploading','scheduled'].includes(v.status)?stamp(v.publish_at):stamp(v.uploaded_at||v.created_at)}</small>
              </span>
              <span className="pub-badge" data-stage={stageOf(v,now)}>{drafts[v.id]?'Unsaved':publishingStatus(v,now)}</span>
            </button>)}
          </div>
          {stage==='ready'&&ready.length>1&&<button disabled={!!busy} onClick={()=>openSchedule(ready)}>
            <CalendarClock size={16}/>Plan {ready.length} ready videos</button>}
        </div>
        {!row?<div className="pub-empty">
          <h3>{query||origin?'No matching videos':'Nothing here yet'}</h3>
          <p>{stage==='ready'?'Approve a video to schedule or upload it.':'Choose another stage or clear your filters.'}</p>
          <button onClick={()=>showVideo('')}>See all videos</button>
        </div>:<section className="pub-detail" aria-label="Video details">
          <div className="pub-body cf-scroll" key={row.id}>
            <div className="pub-file">
              <div><h3>{row.source_name}</h3><small>{heading(row)} · Created {stamp(row.created_at)}</small></div>
              {!row.missing&&<div className="cf-row">
                <a href={mediaUrl(row.mp4_url)} download><Download size={14}/>MP4</a>
                {row.srt_url&&<a href={mediaUrl(row.srt_url)} download>SRT</a>}
              </div>}
            </div>
            <VideoPreview item={row}/>
            {row.reason&&<p>{row.reason}</p>}
            {row.notes?.map((note,i)=><p key={i} className="pub-warning">{note}</p>)}
            {stale&&<div className="pub-warning" role="alert">This video changed elsewhere. Copy your edits before reloading.
              <button onClick={()=>discard(row.id)}>Reload saved details</button></div>}
            {(editable&&row.status!=='approved'&&row.status!=='rejected'||dirty)?
              <div className="pub-form">
                <label><span>Title <small>{fields.title.length}/100</small></span>
                  <input aria-label="Video title" maxLength={100} value={fields.title} disabled={!!busy}
                    onChange={e=>change({title:e.target.value})}/></label>
                <label><span>Description <small>{descriptionSize(fields.description).toLocaleString()} / 5,000 bytes</small></span>
                  <textarea aria-label="Description" rows={3} maxLength={5000} value={fields.description} disabled={!!busy}
                    onChange={e=>change({description:e.target.value})}/></label>
                {row.source_link&&!fields.description.includes(row.source_link)&&
                  <button onClick={()=>change({description:[row.source_link,fields.description].filter(Boolean).join('\n\n')})}>Include source link</button>}
                {invalid&&<p role="alert" className="pub-warning">{invalid}</p>}
              </div>:<div className="pub-receipt">
                <h3>{row.title}</h3>
                {row.description&&<p>{row.description}</p>}
                {row.channel_title&&<strong>{row.channel_title} · {publishingStatus(row,now)}</strong>}
                {row.uploaded_at&&<p>Uploaded {stamp(row.uploaded_at)}</p>}
                {row.publish_at&&<p>{row.status==='scheduled'?'Release':'Requested release'} · {stamp(row.publish_at)}</p>}
                {row.status==='scheduled'&&stageOf(row,now)==='history'?
                  <p>The scheduled time has passed. Check the current visibility in YouTube Studio.</p>:
                  row.message&&<p role="status">{row.message}</p>}
                {isSending(row)&&!row.schedule_existing&&<progress aria-label="Upload progress" value={row.progress} max={100}/>}
                {row.status==='failed'&&<p>Check your channel before retrying to avoid a second upload.</p>}
              </div>}
          </div>
          <div className="pub-actions">
            {editable&&(row.status==='available'||row.status==='draft')&&<>
              <small>Approving only marks this video ready. You’ll confirm the upload separately.</small>
              <div className="cf-row cf-wrap">
                <button className="cf-primary" disabled={!!busy||!!invalid||!!stale} onClick={()=>save('approved')}><Check size={15}/>Approve</button>
                <button disabled={!!busy||!!invalid||!!stale} onClick={()=>save('draft')}>Save draft</button>
                <button disabled={!!busy||!!invalid||!!stale} onClick={()=>save('rejected')}><Archive size={14}/>Set aside</button>
              </div>
            </>}
            {editable&&row.status==='approved'&&<div className="cf-row cf-wrap">
              <button disabled={!!busy||!!dirty} className="cf-primary" onClick={()=>openSchedule([row])}><Upload size={15}/>Upload or schedule</button>
              <button disabled={!!busy||!!dirty} onClick={()=>reviewAgain(row)}>Edit details</button>
            </div>}
            {editable&&row.status==='rejected'&&<button disabled={!!busy||!!dirty} onClick={()=>save('draft')}>Restore draft</button>}
            {isSending(row)&&<button disabled={!!busy} onClick={()=>void run('Stopping transfer…',async()=>{
              await post('/cancel',revisionOf(row));showVideo(row.id);
            })}>{row.status==='queued'?'Remove from queue':row.schedule_existing?'Stop scheduling':'Stop upload'}</button>}
            {row.status==='failed'&&!row.schedule_existing&&!row.missing&&<button disabled={!!busy} onClick={()=>openSchedule([row])}>Retry upload</button>}
            {row.status==='private'&&<button className="cf-primary" disabled={!!busy} onClick={()=>openSchedule([row])}>
              <CalendarClock size={16}/>Schedule release</button>}
            {row.status==='queued'&&row.schedule_existing&&!channel?.can_schedule_private&&
              <button disabled={!!busy} onClick={()=>setConnect(true)}>Allow scheduling</button>}
            {isReceipt(row)&&row.url&&<a href={row.url} rel="noopener noreferrer" target="_blank">Watch on YouTube <ArrowUpRight size={14}/></a>}
            {(isReceipt(row)||row.status==='failed')&&<a href="https://studio.youtube.com/" rel="noopener noreferrer" target="_blank">YouTube Studio <ArrowUpRight size={14}/></a>}
          </div>
        </section>}
      </div>}
    {active&&(connect||lineup.length>0)&&
      <ChatDialog id="studio-publish-settings" eyebrow="YAP! STUDIO" english
        title={connect?'Connect YouTube':changingDates?'Schedule private uploads':lineup.length>1?'Plan releases':'Upload or schedule'}
        onClose={()=>{setLineup([]);setConnect(false);}}>
        <div className="pub-dialog cw-main">
          {connect&&<YouTubeConnect onStatus={setChannel} manage={changingDates||!!(row?.status==='queued'&&row.schedule_existing)}/>}
          {connect&&lineup.length>0&&<button onClick={()=>setConnect(false)}>{changingDates?'Back to schedule':'Back to upload settings'}</button>}
          {lineup.length>0&&<div hidden={connect}>
            <Schedule items={lineup} channel={channel} retry={lineup[0].status==='failed'}
              connect={()=>setConnect(true)}
              edit={reviewAgain}
              done={sent=>{
                setLineup([]);showVideo(sent[0].id);reload();
                say(changingDates?'Updating dates on YouTube. Check Transfers, then Upcoming.':
                  'Queued for YouTube. Open Transfers to check progress. Keep Yap! running when uploads are due.');
              }}/>
          </div>}
        </div>
      </ChatDialog>}
  </section>;
}
