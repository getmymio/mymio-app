'use client';

import {useCallback,useEffect,useRef,useState} from 'react';
import {ArrowRight,Check,Clapperboard,Play,RefreshCw,Save} from 'lucide-react';
import {api} from '@/lib/api';
import {validStudioId,videoTime,type VideoSource} from '@/lib/studio-video';
import Link from './app-link';
import {StudioVoiceCommand} from './studio-voice-command';
import {StudioObsRecordings} from './studio-obs-recordings';
import {studioCaptureChanged} from '@/lib/use-studio-capture-events';
import {useStudioVoiceCommand} from '@/lib/studio-voice-command';

type ReplayStatus={connected:boolean; active:boolean|null; message:string};
type Action='start'|'capture'|'last';
type Props={active:boolean;onEdit:(source:VideoSource)=>void};
const base='/api/studio/obs/replay';
const sourceBase='/api/studio/video/sources';
function validReplay(value:VideoSource){
  return value&&validStudioId(value.id)&&Number.isFinite(value.duration)&&value.duration>0&&value.media_url===sourceBase+'/'+value.id+'/media';
}

function explanation(reason:unknown){
  const status=(reason as {status?:number})?.status;
  if(status===404||status===405)return 'The running Mymio service needs to be updated. Choose Quit Mymio from its tray icon and reopen Mymio Live, then refresh here.';
  return reason instanceof Error?reason.message:'Studio could not reach OBS. Check the connection and try again.';
}

export function StudioObsReplay({active,onEdit}:Props){
  const [status,setStatus]=useState<ReplayStatus|null>(null);
  const [action,setAction]=useState<Action|null>(null);
  const [checking,setChecking]=useState(false);
  const [error,setError]=useState('');
  const [saved,setSaved]=useState<VideoSource[]>([]);
  const [lastSaved,setLastSaved]=useState<string|null>(null);
  const [library,setLibrary]=useState<VideoSource[]>([]);
  const [historyError,setHistoryError]=useState(false),[historyCheck,setHistoryCheck]=useState(0);
  const [missing,setMissing]=useState<string[]>([]),[opening,setOpening]=useState('');
  const openRequest=useRef<AbortController|null>(null);
  const voice=useStudioVoiceCommand();
  const captures=new Map([...library,...voice.recent,...saved].map(source=>[source.id,source]));
  const recent=[...captures.values()].filter(item=>!missing.includes(item.id)).sort((a,b)=>
    Number(b.id===lastSaved)-Number(a.id===lastSaved)||(b.created_at??'').localeCompare(a.created_at??''));
  const recordings=recent.filter(item=>item.origin==='obs_recording').slice(0,5);
  const replays=recent.filter(item=>item.origin!=='obs_recording').slice(0,5);
  const readRequest=useRef<AbortController|null>(null);
  const writeRequest=useRef<AbortController|null>(null);

  const refresh=useCallback(async(keepError=false)=>{
    if(writeRequest.current)return;
    readRequest.current?.abort();
    const request=new AbortController();
    readRequest.current=request;
    setChecking(true);
    if(!keepError)setError('');
    try{
      const value=await api<ReplayStatus>(base,{cache:'no-store',signal:request.signal});
      if(!request.signal.aborted)setStatus(value);
    }catch(reason){
      if(!request.signal.aborted){
        setStatus(null);
        if(!keepError)setError(explanation(reason));
      }
    }finally{
      if(readRequest.current===request){readRequest.current=null;setChecking(false);}
    }
  },[]);

  useEffect(()=>{
    if(!active)return;
    void refresh();
    const returned=()=>{if(document.visibilityState==='visible'&&!readRequest.current)void refresh();};
    window.addEventListener('focus',returned);
    return ()=>{window.removeEventListener('focus',returned);readRequest.current?.abort();openRequest.current?.abort();};
  },[active,refresh]);
  useEffect(()=>()=>{writeRequest.current?.abort();},[]);
  useEffect(()=>{
    if(!active)return;
    let current:AbortController|null=null;
    const load=()=>{
      current?.abort();
      const request=new AbortController();current=request;
      void api<{sources:VideoSource[]}>(sourceBase,{cache:'no-store',signal:request.signal}).then(data=>{
        if(!request.signal.aborted&&Array.isArray(data.sources)){
          setLibrary(data.sources.filter(item=>item.origin==='obs_replay'&&validReplay(item)).slice(0,5)
            .concat(data.sources.filter(item=>item.origin==='obs_recording'&&validReplay(item)).slice(0,5)));
          setHistoryError(false);
        }
      }).catch(()=>{if(!request.signal.aborted)setHistoryError(true);});
    };
    load();window.addEventListener('mymio:studio:replay-saved',load);
    return()=>{current?.abort();window.removeEventListener('mymio:studio:replay-saved',load);};
  },[active,historyCheck]);

  async function editReplay(replay:VideoSource){
    if(openRequest.current)return;
    const controller=new AbortController();openRequest.current=controller;setOpening(replay.id);setError('');
    try{
      const current=await api<VideoSource>(sourceBase+'/'+replay.id,{signal:controller.signal,cache:'no-store'});
      if(controller.signal.aborted)return;
      if(!validReplay(current)||current.id!==replay.id)throw new Error('The saved recording details are incomplete. Choose its original file to continue.');
      // Older capture responses omit origin. Retain the role of the recording
      // the operator chose so a first replay opens as a complete timeline.
      onEdit({...current,origin:current.origin??replay.origin??'obs_replay'});
    }catch(reason){
      if(controller.signal.aborted)return;
      if((reason as {status?:number}).status===404){
        setMissing(old=>[...old,replay.id]);setError(replay.origin==='obs_recording'
          ?'This recording has been removed from Studio. Choose its original file to edit it again.'
          :'This replay has been removed from Studio. Choose its original file to edit it again.');
      }else setError(explanation(reason));
    }finally{if(openRequest.current===controller){openRequest.current=null;setOpening('');}}
  }

  async function run(next:Action){
    if(writeRequest.current)return;
    readRequest.current?.abort();readRequest.current=null;setChecking(false);
    const request=new AbortController();
    writeRequest.current=request;
    setAction(next);setError('');setLastSaved(null);
    let reconcile=false;
    const init={method:'POST',headers:{'X-Mymio-Launchpad':'1'},signal:request.signal};
    try{
      if(next==='start'){
        const value=await api<ReplayStatus>(base+'/start',init);
        if(!request.signal.aborted)setStatus(value);
      }else{
        const replay=await api<VideoSource>(base+'/'+next,init);
        if(request.signal.aborted)return;
        if(!validReplay(replay)){
          throw new Error('Studio could not confirm the imported replay. Check Recent recordings in the video editor before saving again.');
        }
        setSaved(previous=>[replay,...previous.filter(item=>item.id!==replay.id)].slice(0,5));
        setLastSaved(replay.id);
        studioCaptureChanged();
      }
    }catch(reason){
      if(!request.signal.aborted){setError(explanation(reason));reconcile=true;}
    }finally{
      if(writeRequest.current===request){
        writeRequest.current=null;
        if(!request.signal.aborted){setAction(null);if(reconcile)void refresh(true);}
      }
    }
  }

  const disabled=!!action||checking;
  const label=status?.connected?(status.active===true?'Replay Buffer is running':status.active===false?'Replay Buffer is stopped':'Replay Buffer needs setup'):'OBS is disconnected';
  return <div className="studio-source-results" aria-label="OBS replay capture">
    <div className="studio-source-heading"><div><h3>Clip the moment that just happened</h3>
      <p>OBS keeps the last part of your stream in memory. Save a replay to edit it in Studio.</p></div>
      <button type="button" className="button small" disabled={disabled} onClick={()=>{void refresh();setHistoryCheck(n=>n+1);}}><RefreshCw size={14}/>Refresh status</button></div>
    {error&&<p className="notice" role="alert">{error}</p>}
    {!status&&checking&&<p role="status">Checking the OBS Replay Buffer…</p>}
    {status&&<div className="studio-obs-status"><strong>{label}</strong>
      {!status.connected?<><p>Open OBS on this computer and enable its WebSocket server under Tools. Then connect it in Mymio.</p>
        <Link className="button small" href="/streamer/?tab=connections#obs-connection-settings">Open OBS connection</Link></>
        :status.active===null?<p>{status.message||'In OBS, open Settings → Output and enable Replay Buffer. Apply the change, then refresh here.'}</p>
        :status.active===false?<><p>Start the buffer before the next play. OBS begins collecting footage from that moment.</p>
          <button type="button" className="button primary" disabled={disabled} onClick={()=>void run('start')}><Play size={15}/>Start Replay Buffer</button></>
        :<><p>Save the footage OBS has buffered so far. Keep playing and capture another moment whenever you like.</p>
          <div className="studio-obs-actions"><button type="button" className="button primary" disabled={disabled} onClick={()=>void run('capture')}><Clapperboard size={15}/>Save replay to Studio</button>
          <button type="button" className="button" disabled={disabled} onClick={()=>void run('last')} title="Open the most recent replay saved in OBS, including saves from your OBS hotkey"><Save size={15}/>Import last OBS replay</button></div></>}
    </div>}
    {action&&<p role="status">{action==='start'?'Starting the Replay Buffer in OBS…':action==='capture'?'Saving the replay in OBS and preparing the file for Studio…':'Importing the most recently saved OBS replay…'}</p>}
    {replays.length>0&&<div className="studio-obs-saved"><h4><Check size={16}/>Recent saved replays</h4>
      {replays.some(replay=>replay.id===lastSaved)&&<p role="status">Replay saved. Choose Edit replay to open it.</p>}
      <ul aria-label="Captured replays">{replays.map(replay=><li key={replay.id}><div className="studio-source-item"><strong>{replay.name}</strong><small>{videoTime(replay.duration)} · {replay.width} × {replay.height}</small></div>
        <button type="button" className={`button small${lastSaved===replay.id?' primary':''}`} disabled={!!opening} aria-label={'Edit replay '+replay.name} onClick={()=>void editReplay(replay)}>{opening===replay.id?'Opening…':'Edit replay'} <ArrowRight size={14}/></button></li>)}</ul></div>}
    {historyError&&<p role="status">Recent saved replays could not be loaded. <button className="sve-text-button" onClick={()=>setHistoryCheck(n=>n+1)}>Retry replay list</button></p>}
    <StudioObsRecordings active={active} recordings={recordings} opening={opening} onEdit={replay=>void editReplay(replay)}/>
    {(status||voice.stage!=='off')&&<StudioVoiceCommand connected={!!status?.connected} buffer={status?.active??null}/>}
    <details className="studio-source-connect"><summary>Set the replay length or use a hotkey</summary>
      <p>In OBS Settings → Output → Replay Buffer, set how much footage to keep. In Settings → Hotkeys, assign Save Replay. After a hotkey save, choose Import last OBS replay here.</p></details>
  </div>;
}
