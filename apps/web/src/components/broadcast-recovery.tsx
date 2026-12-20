'use client';

import {useEffect,useRef,useState} from 'react';
import {LifeBuoy} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import './broadcast-recovery.css';

const base='/api/production/recovery';
const headers={'X-Mymio-Production-Tools':'1'};
type Recovery={connected:boolean;collection:string|null;scenes:string[];program:string|null;holding:string|null;return_scene:string|null;
  armed:boolean;phase:string;signal:string;message:string};
const states:Record<string,string>={idle:'Disarmed',watching:'Watching',unstable:'Encoder reconnecting',holding:'Holding scene',
  recovered:'Encoder recovered',lost:'OBS connection lost',error:'Recovery needs attention'};

export function BroadcastRecoveryPanel({active}:{active:boolean}){
  const [open,setOpen]=useState(false),[data,setData]=useState<Recovery|null>(null),[scene,setScene]=useState('');
  const [automatic,setAutomatic]=useState(false),[delay,setDelay]=useState('8');
  const [image,setImage]=useState<{image:string;scene:string}|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const disclosure=useRef<HTMLDetailsElement>(null);
  useEffect(()=>{setOpen(Boolean(disclosure.current?.open));},[]);
  useEffect(()=>{
    if(!active||!open)return;
    const controller=new AbortController();let loading=false;
    const stop=pollWhileVisible(()=>{
      if(busy||loading)return;
      loading=true;
      void streamControlApi<Recovery>(base,{signal:controller.signal}).then(value=>{
        if(!controller.signal.aborted)setData(value);
      }).catch(reason=>{if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:'Could not reach broadcast recovery.');})
        .finally(()=>{loading=false;});
    },4500);
    return()=>{controller.abort();stop();};
  },[active,open,busy]);
  const selected=data?.scenes.includes(scene)?scene:data?.holding??'';
  async function act(action:'preview'|'arm'|'disarm'|'program',body?:object){
    if(busy)return;
    setBusy(true);setError('');
    try{
      if(action==='preview'){
        const query=new URLSearchParams({scene:selected,collection:data?.collection??''});
        setImage(await streamControlApi<{image:string;scene:string}>(base+'/preview?'+query));
      }else setData(await streamControlApi<Recovery>(base+'/'+action,{method:'POST',headers,body:body?JSON.stringify(body):undefined}));
    }catch(reason){setError(reason instanceof Error?reason.message:'Could not complete that recovery action.');}
    finally{setBusy(false);}
  }
  return <details ref={disclosure} className="panel broadcast-recovery" id="broadcast-recovery" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><LifeBuoy size={17}/> Broadcast recovery {data?.armed&&<small>{states[data.phase]??'Armed'}</small>}</summary>
    {open&&<div className="recovery-body">
      {error&&<p role="alert">{error}</p>}
      {!data&&!error&&<p role="status">Checking the OBS connection…</p>}
      {data&&<>
        <div className="recovery-banner" role="status" data-state={data.phase}><strong>{states[data.phase]??'Waiting for OBS'}</strong>
          <span>{data.connected?data.message:'Connect OBS to select and preview a holding scene.'}</span></div>
        {data.connected?<>
          <div className="recovery-facts"><span>OBS program <strong>{data.program??'Unavailable'}</strong></span>
            <span>Encoder <strong>{data.signal==='sending'?'Sending':data.signal==='reconnecting'?'Reconnecting':data.signal==='offline'?'Offline':'Waiting for a check'}</strong></span></div>
          <label>Holding scene<select value={selected} onChange={event=>{setScene(event.currentTarget.value);setImage(null);}} disabled={busy||data.armed}>
            <option value="">Choose a scene</option>{data.scenes.map(name=><option value={name} key={name}>{name}</option>)}</select></label>
          <div className="recovery-actions"><button type="button" className="button" disabled={busy||!selected} onClick={()=>void act('preview')}>Preview privately</button>
            {data.return_scene&&<button type="button" className="button primary" disabled={busy||!data.program}
              onClick={()=>void act('program',{action:'restore',program:data.program})}>Return to {data.return_scene}</button>}
            {!data.return_scene&&data.holding&&data.program!==data.holding&&<button type="button" className="button" disabled={busy||!data.program}
              onClick={()=>void act('program',{action:'hold',program:data.program})}>Take saved holding scene</button>}</div>
          {image?.image&&<figure className="recovery-preview"><img src={image.image} alt={'Private preview of '+image.scene}/><figcaption>Private preview · {image.scene}</figcaption></figure>}
          <details className="recovery-rule" open={automatic||undefined}><summary>Automatic scene switch</summary>
            <label className="recovery-toggle"><input type="checkbox" checked={automatic} disabled={busy||data.armed}
              onChange={event=>setAutomatic(event.currentTarget.checked)}/>Take the holding scene while OBS is reconnecting</label>
            {automatic&&<label>Wait before switching<select value={delay} disabled={busy||data.armed} onChange={event=>setDelay(event.currentTarget.value)}>
              {[4,8,12,20,30].map(seconds=><option value={seconds} key={seconds}>{seconds} seconds</option>)}</select></label>}
            <p>Mymio switches inside OBS. Check the destination after OBS reconnects and return to your show when ready.</p>
          </details>
          <div>{data.armed?<button className="button" type="button" disabled={busy} onClick={()=>void act('disarm')}>Disarm recovery</button>:
            <button className="button primary" type="button" disabled={busy||!selected||!data.collection}
              onClick={()=>void act('arm',{scene:selected,collection:data.collection,automatic,delay:Number(delay)})}>Arm recovery</button>}</div>
        </>:<p>Open the OBS connection from Streamer, then return here.</p>}
      </>}
      <details className="recovery-rule"><summary>Keep broadcasting when this computer is offline</summary>
        <p>For a hosted fallback, open your Restream encoder event and configure its backup stream. Select a fallback video in Restream and check how long it will play. A second encoder and network can keep live video running.</p>
        <div className="recovery-actions"><a className="button small" href="https://app.restream.io/" target="_blank" rel="noreferrer">Open Restream</a>
          <a className="text-button" href="https://support.restream.io/en/articles/2014602-set-up-a-backup-stream" target="_blank" rel="noreferrer">Backup setup guide</a></div>
      </details>
    </div>}
  </details>;
}
