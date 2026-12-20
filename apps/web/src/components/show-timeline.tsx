'use client';

import {useEffect,useState} from 'react';
import {Clapperboard,Flag,Mic,MicOff} from 'lucide-react';
import {api} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {armVoiceCommand,disarmVoiceCommand,useStudioVoiceCommand,voiceCommandPath,type VoiceCommandAvailability} from '@/lib/studio-voice-command';
import {validStudioId,videoTime,type VideoSource} from '@/lib/studio-video';
import type {StudioSourceCue} from '@/lib/studio-markers';
import {StudioSpeechSetup} from './studio-speech-setup';
import './show-timeline.css';

const endpoint='/api/studio/show-highlights';
const studio='/studio/editor/?tool=sources&source=show';
type Show={id:string;title:string;started_at:string;ended_at:string|null};
type Marker={id:string;title:string;kind:'manual'|'voice'|'launchpad'|'comment'|'replay';created_at:string;show_id:string|null;
  source_id:string|null;recording_seconds:number|null;full_replay:boolean};
type Timeline={active:string|null;shows:Show[];markers:Marker[]};
type Props={title?:string;onOpen?:(cue:StudioSourceCue,source?:VideoSource)=>void};
const errorText=(error:unknown)=>error instanceof Error?error.message:'Mymio could not complete this action. Try again.';
const markerLabels:Record<Marker['kind'],string>={manual:'Manual',voice:'Spoken',launchpad:'Launchpad',comment:'Featured comment',replay:'Replay'};

function useTimeline(open:boolean){
  const [data,setData]=useState<Timeline|null>(null),[error,setError]=useState(''),[networkError,setNetworkError]=useState('');
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState('');
  useEffect(()=>{
    if(!open||busy)return;
    let current:AbortController|null=null;
    function refresh(){
      if(document.hidden||current)return;
      const controller=new AbortController();current=controller;
      void api<Timeline>(endpoint,{cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(6000)])}).then(result=>{
        if(!controller.signal.aborted){setData(result);setNetworkError('');}
      }).catch(error=>{if(!controller.signal.aborted)setNetworkError(errorText(error));}).finally(()=>{if(current===controller)current=null;});
    }
    const timer=setInterval(refresh,4000);
    refresh();window.addEventListener('focus',refresh);window.addEventListener('mymio:studio:highlight-marked',refresh);
    return()=>{current?.abort();clearInterval(timer);window.removeEventListener('focus',refresh);window.removeEventListener('mymio:studio:highlight-marked',refresh);};
  },[open,busy]);
  async function change(path:string,body:object|undefined,success:string){
    if(busy)return false;
    setBusy(true);setError('');setNotice('');
    try{
      const result=await api<Timeline>(endpoint+path,{method:'POST',body:body&&JSON.stringify(body),
        headers:{'X-Mymio-Launchpad':'1'},signal:AbortSignal.timeout(path==='/replay'?180000:18000)});
      setData(result);setNotice(success);return true;
    }catch(error){setError(errorText(error));return false;}
    finally{setBusy(false);}
  }
  return {data,error:error||networkError,busy,notice,change};
}

function VoiceHighlighter(){
  const listener=useStudioVoiceCommand();
  const [show,setShow]=useState(false),[ready,setReady]=useState<VoiceCommandAvailability|null>(null);
  const [error,setError]=useState(''),[attempt,setAttempt]=useState(0);
  const armed=listener.mode==='highlight'&&listener.stage!=='off';
  useEffect(()=>{
    if(!show||armed)return;
    const controller=new AbortController();
    void api<VoiceCommandAvailability>(voiceCommandPath,{signal:controller.signal,cache:'no-store'}).then(value=>{
      if(!controller.signal.aborted){setReady(value);setError('');}
    }).catch(failure=>{if(!controller.signal.aborted)setError(errorText(failure));});
    return()=>controller.abort();
  },[show,armed,attempt]);
  return <details className="show-timeline-voice" open={show||armed} onToggle={event=>setShow(event.currentTarget.open)}>
    <summary><Mic size={15}/>Spoken marks</summary>
    {(show||armed)&&<div>
      <p>Say “mark highlight” on its own, then pause. Keep this tab open. Microphone audio stays on this computer.</p>
      {armed?<button className="button small" onClick={disarmVoiceCommand}><MicOff size={14}/>Disarm spoken marks</button>:
        listener.stage!=='off'||ready?.armed?<p>Disarm the other voice command first.</p>:
        error?<><p role="alert">{error}</p><button className="button small" onClick={()=>setAttempt(value=>value+1)}>Check again</button></>:
        !ready?<p role="status">Checking local speech tools…</p>:
        !ready.ready?<StudioSpeechSetup voiceCommand needed onReady={()=>setAttempt(value=>value+1)}/>:
        <button className="button small" onClick={()=>void armVoiceCommand('','highlight')}><Mic size={14}/>Arm spoken marks</button>}
      {listener.mode==='highlight'&&listener.problem&&<p role="alert">{listener.problem}</p>}
      {listener.mode==='highlight'&&listener.message&&<p role="status">{listener.message}</p>}
    </div>}
  </details>;
}

function cueFor(marker:Marker,show:Show|undefined,source?:VideoSource):StudioSourceCue|null{
  const clock=marker.recording_seconds??(show?(Date.parse(marker.created_at)-Date.parse(show.started_at))/1000:NaN);
  const exact=source&&marker.source_id===source.id;
  if(exact&&marker.full_replay)return {title:marker.title,source:'OBS replay',start:0,end:source.duration,highlight:true,recordingId:source.id};
  if(!Number.isFinite(clock)||clock<0)return null;
  const moment=exact?Math.min(clock,source.duration):clock;
  return {title:marker.title,source:exact?'OBS recording':show?.title??'Saved marker',start:Math.max(0,moment-10),
    end:exact?Math.min(source.duration,moment+20):moment+20,moment,highlight:true,recordingId:exact?source.id:undefined};
}

export function ShowTimeline({title='',onOpen}:Props){
  useProducerAnchor('show-timeline');
  const [open,setOpen]=useState(Boolean(onOpen)),[draftName,setDraftName]=useState<string|null>(null),[markerTitle,setMarkerTitle]=useState('');
  const [filter,setFilter]=useState(''),[opening,setOpening]=useState<string|null>(null),[openError,setOpenError]=useState('');
  const [limit,setLimit]=useState(30);
  const {data,error,busy,notice,change}=useTimeline(open);
  const show=data?.shows.find(item=>item.id===data.active);
  const markers=(data?.markers??[]).filter(marker=>!filter||marker.show_id===filter);
  async function openMarker(marker:Marker){
    if(!onOpen||opening)return;
    setOpening(marker.id);setOpenError('');
    try{
      const source=validStudioId(marker.source_id)?await api<VideoSource>('/api/studio/video/sources/'+marker.source_id,
        {cache:'no-store',signal:AbortSignal.timeout(10000)}):undefined;
      if(source&&(source.id!==marker.source_id||source.media_url!=='/api/studio/video/sources/'+source.id+'/media'||
        !Number.isFinite(source.duration)||source.duration<=0))throw new Error('Studio could not confirm the linked recording.');
      const cue=cueFor(marker,data?.shows.find(item=>item.id===marker.show_id),source);
      if(cue)onOpen(cue,source);
      else setOpenError('This note has no recording time. Open the recording and mark the moment from the timeline.');
    }catch(failure){
      const cue=cueFor(marker,data?.shows.find(item=>item.id===marker.show_id));
      if(cue&&(failure as {status?:number}).status===404)onOpen(cue);
      else setOpenError(errorText(failure));
    }finally{setOpening(null);}
  }
  const content=<div className="show-timeline-body">
    {!onOpen&&<>
      {show?<div className="show-timeline-active"><span><strong>{show.title}</strong><small>Collecting marks</small></span>
        <button className="button small" disabled={busy} onClick={()=>void change('/shows/'+show.id+'/end',undefined,'Show timeline finished.')}>End timeline</button></div>:
        <form className="show-timeline-fields" onSubmit={event=>{event.preventDefault();void change('/shows',{title:draftName??title},'Show timeline started.');}}>
          <label>Show name<input value={draftName??title} maxLength={100} placeholder="Weekly recap" onChange={event=>setDraftName(event.target.value)}/></label>
          <button className="button small" disabled={busy||!data}>Start timeline</button>
        </form>}
      <p>Start or stop recording in OBS as usual. Marks use the OBS recording clock when available. Start a timeline to also mark featured questions.</p>
      <form className="show-timeline-fields" onSubmit={event=>{event.preventDefault();void change('/markers',{title:markerTitle},'Highlight marked.').then(saved=>{if(saved)setMarkerTitle('');});}}>
        <label>Highlight name <small>(optional)</small><input value={markerTitle} maxLength={160} onChange={event=>setMarkerTitle(event.target.value)}/></label>
        <button className="button primary small" disabled={busy||!data}><Flag size={15}/>Mark highlight</button>
        <button className="button small" type="button" disabled={busy||!data} onClick={()=>void change('/replay',{title:markerTitle},'Replay saved as a highlight.').then(saved=>{if(saved)setMarkerTitle('');})}><Clapperboard size={15}/>Save OBS replay</button>
      </form>
      <VoiceHighlighter/>
      <a className="button small" href={studio}>Open highlights in Studio</a>
    </>}
    {onOpen&&<p>Open an OBS recording or replay at its saved mark. For a note without a linked file, choose the recording and check its clock match before making a cut.</p>}
    {data&&data.shows.length>0&&onOpen&&<label className="show-timeline-filter">Show<select value={filter} onChange={event=>{setFilter(event.target.value);setLimit(30);}}>
      <option value="">All highlights</option>{data.shows.map(item=><option value={item.id} key={item.id}>{item.title}</option>)}
    </select></label>}
    {busy&&<p role="status">Saving to the show timeline…</p>}
    {(error||openError)&&<p role="alert" className="notice">{openError||error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {!data&&!error&&<p role="status">Opening show highlights…</p>}
    {data&&!markers.length&&<p>No highlights yet. Mark a moment from Cue Cards, Launchpad, or the spoken command.</p>}
    {markers.length>0&&<ol className="show-timeline-list" aria-label="Saved highlights">{markers.slice(0,onOpen?limit:5).map(marker=>{
      const owner=data?.shows.find(item=>item.id===marker.show_id);
      const matchable=Boolean(marker.source_id||cueFor(marker,owner));
      return <li key={marker.id}><div><strong>{marker.title}</strong><small>{markerLabels[marker.kind]} · {new Date(marker.created_at).toLocaleString()}
        {owner&&' · '+owner.title}{marker.recording_seconds!==null&&' · '+videoTime(marker.recording_seconds,true)+' OBS time'}
        {marker.source_id?' · Recording linked':' · No recording linked'}</small></div>
        {onOpen&&matchable&&<button className="button small" disabled={Boolean(opening)} onClick={()=>void openMarker(marker)}>{opening===marker.id?'Opening…':marker.source_id?'Open highlight':'Match a recording'}</button>}
      </li>;
    })}</ol>}
    {onOpen&&markers.length>limit&&<button className="button small" type="button" onClick={()=>setLimit(value=>value+30)}>Show more highlights</button>}
  </div>;
  return onOpen?<section className="studio-source-results show-timeline" aria-label="Show highlights"><h3>Show highlights</h3>{content}</section>:
    <details id="show-timeline" className="panel show-timeline" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
      <summary><Flag size={17}/>Show timeline</summary>{open&&content}
    </details>;
}
