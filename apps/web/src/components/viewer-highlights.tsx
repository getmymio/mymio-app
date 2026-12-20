'use client';

import {useEffect,useRef,useState} from 'react';
import {Clapperboard,Download,Film,Play,X} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {streamControlApi} from '@/lib/stream-control-api';
import {ChatDialog} from './chat-dialog';
import './producer-tools.css';
import './viewer-highlights.css';

const endpoint='/api/production/viewer-highlights';
const headers={'X-Mymio-Production-Tools':'1'};
type Format='mp4'|'gif';
type Row={id:string;viewer:string;title:string;status:'capturing'|'review'|'rendering'|'ready'|'failed';created_at:string;
  duration:number|null;message:string;preview?:string;exports:Partial<Record<Format,{url:string;start_ms:number;end_ms:number}>>};
type Snapshot={connected:boolean;active:string|null;requests:Row[]};
const label:Record<Row['status'],string>={capturing:'Capturing',review:'Ready to review',rendering:'Exporting',ready:'Export ready',failed:'Capture failed'};
const date=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'});

function time(ms:number){
  const seconds=Math.floor(ms/1000);
  return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}.${Math.floor(ms%1000/100)}`;
}

export function ViewerHighlights({online=true}:{online?:boolean}){
  useProducerAnchor('viewer-highlights');
  const [open,setOpen]=useState(false),[data,setData]=useState<Snapshot|null>(null),[selected,setSelected]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const row=data?.requests.find(item=>item.id===selected);
  const active=Boolean(data?.active);

  useEffect(()=>{
    if(!open||!online)return;
    let finished=false, timer:ReturnType<typeof setTimeout>;
    const controller=new AbortController();
    async function refresh(){
      let period=6200;
      try{
        if(!document.hidden){
          const latest=await streamControlApi<Snapshot>(endpoint,{signal:controller.signal});
          if(!finished){setData(latest);if(latest.active)period=850;}
        }
      }catch(reason){if(!finished)setError(reason instanceof Error?reason.message:'Could not open viewer highlights.');}
      if(!finished)timer=setTimeout(()=>void refresh(),period);
    }
    void refresh();
    return()=>{finished=true;controller.abort();clearTimeout(timer);};
  },[open,online]);

  async function command(path='',method='POST',body?:object){
    setError('');setBusy(true);
    try{
      await streamControlApi(endpoint+path,{method,headers,body:body?JSON.stringify(body):undefined});
      setData(await streamControlApi<Snapshot>(endpoint));
    }catch(reason){setError(reason instanceof Error?reason.message:'The highlight action did not finish.');}
    finally{setBusy(false);}
  }

  return <details className="producer-tool panel" id="viewer-highlights" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Clapperboard size={17}/>Viewer highlights</summary>
    {open&&<div className="producer-tool-content viewer-highlights">
      <div className="viewer-highlight-heading"><p>Review a saved replay and export the part you want to share. Add <strong>Request a highlight</strong> to an interaction rule to let viewers submit moments.</p>
        <button type="button" className="button" disabled={!online||busy||active||!data?.connected} onClick={()=>void command()}><Film size={16}/>Capture a replay</button></div>
      {(!online||data&&!data.connected)&&<p role="status">Connect OBS and start its Replay Buffer to capture a moment.</p>}
      {error&&!row&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
      {!data&&online&&!error&&<p role="status">Reading highlight requests…</p>}
      {data?.requests.length===0&&<p className="viewer-highlight-empty">The review list is empty.</p>}
      {data?.requests.length ? <ul className="viewer-highlight-list">{data.requests.map(item=><li key={item.id}>
        <div><strong>{item.title||`${item.viewer}’s highlight`}</strong><small>{date.format(new Date(item.created_at))}</small></div>
        <span className="viewer-highlight-status" data-status={item.status}>{label[item.status]}</span>
        <button className="button small" type="button" onClick={()=>setSelected(item.id)}>{item.preview?'Review clip':'View details'}</button>
      </li>)}</ul>:null}
      {row&&<ChatDialog id="viewer-highlight-review" title={row.title||'Review highlight'} onClose={()=>{setSelected('');setError('');}}>
        <HighlightReview key={row.id+':'+row.duration} row={row} active={active||busy} error={error} dismiss={()=>void command('/'+row.id,'DELETE')}
          exportClip={(format,start_ms,end_ms)=>void command('/'+row.id+'/export','POST',{format,start_ms,end_ms})}/>
      </ChatDialog>}
    </div>}
  </details>;
}

function HighlightReview({row,active,error,dismiss,exportClip}:{row:Row;active:boolean;error:string;dismiss:()=>void;
  exportClip:(format:Format,start:number,end:number)=>void}){
  const duration=Math.floor((row.duration??0)*1000);
  const video=useRef<HTMLVideoElement>(null);
  const selectionPlaying=useRef(false);
  const [start,setStart]=useState(()=>Math.max(0,duration-12_000)),[end,setEnd]=useState(duration);
  const [format,setFormat]=useState<Format>('mp4'),[previewError,setPreviewError]=useState(false),[videoTime,setVideoTime]=useState(0);
  const maxLength=format==='gif'?15_000:45_000;
  const clipLength=end-start;

  function playSelection(){
    const node=video.current;
    if(node){selectionPlaying.current=true;node.currentTime=start/1000;void node.play().catch(()=>setPreviewError(true));}
  }
  function currentBound(which:'start'|'end',candidate:number){
    if(which==='start')setStart(Math.min(end-500,Math.max(0,candidate)));
    else setEnd(Math.max(start+500,Math.min(duration,candidate)));
  }
  return <div className="viewer-highlight-review">
    <p role="status">{row.message}</p>{error&&<p role="alert" className="workspace-feedback is-error">{error}</p>}
    {row.preview&&duration>=500&&<>
      <video ref={video} controls preload="metadata" aria-label="Review saved replay" src={mediaUrl(row.preview)}
        onError={()=>setPreviewError(true)} onPause={()=>{selectionPlaying.current=false;}}
        onTimeUpdate={event=>{const node=event.currentTarget;setVideoTime(Math.floor(node.currentTime*1000));if(selectionPlaying.current&&node.currentTime>=end/1000&&!node.seeking)node.pause();}}/>
      {previewError&&<p role="status">This browser could not preview the OBS format. Choose a range to export a compatible MP4.</p>}
      <div className="viewer-highlight-range" aria-hidden="true"><span style={{left:`${start/duration*100}%`,width:`${clipLength/duration*100}%`}}/><i style={{left:`${Math.min(100,videoTime/duration*100)}%`}}/></div>
      <div className="viewer-highlight-trims">
        <label>Clip starts at {time(start)}<input type="range" min={0} max={duration} step={50} value={start} onChange={event=>currentBound('start',Number(event.target.value))}/></label>
        <label>Clip ends at {time(end)}<input type="range" min={0} max={duration} step={50} value={end} onChange={event=>currentBound('end',Number(event.target.value))}/></label>
      </div>
      <div className="producer-controls"><button type="button" className="button small" disabled={previewError} onClick={playSelection}><Play size={14}/>Play selection</button>
        <button type="button" className="button small" disabled={previewError} onClick={()=>currentBound('start',videoTime)}>Start at playhead</button>
        <button type="button" className="button small" disabled={previewError} onClick={()=>currentBound('end',videoTime)}>End at playhead</button>
        <button type="button" className="button small" onClick={()=>{setEnd(duration);setStart(Math.max(0,duration-12_000));}}>Last 12 seconds</button></div>
      <div className="producer-controls"><label>Export format<select value={format} onChange={event=>setFormat(event.target.value==='gif'?'gif':'mp4')}>
        <option value="mp4">MP4 video with sound</option><option value="gif">Looping GIF</option></select></label>
        <button type="button" className="button primary" disabled={active||clipLength<500||clipLength>maxLength} onClick={()=>exportClip(format,start,end)}>Approve and export</button>
      </div>
      {clipLength>maxLength&&<p role="status">Choose {maxLength/1000} seconds or less for {format.toUpperCase()}.</p>}
      {Object.entries(row.exports).map(([kind,clip])=><a className="button" key={kind} href={mediaUrl(clip.url)}><Download size={14}/>Download {kind.toUpperCase()} · {time(clip.start_ms)}–{time(clip.end_ms)}</a>)}
    </>}
    <button className="button small viewer-highlight-dismiss" type="button" disabled={active} onClick={dismiss}><X size={14}/>Dismiss request</button>
  </div>;
}
