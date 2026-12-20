'use client';

import {useEffect,useState} from 'react';
import {LayoutDashboard} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import './producer-tools.css';

type Item={id:string;name:string};
type Meld={connected:boolean;message?:string;scenes?:Item[];audio?:(Item&{monitoring:boolean;muted:boolean})[];
  layers?:(Item&{scene:string;visible:boolean})[];controls?:string[];preview?:string;program?:string;
  recording?:boolean|null;streaming?:boolean|null};
const endpoint='/api/production/meld';

export function MeldControls({locked=false}:{locked?:boolean}){
  useProducerAnchor('meld-controls');
  const [open,setOpen]=useState(false),[state,setState]=useState<Meld|null>(null);
  const [next,setNext]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [confirmRecord,setConfirmRecord]=useState(false);
  useEffect(()=>{
    if(!open)return;
    const ctl=new AbortController();
    void streamControlApi<Meld>(endpoint,{signal:ctl.signal}).then(setState)
      .catch(reason=>{if(!ctl.signal.aborted)setError(reason instanceof Error?reason.message:'Unable to check Meld.');});
    return()=>ctl.abort();
  },[open]);
  async function change(action?:string,target?:string,expected?:boolean){
    if(busy||action&&locked)return;
    setBusy(true);setError('');
    try{setState(await streamControlApi<Meld>(endpoint,action?{method:'POST',headers:{'X-Mymio-Production-Tools':'1'},
      body:JSON.stringify({action,target,program:state?.program,expected})}:{}));}
    catch(reason){setError(reason instanceof Error?reason.message:'Meld did not confirm this action.');}
    finally{setBusy(false);}
  }
  const control=(name:string)=>state?.controls?.includes(name)===true;
  const scene=(id?:string)=>state?.scenes?.find(row=>row.id===id)?.name??'—';
  return <details className="panel producer-tool" id="meld-controls" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><LayoutDashboard size={17}/>Meld Studio controls</summary>
    {open&&<div className="producer-tool-content">
      <p>Connects to Meld Studio on this computer. Active OBS controls stay separate.</p>
      <button className="button small" type="button" disabled={busy} onClick={()=>void change()}>Refresh Meld connection</button>
      {error&&<p role="alert" className="workspace-feedback is-error">{error}</p>}
      {state?.message&&<p role="status">{state.message}</p>}
      {state?.connected&&<>
        <dl className="production-facts"><div><dt>Program</dt><dd>{scene(state.program)}</dd></div><div><dt>Preview</dt><dd>{scene(state.preview)}</dd></div>
          <div><dt>Meld status</dt><dd>{state.streaming?'Streaming':'Off air'} · {state.recording?'Recording':'Recorder idle'}</dd></div></dl>
        <div className="producer-controls">
          <label>Next Meld scene<select value={next} onChange={event=>setNext(event.target.value)} disabled={locked||busy}>
            <option value="">Choose a scene</option>{state.scenes?.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
          <button type="button" className="button" disabled={locked||busy||!next||!control('setStagedScene')} onClick={()=>void change('stage',next)}>Set Meld preview</button>
          <button type="button" className="button primary" disabled={locked||busy||!state.preview||state.preview===state.program||!control('showScene')}
            onClick={()=>void change('take',state.preview)}>Take Meld preview live</button>
          {control('toggleRecord')&&typeof state.recording==='boolean'&&<button type="button" className="button" disabled={locked||busy}
            onClick={()=>setConfirmRecord(true)}>{state.recording?'Stop':'Start'} Meld recording</button>}
        </div>
        {confirmRecord&&typeof state.recording==='boolean'&&<div className="producer-controls"><span>{state.recording?'Stop':'Start'} recording in Meld?</span>
          <button type="button" className="button" onClick={()=>setConfirmRecord(false)}>Cancel</button>
          <button type="button" className="button primary" disabled={locked||busy} onClick={()=>{
            setConfirmRecord(false);void change('record',undefined,state.recording!);
          }}>Confirm</button></div>}
        {!!state.audio?.length&&<details><summary>Audio tracks</summary>{state.audio.map(row=><div key={row.id} className="producer-controls">
          <strong>{row.name}</strong><button className="button small" type="button" disabled={locked||busy||!control('toggleMute')}
            onClick={()=>void change('mute',row.id,row.muted)}>{row.muted?'Unmute':'Mute'}</button>
          <button className="button small" type="button" disabled={locked||busy||!control('toggleMonitor')}
            onClick={()=>void change('monitor',row.id,row.monitoring)}>{row.monitoring?'Stop monitoring':'Monitor'}</button></div>)}</details>}
        {!!state.layers?.some(row=>row.scene===state.program)&&<details><summary>Program layers</summary>
          {state.layers.filter(row=>row.scene===state.program).map(row=><div key={row.id} className="producer-controls"><strong>{row.name}</strong>
            <button className="button small" type="button" disabled={locked||busy||!control('toggleLayer')}
              onClick={()=>void change('layer',row.id,row.visible)}>{row.visible?'Hide':'Show'}</button></div>)}</details>}
      </>}
    </div>}
  </details>;
}
