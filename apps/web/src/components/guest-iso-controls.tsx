'use client';

import {useEffect,useState} from 'react';
import {mediaUrl} from '@/lib/api';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';

type Phase = 'off'|'checking'|'ready'|'recording'|'saved'|'uploading'|'uploaded'|'needs_attention';
type Participant = {state:Phase;mode:'audio'|'video'|null;local_bytes:number;sent_bytes:number;free_mb:number|null;note?:string|null};
export type GuestISOState = {armed:boolean;guests:Record<string,Participant>};
type Guest = {id:string;name:string};
type Track = {id:string;name:string;offset_seconds:number|null;offset_uncertainty_seconds:number|null};
type Show = {program:{id:string;name:string;duration:number};tracks:Track[];markers:{id:string;title:string;recording_seconds:number|null}[]};
type Job = {status:'working'|'complete'|'failed'|'cancelled'|'idle';source_id?:string|null;message:string};
const endpoint='/api/guest-room/iso';
const names:Record<Phase,string>={off:'Separate recording off',checking:'Checking devices and storage',ready:'Ready to record',recording:'Recording locally',saved:'Saved on guest’s device',uploading:'Sending to Mymio',uploaded:'Received',needs_attention:'Needs attention'};
const hints:Record<string,string>={denied:'Ask the guest to grant device access.',storage:'The guest needs more free browser storage.',unsupported:'Use a browser with local recording support.',device:'Check the guest’s selected recording devices.',connection:'The guest’s saved file can be resent when connected.',server:'Check the host’s available storage.',ended:'The selected recording device stopped.'};
const actionHeaders={'X-Mymio-Guest-Room':'1'};
const studioLink=(id:string)=>'/studio/editor/?tool=video&recording='+encodeURIComponent(id);
const message=(error:unknown)=>error instanceof Error?error.message:'Mymio could not check the guest recordings.';
const clock=(seconds:number)=>new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(seconds)+' s';

export function GuestISOControls({iso,guests,onSnapshot}:{iso?:GuestISOState;guests:Guest[];onSnapshot:(value:unknown)=>void}){
  const available=iso!==undefined;
  const [showPicker,setShowPicker]=useState(false);
  const [shows,setShows]=useState<Show[]>([]);
  const [jobs,setJobs]=useState<Record<string,Job>>({});
  const [busy,setBusy]=useState('');
  const [issue,setIssue]=useState('');

  useEffect(()=>{
    if(!available||!showPicker)return;
    const controller=new AbortController();
    let pending=false;
    const stop=pollWhileVisible(()=>{
      if(pending)return;
      pending=true;
      void streamControlApi<{shows:Show[]}>(endpoint+'/shows',{cache:'no-store',signal:controller.signal}).then(result=>{
        if(!controller.signal.aborted&&Array.isArray(result.shows))setShows(result.shows);
      }).catch(error=>{if(!controller.signal.aborted)setIssue(message(error));}).finally(()=>{pending=false;});
    },7000);
    return ()=>{controller.abort();stop();};
  },[available,showPicker]);

  useEffect(()=>{
    const pending=Object.entries(jobs).filter(([,job])=>job.status==='working').map(([id])=>id);
    if(!pending.length)return;
    const controller=new AbortController();
    const interval=setInterval(()=>{
      void Promise.allSettled(pending.map(id=>streamControlApi<Job>(
        endpoint+'/shows/'+encodeURIComponent(id)+'/assemble',{signal:controller.signal,cache:'no-store'}
      ).then(job=>[id,job] as const))).then(results=>{
        if(controller.signal.aborted)return;
        const updates=results.flatMap(result=>result.status==='fulfilled'?[result.value]:[]);
        if(updates.length)setJobs(previous=>({...previous,...Object.fromEntries(updates)}));
      });
    },1600);
    return ()=>{controller.abort();clearInterval(interval);};
  },[jobs]);

  async function arm(){
    if(!iso||busy)return;
    setBusy('arm');setIssue('');
    try{
      const result=await streamControlApi(endpoint+'/arm',{method:'PUT',headers:actionHeaders,body:JSON.stringify({enabled:!iso.armed})});
      onSnapshot(result);
    }catch(error){setIssue(message(error));}
    finally{setBusy('');}
  }

  async function changeAssembly(id:string,action:'assemble'|'cancel'){
    if(busy)return;
    setBusy(id);setIssue('');
    try{
      const result=await streamControlApi<Job>(endpoint+'/shows/'+encodeURIComponent(id)+'/'+action,{method:'POST',headers:actionHeaders});
      setJobs(previous=>({...previous,[id]:result}));
    }catch(error){setIssue(message(error));}
    finally{setBusy('');}
  }

  if(!iso)return null;
  return <div className="guest-room-panel guest-room-iso">
    {guests.length>0&&<section aria-label="Separate guest recordings">
      <header className="guest-room-header"><div><h3>Separate recording</h3>
        <p>Guests opt in and check their devices. Capture starts when an opted-in guest goes on screen.</p></div>
        <button type="button" className={'button'+(iso.armed?'':' primary')} disabled={Boolean(busy)} onClick={()=>void arm()}>
          {iso.armed?'Stop separate recordings':'Arm separate recordings'}
        </button></header>
      <ul className="guest-room-recordings">{guests.map(guest=>{
        const report=iso.guests[guest.id];
        const progress=report?.local_bytes?100*report.sent_bytes/report.local_bytes:0;
        return <li key={guest.id}><div><strong>{guest.name}</strong><small>{report?names[report.state]:'Waiting for the guest to opt in'}
          {report?.mode&&' · '+(report.mode==='audio'?'Microphone only':'Camera and microphone')}
          {report?.note&&hints[report.note]&&' · '+hints[report.note]}</small>
        </div>{report?.state==='uploading'&&<progress aria-label={'Transfer for '+guest.name} value={progress} max={100}/>}</li>;
      })}</ul>
    </section>}
    {issue&&<p className="workspace-feedback is-error" role="alert">{issue}</p>}
    <details onToggle={event=>setShowPicker(event.currentTarget.open)}>
      <summary>Aligned show recordings</summary>
      <p>Stop and import the OBS recording to match separate audio tracks. Check their timing before editing.</p>
      {showPicker&&shows.length===0&&<p>No OBS recordings have matching guest tracks yet.</p>}
      {shows.map(show=>{
        const program=show.program.id;
        const job=jobs[program];
        return <article className="guest-room-panel" key={program}>
          <h3>{show.program.name}</h3>
          <ul>{show.tracks.map(track=><li key={track.id}>{track.name} · {track.offset_seconds!==null?clock(track.offset_seconds):'Timing unavailable'}
            {track.offset_uncertainty_seconds!==null&&' (estimate ±'+clock(track.offset_uncertainty_seconds)+')'}</li>)}</ul>
          {show.markers.length>0&&<details><summary>{show.markers.length} saved highlights</summary>
            <ul>{show.markers.map(marker=><li key={marker.id}>{marker.title}{marker.recording_seconds!==null&&' · '+clock(marker.recording_seconds)}</li>)}</ul></details>}
          <div className="guest-room-actions">
            <a className="button small" href={studioLink(program)}>Open OBS recording</a>
            <a className="button small" href={mediaUrl(endpoint+'/shows/'+program+'/alignment')} download>Download alignment</a>
            {job?.source_id&&job.status==='complete'?
              <a className="button small primary" href={studioLink(job.source_id)}>Open aligned edit in Studio</a>:
              job?.status==='working'?
                <button className="button small" type="button" disabled={busy===program} onClick={()=>void changeAssembly(program,'cancel')}>Cancel alignment</button>:
                <button className="button small primary" type="button" disabled={Boolean(busy)} onClick={()=>void changeAssembly(program,'assemble')}>Prepare aligned edit</button>}
          </div>
          {job?.message&&<p role="status">{job.message}</p>}
        </article>;
      })}
    </details>
  </div>;
}
