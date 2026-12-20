'use client';

import {useEffect, useRef, useState, type ReactNode} from 'react';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {Clapperboard, Eye, Film, Radio, RefreshCw, Shield} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import './obs-production.css';

type Snapshot = {
  connected:boolean; studio_mode:boolean; program:string|null; preview:string|null;
  scenes:string[]; collection:string|null; holding:string|null; return_scene:string|null;
  media_message:string; automation:{source:string;next_scene:string}|null;
};
type Frame = {name:string; image:string|null};
type Frames = {program:Frame; preview:Frame|null};
type Options = {scene:string;media:string[]};
const endpoint='/api/obs-production';
const headers={'X-Mymio-Obs-Production':'1'};
const errorText=(error:unknown)=>error instanceof Error?error.message:'Mymio could not finish this OBS action.';
const imgPattern=/^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/;

function Monitor({kind, scene, frame}:{kind:'program'|'preview';scene:string|null;frame?:Frame|null}){
  const label = kind==='program'?'Program · On air':'Preview · Up next';
  return <figure className={'obs-production-monitor obs-monitor-'+kind}>
    <figcaption>{kind==='program'?<Radio size={15}/>:<Eye size={15}/>} <strong>{label}</strong></figcaption>
    <div className="obs-production-frame">
      {frame?.name===scene&&frame.image&&imgPattern.test(frame.image)?
        // OBS provides a low-resolution snapshot, already sized for the control panel.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={frame.image} alt={kind==='program'?'OBS program snapshot':'OBS preview snapshot'}/>:
        <span>{scene?'Frame unavailable':'No scene selected'}</span>}
    </div>
    <span>{scene||'—'}</span>
  </figure>;
}

export function ObsProductionPanel({locked=false,monitor,children}:{locked?:boolean;monitor?:boolean;children?:ReactNode}){
  useProducerAnchor(monitor?'producer-monitor':'obs-production');
  const [open,setOpen]=useState(Boolean(monitor));
  const [state,setState]=useState<Snapshot|null>(null);
  const [frames,setFrames]=useState<Frames|null>(null);
  const [keepFrames,setKeepFrames]=useState(Boolean(monitor));
  const [preview,setPreview]=useState('');
  const [holding,setHolding]=useState<string|null>(null);
  const [settingsOpen,setSettingsOpen]=useState(false);
  const [mediaOpen,setMediaOpen]=useState(false);
  const [options,setOptions]=useState<Options|null>(null);
  const [source,setSource]=useState('');
  const [nextScene,setNextScene]=useState('');
  const [busy,setBusy]=useState('');
  const [readError,setReadError]=useState('');
  const [actionError,setActionError]=useState('');
  const [optionsError,setOptionsError]=useState('');
  const [frameError,setFrameError]=useState('');
  const [frameBusy,setFrameBusy]=useState(false);
  const revision=useRef(0);
  const action=useRef(false);
  const frameRequest=useRef<AbortController|null>(null);
  const show=Boolean(open&&state?.connected&&!readError);
  const active=show&&!locked&&!busy;
  const program=state?.program??null, previewScene=state?.preview??null, collection=state?.collection??null;

  useEffect(()=>{
    if(!open)return;
    const lifetime=new AbortController();
    let pending=false;
    const stop=pollWhileVisible(()=>{
      if(pending||action.current)return;
      pending=true;
      const version=revision.current;
      void streamControlApi<Snapshot>(endpoint,{cache:'no-store',signal:lifetime.signal}).then(value=>{
        if(lifetime.signal.aborted||version!==revision.current)return;
        if(!value||typeof value.connected!=='boolean'||!Array.isArray(value.scenes))throw new Error('OBS production returned an unreadable status.');
        setState(value);setReadError('');
      }).catch(error=>{
        if(!lifetime.signal.aborted&&version===revision.current)setReadError(errorText(error));
      }).finally(()=>{pending=false;});
    },2200);
    return()=>{stop();lifetime.abort();};
  },[open]);

  useEffect(()=>{
    // New collections cannot reuse a draft intended for the old scene list.
    setHolding(null);setPreview('');
  },[collection]);

  useEffect(()=>{
    if(!show||!program||!mediaOpen)return;
    const lifetime=new AbortController();
    setOptionsError('');
    void streamControlApi<Options>(endpoint+'/media-options',{cache:'no-store',signal:lifetime.signal}).then(result=>{
      if(!lifetime.signal.aborted)setOptions(result.scene===program?result:null);
    }).catch(error=>{if(!lifetime.signal.aborted)setOptionsError(errorText(error));});
    return()=>lifetime.abort();
  },[show,program,mediaOpen]);

  async function getFrames(){
    if(frameRequest.current)return;
    const controller=new AbortController();
    frameRequest.current=controller;
    setFrameBusy(true);
    try{
      const result=await streamControlApi<Frames>(endpoint+'/frames',{cache:'no-store',signal:controller.signal});
      if(!controller.signal.aborted){setFrames(result);setFrameError('');}
    }catch(error){if(!controller.signal.aborted)setFrameError(errorText(error));}
    finally{if(frameRequest.current===controller){frameRequest.current=null;setFrameBusy(false);}}
  }

  useEffect(()=>{
    if(!show||!program)return;
    if(keepFrames){
      const stop=pollWhileVisible(()=>void getFrames(),3000);
      return()=>{stop();frameRequest.current?.abort();frameRequest.current=null;setFrameBusy(false);};
    }
    void getFrames();
    return()=>{frameRequest.current?.abort();frameRequest.current=null;setFrameBusy(false);};
  },[show,program,previewScene,keepFrames]);

  async function send(path:string,body?:object,method='POST'){
    if(action.current||locked||!state?.connected||readError)return false;
    action.current=true;revision.current++;
    setBusy(path);setActionError('');
    try{
      const value=await streamControlApi<Snapshot>(endpoint+path,{method,headers,body:body?JSON.stringify(body):undefined});
      setState(value);setReadError('');
      return true;
    }catch(error){setActionError(errorText(error));return false;}
    finally{action.current=false;setBusy('');}
  }

  const media=options?.scene===program?options?.media??[]:[];
  const waiting=state?.automation;
  const validHolding=Boolean(state?.holding&&state.scenes.includes(state.holding));
  const content = <div className="obs-production-content">
      {readError?<p role="alert">{readError}</p>:!state?<p role="status">Checking the OBS connection…</p>:
        !state.connected?<p role="status">Connect OBS in Streamer to prepare your next scene.</p>:null}
      {show&&state&&<>
        <div className="obs-production-monitors">
          <Monitor kind="program" scene={program} frame={frames?.program}/>
          <Monitor kind="preview" scene={previewScene} frame={frames?.preview}/>
        </div>
        <div className="obs-production-bar">
          <button type="button" className="button small" disabled={frameBusy} onClick={()=>void getFrames()} aria-label="Refresh OBS frames"><RefreshCw size={15}/>{frameBusy?'Refreshing…':'Refresh frames'}</button>
          <label className="obs-production-check"><input type="checkbox" checked={keepFrames} onChange={event=>setKeepFrames(event.currentTarget.checked)}/>Keep frames updated</label>
        </div>
        {frameError&&<p role="status">{frameError}</p>}
        {actionError&&<p role="alert" className="cue-error">{actionError}</p>}
        {state.studio_mode?<div className="obs-production-bar">
          <label>Next scene<select aria-label="Next scene" value={preview||previewScene||''} onChange={event=>setPreview(event.currentTarget.value)} disabled={!active}>
            <option value="">Choose scene</option>{state.scenes.map(scene=><option key={scene}>{scene}</option>)}
          </select></label>
          <button type="button" className="button" disabled={!active||!preview||preview===previewScene}
            onClick={async()=>{if(await send('/preview',{scene:preview}))setPreview('');}}>Set preview</button>
          <button type="button" className="button primary" disabled={!active||!program||!previewScene||previewScene===program||Boolean(preview&&preview!==previewScene)}
            onClick={()=>void send('/take',{program,scene:previewScene})}>Take live</button>
        </div>:<div className="obs-production-bar">
          <p>Enable Studio Mode to select the next scene privately.</p>
          <button type="button" className="button" disabled={!active} onClick={()=>void send('/mode')}>Enable OBS Studio Mode</button>
        </div>}

        {children}
        {!monitor&&<><section className="obs-production-section" aria-label="Holding scene">
          <h3><Shield size={15}/> Holding scene</h3>
          <div className="obs-production-bar">
            {validHolding&&<button type="button" className="button" disabled={!active||!program||state.holding===program}
              onClick={()=>void send('/hold',{program})}>Go to {state.holding}</button>}
            {state.return_scene&&<button type="button" className="button primary" disabled={!active} onClick={()=>void send('/restore',{program})}>Return to {state.return_scene}</button>}
            <button type="button" className="text-button" aria-expanded={settingsOpen} onClick={()=>setSettingsOpen(!settingsOpen)}>{validHolding?'Change holding scene':'Choose holding scene'}</button>
          </div>
          {settingsOpen&&<form className="obs-production-bar" onSubmit={async event=>{
            event.preventDefault();
            if(holding!==null&&await send('/holding',{collection,scene:holding||null},'PUT')){setHolding(null);setSettingsOpen(false);}
          }}>
            <label>Holding scene<select aria-label="Holding scene" value={holding??state.holding??''} onChange={event=>setHolding(event.currentTarget.value)} disabled={!active}>
              <option value="">None</option>
              {state.holding&&!validHolding&&<option value={state.holding}>{state.holding} (unavailable)</option>}
              {state.scenes.map(scene=><option key={scene}>{scene}</option>)}
            </select></label>
            <button className="button" disabled={!active||holding===null||!collection}>Save holding scene</button>
          </form>}
        </section>

        <details className="obs-production-section" onToggle={event=>setMediaOpen(event.currentTarget.open)}>
          <summary><Film size={15}/> Play a clip, then switch scenes</summary>
          {mediaOpen&&<form className="obs-production-bar" onSubmit={event=>{
            event.preventDefault();
            if(source&&nextScene&&media.includes(source)&&state.scenes.includes(nextScene))void send('/media',{program,source,next_scene:nextScene});
          }}>
            <label>Media Source on program<select value={media.includes(source)?source:''} onChange={event=>setSource(event.currentTarget.value)} disabled={!active||Boolean(waiting)}>
              <option value="">{options?.scene===program?'Choose a source':'Checking sources…'}</option>
              {media.map(name=><option key={name}>{name}</option>)}
            </select></label>
            <label>When the clip ends<select value={nextScene===program?'':nextScene} onChange={event=>setNextScene(event.currentTarget.value)} disabled={!active||Boolean(waiting)}>
              <option value="">Choose next scene</option>{state.scenes.filter(scene=>scene!==program).map(scene=><option key={scene}>{scene}</option>)}
            </select></label>
            <button className="button" disabled={!active||Boolean(waiting)||!media.includes(source)||!nextScene||nextScene===program}>Play and auto-switch</button>
            {optionsError&&<p role="status">{optionsError}</p>}
            {options?.scene===program&&!media.length&&<p>Add a local Media Source to the program scene in OBS.</p>}
          </form>}
        </details>
        {waiting&&<div className="obs-production-armed" role="status">
          <p>Waiting for {waiting.source} to finish before switching to {waiting.next_scene}.</p>
          <button type="button" className="button" disabled={!active} onClick={()=>void send('/media/cancel')}>Cancel auto-switch</button>
        </div>}
        {state.media_message&&<p role="status">{state.media_message}</p>}</>}
      </>}
    </div>;
  return monitor?<div id="producer-monitor" className="obs-production">{content}</div>:<details id="obs-production" className="obs-production" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Clapperboard size={17} aria-hidden="true"/> OBS production</summary>
    {open&&content}
  </details>;
}
