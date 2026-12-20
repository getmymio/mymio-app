'use client';

import {useEffect,useState} from 'react';
import {Camera,Copy,ExternalLink} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {streamControlApi} from '@/lib/stream-control-api';
import './producer-tools.css';

const endpoint='/api/production/camera';
type CameraStatus={publishing:boolean;views:number;scenes:string[];source_url:string};

export function CameraStudio({online=true}:{online?:boolean}){
  useProducerAnchor('camera-studio');
  const [open,setOpen]=useState(false),[data,setData]=useState<CameraStatus|null>(null),[scene,setScene]=useState('');
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
  useEffect(()=>{
    if(!open||!online)return;
    const controller=new AbortController();
    async function read(){
      try{
        const result=await streamControlApi<CameraStatus>(endpoint+'/status',{signal:controller.signal});
        if(!controller.signal.aborted){setData(result);setScene(current=>result.scenes.includes(current)?current:'');}
      }catch(reason){if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:'Camera studio status is unavailable.');}
    }
    void read();
    const interval=setInterval(()=>{if(!document.hidden)void read();},6000);
    return()=>{clearInterval(interval);controller.abort();};
  },[open,online]);

  async function place(){
    setBusy(true);setError('');setMessage('');
    try{
      const result=await streamControlApi<{message:string}>(endpoint+'/placement',{method:'POST',headers:{'X-Mymio-Production-Tools':'1'},body:JSON.stringify({scene})});
      setMessage(result.message);
    }catch(reason){setError(reason instanceof Error?reason.message:'OBS could not add the camera.');}
    finally{setBusy(false);}
  }

  return <details className="producer-tool panel" id="camera-studio" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Camera size={17}/>Camera studio</summary>
    {open&&<div className="producer-tool-content">
      <p>Try a camera look privately. Share the processed picture with OBS when you’re ready.</p>
      {data?.publishing&&online&&<p role="status">Camera sharing is active.{data.views>0?` ${data.views} OBS or preview window${data.views===1?'':'s'} connected.`:''}</p>}
      {!online&&<p role="status">Start Mymio to open the camera.</p>}
      <div className="producer-controls">
        {online&&<a className="button primary" href={mediaUrl(endpoint+'/preview/')} target="_blank" rel="noreferrer">Open private camera preview <ExternalLink size={14}/></a>}
        {data&&<button className="button" type="button" onClick={()=>void navigator.clipboard.writeText(data.source_url).then(()=>setMessage('Camera Browser Source URL copied.')).catch(()=>setMessage(data.source_url))}><Copy size={14}/>Copy OBS URL</button>}
      </div>
      {!!data?.scenes.length&&<div className="producer-controls">
        <label>OBS scene<select value={scene} onChange={event=>setScene(event.target.value)}><option value="">Choose a scene</option>{data.scenes.map(value=><option key={value}>{value}</option>)}</select></label>
        <button className="button" type="button" disabled={!online||!scene||busy} onClick={()=>void place()}>Add hidden camera source</button>
      </div>}
      {message&&<p role="status">{message}</p>}{error&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
    </div>}
  </details>;
}
