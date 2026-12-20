'use client';
import {useWorkField,oneOf} from '@/lib/studio-progress';

import {useEffect,useRef,useState} from 'react';
import {Captions,Flag,Play,Plus,X} from 'lucide-react';
import {markerRange,type MarkerAlignment,type StudioSourceCue} from '@/lib/studio-markers';
import {parseVideoTime,videoTime,type VideoRange,type VideoSource} from '@/lib/studio-video';
import './studio-marker-tools.css';

type Props={
  cue?:StudioSourceCue|null;
  source:VideoSource|null;
  cuts:VideoRange[];
  busy:boolean;
  saved?:MarkerAlignment;
  onAlign:(alignment:MarkerAlignment)=>void;
  onPreview:(range:VideoRange)=>void;
  onAdd:(cut:VideoRange & {title:string})=>boolean;
  onDraft?:(cut:VideoRange & {title:string},alignment:MarkerAlignment)=>void;
  onDismiss:()=>void;
  onChooseFile?:()=>void;
};

export const manualMarkerClock='Local timestamp notes';

export function StudioMarkerTools({cue,source,cuts,busy,saved,onAlign,onPreview,onAdd,onDraft,onDismiss,onChooseFile}:Props) {
  const [open,setOpen]=useState(Boolean(cue));
  const heading=useRef<HTMLElement>(null);
  useEffect(()=>{if(cue)heading.current?.focus();},[cue]);
  const [time,setTime]=useWorkField((source?.id??'tools')+':marker-time',''),[name,setName]=useWorkField((source?.id??'tools')+':marker-name','');
  const [broadcast,setBroadcast]=useState(videoTime(saved?.broadcast??0,true));
  const [recording,setRecording]=useState(videoTime(saved?.recording??0,true));
  const [confirmed,setConfirmed]=useState(Boolean(saved));
  useEffect(()=>{
    setBroadcast(videoTime(saved?.broadcast??0,true));
    setRecording(videoTime(saved?.recording??0,true));
  },[saved?.broadcast,saved?.recording]);
  const point=parseVideoTime(time);
  const exact=Boolean(cue?.recordingId&&cue.recordingId===source?.id);
  const wrongRecording=Boolean(cue?.recordingId&&source&&cue.recordingId!==source.id);
  const needsMatch=Boolean(cue?.highlight&&!exact&&!confirmed);
  const alignment=exact?{broadcast:0,recording:0}:{broadcast:parseVideoTime(broadcast),recording:parseVideoTime(recording)};
  const marker=cue??(Number.isFinite(point)?{
    source:manualMarkerClock,title:name.trim()||'Moment at '+videoTime(point,true),
    start:Math.max(0,point-10),end:point+20,moment:point,
  }:null);
  const kickStart=cue?.source.startsWith('Kick broadcast ')?Date.parse(cue.source.slice('Kick broadcast '.length)):NaN;
  const sourceLabel=Number.isFinite(kickStart)?'Kick broadcast · '+new Intl.DateTimeFormat('en',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}).format(kickStart):cue?.source;
  const aligned=source&&marker&&!wrongRecording?markerRange(marker,alignment,source.duration):null;
  const range=aligned&&'range' in aligned?aligned.range:null;
  const duplicate=range&&cuts.some(c=>Math.abs(c.start-range.start)<.0005&&Math.abs(c.end-range.end)<.0005);
  const sameStart=alignment.broadcast===alignment.recording;
  const useRange=(preview:boolean)=>{
    if(!range||!marker||busy||needsMatch||(!preview&&duplicate))return;
    if(preview)onPreview(range);
    else if(!onAdd({...range,title:marker.title}))return;
    if(!exact)onAlign(alignment);
  };

  if(!source&&!cue)return null;
  return <details className="studio-markers" open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary ref={heading}><Flag size={16}/>{cue?.highlight?'Show highlight':cue?'Broadcast marker':'Clip from a timestamp'}</summary>
    {open&&<div className="studio-marker-body">
      {cue&&<div className="studio-marker-heading"><div><strong>{cue.title}</strong><small>{sourceLabel} · {videoTime(cue.start,true)}–{videoTime(cue.end,true)}</small></div>
        <button className="icon-button" onClick={onDismiss} aria-label="Dismiss broadcast marker"><X size={16}/></button></div>}
      {!source?<div className="studio-marker-missing"><p>Open the recording from this broadcast, or select it in Recent recordings.</p>
        {onChooseFile&&<button className="button small" disabled={busy} onClick={onChooseFile}>Choose matching file</button>}</div>:<>
        {!cue&&<><p>Enter a timestamp from your stream notes to keep the 10 seconds before and 20 seconds after it.</p>
          <div className="studio-marker-fields">
            <label>Marker time<input value={time} onChange={e=>setTime(e.target.value)} placeholder="e.g. 12:45" maxLength={20}/></label>
            <label>Cut name (optional)<input value={name} onChange={e=>setName(e.target.value)} maxLength={110}/></label>
          </div></>}
        {wrongRecording&&<p role="status" className="sve-warning">Open the linked recording to use this highlight.</p>}
        {!exact&&!wrongRecording&&<details className="studio-marker-clocks" open={needsMatch||undefined}>
          <summary>{sameStart?'Match broadcast and recording clocks':'Adjust clock match'}</summary>
          <p>Find the same moment in both videos and enter its time in each. If the recording paused, match a moment after the pause.</p>
          <div className="studio-marker-fields">
            <label>Time in broadcast<input value={broadcast} onChange={e=>{setBroadcast(e.target.value);setConfirmed(false);}} maxLength={20}/></label>
            <label>Time in recording<input value={recording} onChange={e=>{setRecording(e.target.value);setConfirmed(false);}} maxLength={20}/></label>
            {cue?.highlight?<button className="button small" disabled={!range} onClick={()=>{onAlign(alignment);setConfirmed(true);}}>Confirm clock match</button>:
              <button className="button small" onClick={()=>{setBroadcast('00:00');setRecording('00:00');onAlign({broadcast:0,recording:0});}}>Use same start</button>}
          </div>
          <small>Previewing or adding a cut remembers this match for the next marker from the same source and recording.</small>
        </details>}
        {aligned&&'problem' in aligned&&<p role="status" className="sve-warning">{aligned.problem}</p>}
        {time&&!Number.isFinite(point)&&!cue&&<p role="status">Enter seconds, minutes:seconds or hours:minutes:seconds.</p>}
        {aligned&&'range' in aligned&&<p role="status">
          In {source.name} · {videoTime(aligned.range.start,true)}–{videoTime(aligned.range.end,true)}
          {aligned.shortened&&' · Trimmed to the available footage.'}
        </p>}
        <div className="sve-actions">
          <button className="button small" disabled={!range||busy||needsMatch} onClick={()=>useRange(true)}><Play size={14}/>Preview marker</button>
          <button className="button small primary" disabled={!range||busy||needsMatch||Boolean(duplicate)} onClick={()=>useRange(false)}>
            <Plus size={14}/>{duplicate?'Already in edit':'Add marker to edit'}</button>
          {cue?.highlight&&onDraft&&source.has_audio&&<button className="button small" disabled={!range||busy||needsMatch} onClick={()=>{
            if(range)onDraft({...range,title:cue.title},alignment);
          }}><Captions size={14}/>Make captioned Short draft</button>}
        </div>
      </>}
    </div>}
  </details>;
}
