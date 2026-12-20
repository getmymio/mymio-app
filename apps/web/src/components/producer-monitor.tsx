'use client';

import {useEffect,useState} from 'react';
import {Monitor} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {ChatDialog} from './chat-dialog';
import {ObsProductionPanel} from './obs-production';

const endpoint='/api/production/monitor';
const headers={'X-Mymio-Production-Tools':'1'};
type View='program'|'preview'|'multiview'|'source';
type Stats={queue:Record<string,number>;active:{delivery_phase?:string}|null;paused:boolean;streaming:boolean|null;reconnecting:boolean|null;recording:boolean|null;fps:number|null;render_skips:number|null;encode_skips:number|null;levels:Record<string,number>};
type Outputs={monitors:{index:number;name:string;width:number;height:number}[];sources:string[]};
const message=(error:unknown)=>error instanceof Error?error.message:'The producer monitor is unavailable.';

export function ProducerMonitor({online,openQueue}:{online?:boolean;openQueue?:()=>void}){
  const [open,setOpen]=useState(false);
  return <>
    <button className="button" disabled={online===false} type="button" onClick={()=>setOpen(true)}><Monitor size={16}/> Producer monitor</button>
    {open&&<ChatDialog id="producer-monitor-dialog" title="Producer monitor" onClose={()=>setOpen(false)}>
      <ObsProductionPanel monitor><ProducerSignals openQueue={openQueue?()=>{setOpen(false);openQueue();}:undefined}/></ObsProductionPanel>
    </ChatDialog>}
  </>;
}

function ProducerSignals({openQueue}:{openQueue?:()=>void}){
  const [stats,setStats]=useState<Stats|null>(null);
  const [meters,setMeters]=useState(false);
  const [reading,setReading]=useState('');
  const [options,setOptions]=useState<Outputs|null>(null);
  const [view,setView]=useState<View>('program');
  const [display,setDisplay]=useState(-1);
  const [source,setSource]=useState('');
  const [busy,setBusy]=useState(false);
  const [result,setResult]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    let pending=false;
    const stop=pollWhileVisible(()=>{
      if(pending)return;
      pending=true;
      void streamControlApi<Stats>(`${endpoint}?meters=${meters}`,{signal:controller.signal,cache:'no-store'})
        .then(value=>{if(!controller.signal.aborted){setStats(value);setReading('');}})
        .catch(error=>{if(!controller.signal.aborted)setReading(message(error));}).finally(()=>{pending=false;});
    },meters?1200:3500);
    return()=>{controller.abort();stop();};
  },[meters]);
  async function refresh(){
    setResult('');setBusy(true);
    try{setOptions(await streamControlApi<Outputs>(`${endpoint}/projectors`));setDisplay(-1);}
    catch(error){setResult(message(error));}
    finally{setBusy(false);}
  }
  async function projector(){
    setResult('');setBusy(true);
    try{
      const value=await streamControlApi<{message:string}>(`${endpoint}/projector`,{method:'POST',headers,
        body:JSON.stringify({view,source,monitor:display,monitor_name:options?.monitors.find(row=>row.index===display)?.name})});
      setResult(value.message);
    }catch(error){setResult(message(error));}
    finally{setBusy(false);}
  }
  return <>
    <section className="obs-production-section" aria-label="Broadcast status">
      {reading&&<p role="status">{reading}</p>}
      {stats&&<div className="obs-production-bar">
        <p><strong>{stats.reconnecting?'Reconnecting':stats.streaming?'Stream live':stats.streaming===false?'Stream offline':'Stream status unavailable'}</strong>{stats.recording?' · Recording':''}</p>
        {stats.fps!==null&&<p>{stats.fps.toFixed(1)} FPS · {stats.render_skips??'—'} render skips · {stats.encode_skips??'—'} encoder skips</p>}
        <p>{stats.queue.queued??0} queued · {stats.queue.held??0} held{stats.active?' · Alert in progress':''}{stats.paused?' · Paused':''}</p>
        {openQueue&&<button type="button" className="button small" onClick={openQueue}>Open alert queue</button>}
      </div>}
      <label className="obs-production-check"><input type="checkbox" checked={meters} onChange={event=>setMeters(event.target.checked)}/>Show OBS audio levels</label>
      {meters&&<div className="obs-production-bar">{Object.entries(stats?.levels??{}).map(([name,value])=><label key={name}>{name} <meter aria-label={`${name} peak level`} min={-65} max={6} value={value}/> {value} dB</label>)}
        {!Object.keys(stats?.levels??{}).length&&<p>Waiting for OBS audio levels.</p>}</div>}
    </section>
    <details className="obs-production-section" onToggle={event=>{if(event.currentTarget.open&&!options&&!busy)void refresh();}}>
      <summary>Open an OBS projector</summary>
      <p>Open a native OBS window or select a display for a full-screen view.</p>
      <div className="obs-production-bar">
        <label>View<select value={view} onChange={event=>setView(event.target.value as View)}><option value="program">Program</option><option value="preview">Preview</option><option value="multiview">Multiview</option><option value="source">Scene or source</option></select></label>
        {view==='source'&&<label>Scene or source<select value={source} onChange={event=>setSource(event.target.value)}><option value="">Choose a scene or source</option>{options?.sources.map(name=><option key={name}>{name}</option>)}</select></label>}
        <label>Display<select value={display} onChange={event=>setDisplay(Number(event.target.value))}><option value={-1}>New window</option>{options?.monitors.map(row=><option key={row.index} value={row.index}>{row.name} · {row.width} × {row.height}</option>)}</select></label>
        <button className="button primary" type="button" disabled={busy||(view==='source'&&!source)} onClick={()=>void projector()}>Open projector</button>
        <button className="button small" type="button" disabled={busy} onClick={()=>void refresh()}>Refresh displays</button>
      </div>
      {result&&<p role="status">{result}</p>}
    </details>
  </>;
}
