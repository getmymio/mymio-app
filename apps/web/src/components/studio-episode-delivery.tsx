'use client';
import {useWorkField,oneOf} from '@/lib/studio-progress';

import {useEffect,useMemo,useRef,useState} from 'react';
import {Download,ExternalLink,Film,Link2} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {streamControlApi} from '@/lib/stream-control-api';
import {comparePosition,episodeTime,type EpisodeExport} from '@/lib/studio-episode-delivery';
import {ChatDialog} from './chat-dialog';
import './studio-episode-delivery.css';

const base='/api/studio/episodes';
const headers={'X-Mymio-Production-Tools':'1'};
type Section='pack'|'review'|'compare';
type PackageResult={title:string;archive:string;artifacts:string[];warnings:string[];chapters:{second:number;title:string}[]};
type PackageJob={id:string;created_at:string;status:string;message:string;progress:number|null;eta_seconds:number|null;result:PackageResult|null};
type Note={id:string;name:string;text:string;second:number;resolved:boolean};
type Review={id:string;title:string;export_id:string;variant:'video'|'vertical';active:boolean;expires:number;comments:Note[]};
type LinkStatus={local_address:string|null;public_address:string|null;tunnel:string|null;message:string|null};
type ReviewList=LinkStatus&{reviews:Review[]};
type Library={exports:EpisodeExport[];packages:PackageJob[]};
type ReviewLink={id:string;fragment:string};

const lastReviewKey='mymio.studio.episodeReview.lastLink';
function rememberReview(link:ReviewLink|null){
  try{
    if(link)sessionStorage.setItem(lastReviewKey,JSON.stringify(link));
    else sessionStorage.removeItem(lastReviewKey);
  }catch{ /* Storage can be unavailable in a private window. */ }
}

function issue(error:unknown){return error instanceof Error?error.message:'Mymio could not finish this request.';}
function command<T>(path:string,method:string,value?:object){
  return streamControlApi<T>(base+path,{method,headers,body:value?JSON.stringify(value):undefined});
}
function nameOf(row:EpisodeExport){
  const date=row.time?new Date(row.time).toLocaleString():'';
  const format=row.format==='channel_pair'?'landscape and portrait':row.format;
  return `${row.name} · ${format} · ${episodeTime(row.duration)}${date?' · '+date:''}`;
}

export function StudioEpisodeDelivery({onClose}:{onClose:()=>void}){
  const [section,setSection]=useWorkField<Section>('episode:section','pack',oneOf('pack','review','compare'));
  const [library,setLibrary]=useState<Library|null>(null),[error,setError]=useState('');
  const [picked,setPicked]=useWorkField('episode:selected','');
  const [waiting,setWaiting]=useState(true);
  const [refresh,requestRefresh]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    void streamControlApi<Library>(base,{signal:ctl.signal}).then(response=>{
      if(ctl.signal.aborted)return;
      setLibrary(response);setWaiting(false);setError('');
    }).catch(reason=>{if(!ctl.signal.aborted){setWaiting(false);setError(issue(reason));}});
    return()=>ctl.abort();
  },[refresh]);
  const active=library?.packages.some(job=>['queued','running'].includes(job.status))??false;
  useEffect(()=>{
    if(!active)return;
    const timer=setInterval(()=>requestRefresh(value=>value+1),1800);
    return()=>clearInterval(timer);
  },[active]);
  const exportItem=library?.exports.find(row=>row.id===picked)??library?.exports[0];
  const pick=(id:string)=>setPicked(id);
  return <ChatDialog id="studio-episode-delivery" title="Episode delivery" closeLabel="Close episode delivery" onClose={onClose}>
    <div className="studio-delivery">
      <nav aria-label="Episode delivery workspaces" className="studio-delivery-nav">
        {([['pack','Build a package'],['review','Share for review'],['compare','Compare versions']] as const).map(([key,label])=>
          <button key={key} type="button" className={'button small'+(section===key?' primary':'')} aria-pressed={section===key} onClick={()=>setSection(key)}>{label}</button>)}
      </nav>
      {error&&<p role="alert">{error} <button type="button" className="text-button" onClick={()=>requestRefresh(value=>value+1)}>Retry</button></p>}
      {waiting&&!error&&<p role="status">Opening finished Studio edits…</p>}
      {library&&!library.exports.length&&<p>Export a finished edit in the Video editor. It will appear here for packaging and review.</p>}
      {library&&exportItem&&section!=='compare'&&<label className="studio-delivery-field">Finished edit<select value={exportItem.id} onChange={e=>pick(e.target.value)}>
        {library.exports.map(row=><option key={row.id} value={row.id}>{nameOf(row)}</option>)}</select></label>}
      {library&&section==='pack'&&<PackageSection key={exportItem?.id??'empty'} edit={exportItem} jobs={library.packages}
        active={active} onChange={()=>requestRefresh(value=>value+1)}/>}
      {section==='review'&&<ReviewSection edit={exportItem}/>}
      {library&&section==='compare'&&<CompareSection exports={library.exports}/>}
    </div>
  </ChatDialog>;
}

function PackageSection({edit,jobs,active,onChange}:{edit?:EpisodeExport;jobs:PackageJob[];active:boolean;onChange:()=>void}){
  const scope='episode:'+edit?.id+':';
  const [title,setTitle]=useWorkField(scope+'name',edit?.name.replace(/\.[^.]+$/,'').slice(0,100)??'');
  const [kind,setKind]=useWorkField<'publish'|'editor'>(scope+'kind','publish',oneOf('publish','editor'));
  const [clips,setClips]=useWorkField(scope+'clips','1'),[length,setLength]=useWorkField(scope+'length','45');
  const [notes,setNotes]=useWorkField(scope+'notes',true),[comments,setComments]=useState(false),[editorNote,setEditorNote]=useWorkField(scope+'editor-note','');
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
  async function act(operation:'new'|'cancel',job?:string){
    if(busy||operation==='new'&&!edit)return;
    setBusy(true);setError('');setMessage('');
    try{
      if(operation==='cancel'){
        await command('/packs/'+job+'/cancel','POST');setMessage('Stopping package creation…');
      }else{
        await command('/packs','POST',{export_id:edit!.id,title,format:kind,clips:kind==='publish'?Number(clips):0,
          clip_seconds:Number(length),transcript_notes:notes,include_comments:comments,note:editorNote});
        setMessage('Episode package queued.');
      }
      onChange();
    }catch(reason){setError(issue(reason));}
    finally{setBusy(false);}
  }
  async function draftNotes(){
    if(!edit?.has_captions||busy)return;
    setBusy(true);setError('');setMessage('');
    try{
      const result=await command<{description:string}>('/notes/'+edit.id,'POST');
      setEditorNote(result.description);setMessage('Description drafted locally. Review it before building the package.');
    }catch(reason){setError(issue(reason));}
    finally{setBusy(false);}
  }
  return <section className="studio-delivery-section" aria-label="Build an episode package">
    {edit&&<form onSubmit={e=>{e.preventDefault();void act('new');}}>
      <div className="studio-delivery-row"><label>Episode title<input value={title} maxLength={100} required onChange={e=>setTitle(e.target.value)}/></label>
        <label>Package<select value={kind} onChange={e=>setKind(e.target.value==='editor'?'editor':'publish')}>
          <option value="publish">Publishing assets</option><option value="editor">Editor handoff</option></select></label></div>
      <p>{kind==='publish'?'Includes the approved video, audio-only versions, a thumbnail and captions when available.':
        'Includes the reference render, Premiere and Final Cut XML, and the source media available for this edit.'}</p>
      {kind==='publish'&&<div className="studio-delivery-row">
        <label>Suggested portrait clips<select value={clips} onChange={e=>setClips(e.target.value)}>{[0,1,2,3].map(n=><option key={n}>{n}</option>)}</select></label>
        <label>Clip length target<select disabled={clips==='0'} value={length} onChange={e=>setLength(e.target.value)}>{[20,30,45,60,90].map(n=><option value={n} key={n}>{n} seconds</option>)}</select></label>
      </div>}
      <details><summary>Notes and review comments</summary>
        <label className="studio-delivery-check"><input type="checkbox" checked={notes} onChange={e=>setNotes(e.target.checked)}/>Include notes and timestamped quotes from captions</label>
        <label className="studio-delivery-check"><input type="checkbox" checked={comments} onChange={e=>setComments(e.target.checked)}/>Include review comments in the ZIP</label>
        {notes&&<><label>Episode notes <small>(optional)</small><textarea rows={2} maxLength={1500} value={editorNote} onChange={e=>setEditorNote(e.target.value)}/></label>
          <button type="button" className="button small" disabled={busy||!edit.has_captions} onClick={()=>void draftNotes()}>
            Draft description with local AI</button></>}
      </details>
      <div><button className="button primary" disabled={!title.trim()||active||busy}>Build episode package</button></div>
    </form>}
    {error&&<p role="alert">{error}</p>}{message&&<p role="status">{message}</p>}
    {jobs.length>0&&<div className="studio-delivery-history"><h3>Recent packages</h3>{jobs.slice(0,8).map(job=>{
      const processing=['queued','running'].includes(job.status);
      return <article key={job.id}><div><strong>{job.result?.title??(processing?'Building episode package':'Episode package')}</strong>
        <small>{new Date(job.created_at).toLocaleString()}</small></div>
        <p>{job.message}{job.eta_seconds?` About ${Math.ceil(job.eta_seconds/60)} min left.`:''}</p>
        {processing&&<><progress max={100} value={job.progress??0} aria-label="Episode package progress"/>
          <button className="button small" type="button" disabled={busy} onClick={()=>void act('cancel',job.id)}>Stop</button></>}
        {job.result&&<><a className="button small" href={mediaUrl(job.result.archive)} download><Download size={15}/>Download ZIP</a>
          {!!job.result.warnings.length&&<ul>{job.result.warnings.map(value=><li key={value}>{value}</li>)}</ul>}
          <details><summary>Package contents</summary><ul>{job.result.artifacts.map(value=><li key={value}>{value}</li>)}</ul></details></>}
      </article>;
    })}</div>}
  </section>;
}

function ReviewSection({edit}:{edit?:EpisodeExport}){
  const [results,setResults]=useState<ReviewList|null>(null);
  const [created,setCreated]=useState<ReviewLink|null>(null);
  const [selected,select]=useState(''),[confirm,setConfirm]=useState('');
  const [hours,setHours]=useWorkField('episode:expiry','48'),[variant,setVariant]=useState<'video'|'vertical'>('video');
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
  const [custom,setCustom]=useState('');
  const video=useRef<HTMLVideoElement>(null),field=useRef<HTMLInputElement>(null);
  const [watch,setWatch]=useState<{path:string;at:number}|null>(null);
  async function load(signal?:AbortSignal){
    const list=await streamControlApi<ReviewList>(base+'/reviews',{signal});
    if(!signal?.aborted)setResults(list);
  }
  const starting=results?.tunnel==='starting';
  useEffect(()=>{
    try{
      const previous=JSON.parse(sessionStorage.getItem(lastReviewKey)??'null');
      if(typeof previous?.id==='string'&&typeof previous?.fragment==='string'){
        setCreated(previous);select(previous.id);
      }
    }catch{rememberReview(null);}
  },[]);
  useEffect(()=>{
    const ctl=new AbortController();
    const refresh=()=>void load(ctl.signal).catch(reason=>{if(!ctl.signal.aborted)setError(issue(reason));});
    refresh();
    const schedule=setInterval(()=>{if(!document.hidden)refresh();},starting?1500:6500);
    return()=>{ctl.abort();clearInterval(schedule);};
  },[starting]);
  useEffect(()=>{setVariant('video');},[edit?.id]);
  const active=results?.reviews.find(row=>row.id===selected);
  const current=results?.reviews.find(row=>row.id===created?.id);
  const address=results?.public_address??results?.local_address;
  const url=created&&current?.active&&address?`${address.replace(/\/$/,'')}/episode-review/${created.id}/#${created.fragment}`:'';

  async function act(action:'create'|'tunnel'|'custom'|'revoke'|'comment',note?:Note){
    if(busy)return;
    setBusy(true);setError('');setMessage('');
    try{
      if(action==='create'&&edit){
        const result=await command<Review&{fragment:string}>('/reviews','POST',{export_id:edit.id,variant,
          title:edit.name.slice(0,100),hours:Number(hours)});
        const link={id:result.id,fragment:result.fragment};
        rememberReview(link);setCreated(link);select(result.id);setMessage('Review link created.');
      }
      if(action==='tunnel'||action==='custom')await command('/reviews/connection','POST',{url:action==='custom'?custom.trim():null});
      if(action==='revoke'&&active){
        await command('/reviews/'+active.id,'DELETE');
        if(created?.id===active.id){rememberReview(null);setCreated(null);}
        setConfirm('');setMessage('Review link closed.');
      }
      if(action==='comment'&&active&&note)await command('/reviews/'+active.id+'/comments/'+note.id,'PUT',{resolved:!note.resolved});
      await load();
    }catch(reason){setError(issue(reason));}
    finally{setBusy(false);}
  }
  async function copy(){
    try{await navigator.clipboard.writeText(url);setMessage('Review link copied.');}
    catch{field.current?.select();setMessage('The link is selected. Use Copy to share it.');}
  }
  function cue(review:Review,at:number){
    const path=mediaUrl(`/api/studio/video/exports/${review.export_id}/${review.variant}`);
    if(watch?.path===path&&video.current?.readyState){video.current.currentTime=at;return;}
    setWatch({path,at});
  }
  return <section className="studio-delivery-section" aria-label="Share an edit for review">
    {edit&&<div className="studio-delivery-row"><label>Review expires after<select value={hours} onChange={e=>setHours(e.target.value)}>
      <option value="24">24 hours</option><option value="48">2 days</option><option value="168">7 days</option></select></label>
      {edit.vertical_url&&<label>Video version<select value={variant} onChange={e=>setVariant(e.target.value==='vertical'?'vertical':'video')}>
        <option value="video">Main edit</option><option value="vertical">Portrait edit</option></select></label>}
      <button type="button" className="button primary" disabled={busy} onClick={()=>void act('create')}><Link2 size={15}/>Create review link</button></div>}
    {error&&<p role="alert">{error}</p>}{message&&<p role="status">{message}</p>}
    {url&&<div className="studio-delivery-card">
      <label>Review URL<input ref={field} value={url} readOnly onFocus={e=>e.target.select()}/></label>
      <div className="studio-delivery-row"><button className="button small" type="button" onClick={()=>void copy()}>Copy link</button>
        <a className="button small" href={url} target="_blank" rel="noreferrer"><ExternalLink size={14}/>Open review</a></div>
      {!results?.public_address&&<p>This address opens on your computer. Set up a public guest link for remote reviewers.</p>}
    </div>}
    {results?.reviews.some(row=>row.active)&&<details><summary>Remote review connection</summary>
      {!!results.public_address&&<p>Public guest address · {results.public_address}</p>}
      <p>Keep Mymio and the guest tunnel running while reviewers need access. The link only opens the selected render and its comments.</p>
      <button className="button small" disabled={busy||starting} type="button" onClick={()=>void act('tunnel')}>{starting?'Starting Cloudflare connection…':'Set up Cloudflare link'}</button>
      <div className="studio-delivery-row"><label>Existing HTTPS tunnel <small>(optional)</small><input type="url" value={custom} onChange={e=>setCustom(e.target.value)} placeholder="https://review.example.com"/></label>
        <button className="button small" disabled={busy||!custom.trim()} type="button" onClick={()=>void act('custom')}>Use this tunnel</button></div>
      {results.message&&<p role="status">{results.message}</p>}
    </details>}
    {!!results?.reviews.length&&<>
      <label>Review sessions<select value={selected} onChange={e=>{select(e.target.value);setWatch(null);setConfirm('');}}>
        <option value="">Choose a review</option>{results.reviews.map(row=><option key={row.id} value={row.id}>{row.title} · {row.active?'Open':'Closed'} · {row.comments.length} comments</option>)}</select></label>
      {active&&<div className="studio-delivery-card">
        <p>{active.active?`Access ends ${new Date(active.expires*1000).toLocaleString()}.`:'Review access is closed.'}</p>
        {active.active&&confirm!==active.id&&<button type="button" className="text-button" onClick={()=>setConfirm(active.id)}>Close review access</button>}
        {confirm===active.id&&<div className="studio-delivery-row"><button type="button" className="button" onClick={()=>setConfirm('')}>Keep open</button>
          <button type="button" className="button primary" disabled={busy} onClick={()=>void act('revoke')}>Close link</button></div>}
        {watch&&<video key={watch.path} ref={video} controls preload="metadata" src={watch.path}
          onLoadedMetadata={e=>{e.currentTarget.currentTime=Math.min(watch.at,e.currentTarget.duration);}} aria-label="Review comment preview"/>}
        {!active.comments.length&&<p>No comments yet.</p>}
        <ul className="studio-review-notes">{active.comments.map(note=><li key={note.id} data-resolved={note.resolved}>
          <button type="button" className="button small" onClick={()=>cue(active,note.second)} aria-label={'Jump to '+episodeTime(note.second)}>{episodeTime(note.second)}</button>
          <div><strong>{note.name}</strong><p>{note.text}</p></div>
          <button className="text-button" type="button" disabled={busy} onClick={()=>void act('comment',note)}>{note.resolved?'Reopen':'Resolve'}</button>
        </li>)}</ul>
      </div>}
    </>}
  </section>;
}

function CompareSection({exports}:{exports:EpisodeExport[]}){
  const [a,setA]=useWorkField('episode:a',''),[b,setB]=useWorkField('episode:b','');
  const [side,setSide]=useState<'a'|'b'>('a'),[message,setMessage]=useState('');
  const player=useRef<HTMLVideoElement>(null),switchTo=useRef({time:0,play:false});
  const A=exports.find(row=>row.id===a)??exports[1];
  const B=exports.find(row=>row.id===b)??exports[0];
  const active=side==='a'?A:B;
  const synchronized=Boolean(A&&B&&A.source_id&&A.source_id===B.source_id&&A.ranges.length&&B.ranges.length);
  const durationChange=useMemo(()=>A&&B?Math.round((B.duration-A.duration)*10)/10:0,[A,B]);
  if(!A||!B)return <p>Export at least two versions to compare them here.</p>;
  function switchSide(next:'a'|'b'){
    if(next===side||!active)return;
    const other=next==='a'?A:B;
    const result=comparePosition(active,other,player.current?.currentTime??0);
    switchTo.current={time:result.time,play:player.current?.paused===false};
    setMessage(result.kind==='nearest'?'This shot was removed in the other version. Showing the nearest kept point.':'');
    setSide(next);
  }
  return <section className="studio-delivery-section" aria-label="Compare two finished versions">
    <div className="studio-delivery-row">
      <label>Version A<select value={A.id} onChange={e=>{setA(e.target.value);switchTo.current={time:0,play:false};setMessage('');}}>
        {exports.map(row=><option key={row.id} value={row.id} disabled={row.id===B.id}>{nameOf(row)}</option>)}</select></label>
      <label>Version B<select value={B.id} onChange={e=>{setB(e.target.value);switchTo.current={time:0,play:false};setMessage('');}}>
        {exports.map(row=><option key={row.id} value={row.id} disabled={row.id===A.id}>{nameOf(row)}</option>)}</select></label>
    </div>
    <div className="studio-delivery-row"><button type="button" aria-pressed={side==='a'} className={'button'+(side==='a'?' primary':'')} onClick={()=>switchSide('a')}>Play A</button>
      <button type="button" aria-pressed={side==='b'} className={'button'+(side==='b'?' primary':'')} onClick={()=>switchSide('b')}>Play B</button>
      <span>{synchronized?'Matched by the original recording':'Matched by playback time'}</span></div>
    {message&&<p role="status">{message}</p>}
    {active&&<video key={active.id} ref={player} src={mediaUrl(active.video_url)} controls preload="metadata" aria-label={'Version '+side.toUpperCase()+' preview'}
      onLoadedMetadata={e=>{
        const node=e.currentTarget;
        const seek=switchTo.current;node.currentTime=Math.min(seek.time,Math.max(0,node.duration-.04));
        if(seek.play)void node.play().catch(()=>{});
      }}/>}
    <dl className="studio-delivery-facts"><div><dt>Duration change</dt><dd>{durationChange>0?'+':''}{durationChange} s</dd></div>
      <div><dt>Kept ranges</dt><dd>{A.ranges.length||'—'} → {B.ranges.length||'—'}</dd></div>
      <div><dt>Captions</dt><dd>{A.has_captions?'Included':'Absent'} → {B.has_captions?'Included':'Absent'}</dd></div></dl>
  </section>;
}

export function EpisodeDeliveryButton(){
  const [open,setOpen]=useState(false);
  const trigger=useRef<HTMLButtonElement>(null);
  return <><button type="button" ref={trigger} className="button" onClick={()=>setOpen(true)}><Film size={16}/>Episode delivery</button>
    {open&&<StudioEpisodeDelivery onClose={()=>{setOpen(false);requestAnimationFrame(()=>trigger.current?.focus());}}/>}
  </>;
}
