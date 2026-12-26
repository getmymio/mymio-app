'use client';

import {useEffect, useRef, useState} from 'react';
import {Check, ClipboardList, Clock3, ExternalLink, Film, Plus, RefreshCw, Trash2} from 'lucide-react';
import {api, mediaUrl} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {streamControlApi} from '@/lib/stream-control-api';
import {parseVideoTime, validStudioId, videoTime} from '@/lib/studio-video';
import './show-recap.css';

const base='/api/production/show-recap';
const headers={'X-Mymio-Production-Tools':'1'};
type Show={id:string;title:string;started_at:string;ended_at:string|null};
type Source={id:string;name:string;duration:number;media_url:string};
type Kind='highlight'|'tip'|'chat'|'poll'|'output'|'audience';
type Moment={id:string;kind:Kind;title:string;description:string;show_seconds:number;recordings:Record<string,number>};
type Task={id:string;title:string;event_id:string|null;done:boolean};
type Metrics={chat_messages:number|null;tips:number|null;polls:number|null;output_changes:number|null;sampled_dropped_frames:number|null};
type Recap={show:Show;recordings:Source[];matched_source:string|null;events:Moment[];checklist:Task[];metrics:Metrics;
  audience_peaks?:Record<string,number|null>};
const labels:Record<Kind,string>={highlight:'Highlight',tip:'Tip',chat:'Chat',poll:'Poll',output:'Output',audience:'Audience'};
const audienceLabels={twitch:'Twitch',kick:'Kick',youtube:'YouTube'};
const measure:{field:keyof Metrics;label:string;help:string}[]=[
  {field:'chat_messages',label:'Chat messages',help:'Messages received by Mymio during this timeline.'},
  {field:'tips',label:'Recorded tips',help:'Tips still in the local donation history. Test alerts are excluded.'},
  {field:'polls',label:'Closed polls',help:'Completed Mymio chat polls captured while the timeline was running.'},
  {field:'output_changes',label:'Output events',help:'Changes that Mymio observed in OBS or its connected relay.'},
  {field:'sampled_dropped_frames',label:'Dropped frames',help:'Observed increase between consecutive OBS samples. Gaps in monitoring are omitted.'},
];
const message=(error:unknown)=>error instanceof Error?error.message:'Mymio could not open that recap. Try again.';
const studio=(source:string,at?:number)=>'/studio/editor/?'+new URLSearchParams({tool:'video',recording:source,...(at!==undefined?{at:String(at)}:{})});
const validMedia=(source:Source)=>validStudioId(source.id)&&source.media_url===`/api/studio/video/sources/${source.id}/media`;

export function ShowRecap(){
  useProducerAnchor('show-recap');
  const [open,setOpen]=useState(false);
  const [moved,setMoved]=useState(false);
  const [shows,setShows]=useState<Show[]|null>(null);
  const [selected,setSelected]=useState('');
  const [reload,setReload]=useState(0);
  const [error,setError]=useState('');
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    setError('');
    void streamControlApi<{shows:Show[]}>(base,{signal:controller.signal}).then(value=>{
      if(controller.signal.aborted)return;
      setShows(value.shows);
      setSelected(current=>value.shows.some(row=>row.id===current)?current:value.shows.find(row=>row.ended_at)?.id??value.shows[0]?.id??'');
    }).catch(failure=>{
      if(controller.signal.aborted)return;
      if(failure?.status===404||failure?.status===410){setMoved(true);return;}
      setError(message(failure));
    });
    return()=>controller.abort();
  },[open,reload]);
  return <details id="show-recap" className="panel show-recap" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Film size={17}/>Show recap</summary>
    {open&&moved&&<div className="show-recap-content">
      <p>Show recaps are now in Lyv! Open Live desk and look for Show recap.</p>
      <a className="button small" href="http://mymio.localhost:8780/?mode=live#livedesk">Open Live desk in Lyv!</a>
    </div>}
    {open&&!moved&&<div className="show-recap-content">
      <div className="show-recap-controls">
        {shows&&shows.length>0&&<label>Show<select aria-label="Show" value={selected} onChange={event=>setSelected(event.target.value)}>
          {shows.map(show=><option key={show.id} value={show.id}>{show.title} · {new Date(show.started_at).toLocaleDateString()}{!show.ended_at?' · In progress':''}</option>)}
        </select></label>}
        <button className="button small" type="button" onClick={()=>setReload(value=>value+1)}><RefreshCw size={15}/>Refresh recap</button>
      </div>
      {error&&<p role="alert" className="notice">{error}</p>}
      {!shows&&!error&&<p role="status">Opening show history…</p>}
      {shows?.length===0&&<><p>Start a show timeline in Cue Cards to collect highlights and local activity for your next recap.</p>
        <a className="button small" href="/live/cue-cards/#show-timeline">Open Cue Cards</a></>}
      {selected&&<RecapDetail key={selected} identifier={selected} reload={reload}/>}
    </div>}
  </details>;
}

function RecapDetail({identifier,reload}:{identifier:string;reload:number}){
  const endpoint=`${base}/${encodeURIComponent(identifier)}`;
  const [data,setData]=useState<Recap|null>(null);
  const [sourceId,setSourceId]=useState('');
  const [eventId,setEventId]=useState('');
  const [position,setPosition]=useState<number|null>(null);
  const [filter,setFilter]=useState<Kind|''>('');
  const [limit,setLimit]=useState(18);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [draft,setDraft]=useState('');
  const [match,setMatch]=useState(false);
  const [videoError,setVideoError]=useState(false);
  const player=useRef<HTMLVideoElement>(null);
  const pendingSeek=useRef<{source:string;seconds:number}|null>(null);

  function accept(value:Recap){
    const sources=value.recordings.filter(validMedia);
    setData({...value,recordings:sources});
    setSourceId(previous=>sources.some(row=>row.id===previous)?previous:sources.find(row=>row.id===value.matched_source)?.id??sources[0]?.id??'');
  }
  useEffect(()=>{
    const controller=new AbortController();
    setError('');
    void streamControlApi<Recap>(endpoint,{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted)accept(value);
    }).catch(failure=>{if(!controller.signal.aborted)setError(message(failure));});
    return()=>controller.abort();
  },[endpoint,reload]);
  useEffect(()=>{setPosition(null);setVideoError(false);},[sourceId]);
  const source=data?.recordings.find(row=>row.id===sourceId);
  const selected=data?.events.find(item=>item.id===eventId);
  const closest=position===null?null:(data?.events??[]).reduce<Moment|null>((prior,item)=>{
    const point=item.recordings[sourceId];
    return point!==undefined&&point<=position+.25&&position-point<=12&&(!prior||point>prior.recordings[sourceId])?item:prior;
  },null);
  const filtered=data?.events.filter(item=>!filter||item.kind===filter)??[];
  const checklist=data?.checklist??[];

  function seek(moment:Moment){
    setEventId(moment.id);
    const target=moment.recordings[sourceId]!==undefined?sourceId:Object.keys(moment.recordings)[0];
    if(!target)return;
    const seconds=moment.recordings[target];
    pendingSeek.current={source:target,seconds};
    if(target!==sourceId)setSourceId(target);
    else seekLoaded();
  }
  function seekLoaded(){
    const media=player.current, request=pendingSeek.current;
    if(!media||!request||request.source!==sourceId||media.readyState===0)return;
    media.currentTime=request.seconds;
    setPosition(request.seconds);
    setVideoError(false);
    pendingSeek.current=null;
  }
  async function editChecklist(method:string,path='',body?:object){
    if(busy)return false;
    setBusy(true);setError('');setNotice('');
    const previous=data?.checklist;
    if(method==='PATCH'&&body&&'done' in body&&typeof body.done==='boolean'){
      const done=body.done;
      setData(current=>current&&({...current,checklist:current.checklist.map(item=>item.id===path.slice(1)?{...item,done}:item)}));
    }
    try{
      const value=await streamControlApi<{checklist:Task[]}>(endpoint+'/checklist'+path,{method,headers,
        body:body?JSON.stringify(body):undefined});
      setData(current=>current&&({...current,checklist:value.checklist}));
      setNotice(method==='POST'?'Follow-up saved.':method==='DELETE'?'Follow-up removed.':'Follow-up updated.');
      return true;
    }catch(failure){
      if(previous)setData(current=>current&&({...current,checklist:previous}));
      setError(message(failure));return false;
    }
    finally{setBusy(false);}
  }
  async function saveMatch(body:{source:string;show_at:number;media_at:number}){
    if(busy)return;
    setBusy(true);setError('');setNotice('');
    try{
      const value=await streamControlApi<Recap>(endpoint+'/match',{method:'PUT',headers,body:JSON.stringify(body)});
      accept(value);
      setSourceId(body.source);
      setMatch(false);
      setNotice('Recording clock matched. Check a highlight to confirm it.');
    }catch(failure){setError(message(failure));}
    finally{setBusy(false);}
  }
  const selectedTime=selected?.recordings[sourceId];
  return <div className="show-recap-content">
    {error&&<p role="alert" className="notice">{error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {!data&&!error&&<p role="status">Preparing your selected recap…</p>}
    {data&&<>
      {!data.show.ended_at&&<p role="status">This timeline is still running. Refresh after the show for the latest activity.</p>}
      <dl className="show-recap-metrics" aria-label="Observed show activity">{measure.map(({field,label,help})=>
        <div key={field}><dt>{label}</dt><dd title={help}>{data.metrics[field]?.toLocaleString()??'Unavailable'}</dd></div>)}</dl>
      {data.audience_peaks&&<dl className="show-recap-metrics" aria-label="Sampled audience peaks">
        {Object.entries(audienceLabels).map(([key,label])=><div key={key}><dt>{label} peak viewers</dt>
          <dd>{data.audience_peaks?.[key]?.toLocaleString()??'Unavailable'}</dd></div>)}
      </dl>}
      <details className="show-recap-evidence"><summary>About these numbers</summary>
        <ul>{measure.map(row=><li key={row.field}><strong>{row.label}</strong> {row.help}</li>)}</ul></details>
      <div className="show-recap-review">
        <section aria-labelledby="show-recording-heading">
          <div className="show-recap-heading"><h3 id="show-recording-heading">Recording</h3><button className="button small" type="button"
            aria-expanded={match} onClick={()=>setMatch(value=>!value)}>{match?'Close clock match':'Match a recording'}</button></div>
          {source&&<>
            {data.recordings.length>1&&<label>Recording<select aria-label="Recording" value={sourceId} onChange={event=>{
              pendingSeek.current=null;setSourceId(event.target.value);
            }}>{data.recordings.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
            <video key={source.id} ref={player} controls preload="metadata" src={mediaUrl(source.media_url)} aria-label="Show recording"
              onLoadedMetadata={seekLoaded} onTimeUpdate={event=>setPosition(event.currentTarget.currentTime)} onError={()=>setVideoError(true)}/>
            {videoError&&<p role="alert">This format cannot play in the browser. Open the recording in Studio to review it.</p>}
            <a className="button small" href={studio(source.id, selectedTime)}><ExternalLink size={15}/>
              {selectedTime!==undefined?'Open moment in Studio':'Open recording in Studio'}</a>
          </>}
          {!source&&<p className="show-recap-empty">No recording is linked yet. Import the finished OBS recording into Studio, then match its clock here.</p>}
          {match&&<MatchRecording disabled={busy} onSave={saveMatch}/>}
        </section>
        <section aria-labelledby="show-moments-heading">
          <div className="show-recap-heading"><h3 id="show-moments-heading">Timeline</h3>
            <label className="show-recap-filter">Event type<select aria-label="Event type" value={filter} onChange={event=>{setFilter(event.target.value as Kind|'');setLimit(18);}}>
              <option value="">All events</option>{Object.entries(labels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
            </select></label></div>
          {filtered.length===0&&<p>No events in this view.</p>}
          {filtered.length>0&&<ol className="show-recap-events">{filtered.slice(0,limit).map(row=>{
            const linked=Object.keys(row.recordings).length>0;
            const active=(closest?.id??eventId)===row.id;
            return <li key={row.id}>
              <button className="show-recap-event" type="button" aria-current={active?'time':undefined} onClick={()=>seek(row)}>
                <time><Clock3 size={14}/>{videoTime(row.show_seconds,true)}</time>
                <span><strong>{row.title}</strong><small>{labels[row.kind]}{row.description?` · ${row.description}`:''}
                  {!linked&&' · No recording time'}</small></span>
              </button>
              <button className="button small" type="button" aria-label={`Add follow-up for ${row.title}`} disabled={busy||checklist.some(item=>item.event_id===row.id)}
                onClick={()=>void editChecklist('POST','',{event_id:row.id,title:`Review ${row.title}`.slice(0,160)})}><Plus size={15}/></button>
            </li>;
          })}</ol>}
          {filtered.length>limit&&<button type="button" className="button small" onClick={()=>setLimit(value=>value+18)}>Show more events</button>}
        </section>
      </div>
      <section className="show-recap-followup" aria-labelledby="show-followup-heading">
        <h3 id="show-followup-heading"><ClipboardList size={16}/>Follow-up {checklist.length>0&&<small>{checklist.filter(item=>item.done).length} of {checklist.length} done</small>}</h3>
        <form className="show-recap-controls" onSubmit={event=>{
          event.preventDefault();
          void editChecklist('POST','',{title:draft.trim()}).then(ok=>{if(ok)setDraft('');});
        }}><label>New follow-up<input value={draft} maxLength={160} onChange={event=>setDraft(event.target.value)}/></label>
          <button className="button small" disabled={!draft.trim()||busy}><Plus size={15}/>Add item</button></form>
        {checklist.length>0&&<ul>{checklist.map(row=><li key={row.id}>
          <label><input type="checkbox" checked={row.done} disabled={busy} onChange={event=>void editChecklist('PATCH','/'+row.id,{done:event.target.checked})}/>
            <span>{row.title}</span></label>
          {data.events.some(item=>item.id===row.event_id)&&<button className="text-button" type="button" onClick={()=>{
            const item=data.events.find(item=>item.id===row.event_id);if(item)seek(item);
          }}>Find event</button>}
          <button className="button small" type="button" aria-label={`Remove ${row.title}`} disabled={busy}
            onClick={()=>void editChecklist('DELETE','/'+row.id)}><Trash2 size={15}/></button>
        </li>)}</ul>}
      </section>
    </>}
  </div>;
}

function MatchRecording({disabled,onSave}:{disabled:boolean;onSave:(value:{source:string;show_at:number;media_at:number})=>Promise<void>}){
  const [sources,setSources]=useState<Source[]|null>(null);
  const [source,setSource]=useState('');
  const [showAt,setShowAt]=useState('00:00');
  const [mediaAt,setMediaAt]=useState('00:00');
  const [error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    void api<{sources:Source[]}>('/api/studio/video/sources',{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted)setSources(value.sources.filter(validMedia));
    }).catch(failure=>{if(!controller.signal.aborted)setError(message(failure));});
    return()=>controller.abort();
  },[]);
  return <div className="show-recap-match">
    {error&&<p role="alert">{error}</p>}
    {!sources&&!error&&<p role="status">Checking recordings in Studio…</p>}
    {sources?.length===0&&<a className="button small" href="/studio/editor/?tool=video">Import a recording in Studio</a>}
    {!!sources?.length&&<form onSubmit={event=>{
      event.preventDefault();
      const show_at=parseVideoTime(showAt),media_at=parseVideoTime(mediaAt);
      if(!Number.isFinite(show_at)||!Number.isFinite(media_at)){
        setError('Enter both times as minutes and seconds, such as 01:20.');return;
      }
      setError('');void onSave({source,show_at,media_at});
    }}>
      <p>Choose the same moment in the show timeline and the recording. Use 00:00 for both if they start together.</p>
      <label>Imported recording<select aria-label="Imported recording" value={source} onChange={event=>setSource(event.target.value)}>
        <option value="">Choose a recording</option>{sources.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      <div className="show-recap-controls">
        <label>Show time<input value={showAt} maxLength={14} onChange={event=>setShowAt(event.target.value)}/></label>
        <label>Recording time<input value={mediaAt} maxLength={14} onChange={event=>setMediaAt(event.target.value)}/></label>
        <button className="button small" disabled={disabled||!source}><Check size={15}/>Save clock match</button>
      </div>
    </form>}
  </div>;
}
