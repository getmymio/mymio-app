'use client';

import {useEffect,useRef,useState} from 'react';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {Clapperboard,Download,PackageOpen,Play} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import './producer-tools.css';

const headers={'X-Mymio-Production-Tools':'1'};
const issue=(error:unknown)=>error instanceof Error?error.message:'Mymio could not finish that action.';
const replayEndpoint='/api/production/replay';
const packEndpoint='/api/production/packs';
type Clip={id:string;name:string;duration:number;preview:string};
type ReplaySelection={start_ms:number;end_ms:number;preview:string};
type Replay={queue:Clip[];active:{id:string;scene:string;previous:string;overlay?:boolean;duration_ms?:number;
  cursor_ms?:number;paused?:boolean;volume?:number;loop?:boolean}|null;capturing:boolean;
  message:string|null;program:string|null;scenes:string[];connected:boolean;
  preparing?:string|null;prepared?:Record<string,ReplaySelection>};
type Asset={name:string;bytes:number};
type PackPreview={title:string;scenes:string[];style:boolean;buttons:number;skipped_buttons:string[];files:Asset[]};
type PackOptions={plans:{id:string;title:string}[];styles:{id:string;name:string}[];scenes:string[];imports:Record<string,Asset[]>};

function ReplayLivePosition({cursor,duration,disabled,onSeek}:{cursor:number;duration:number;disabled:boolean;onSeek:(ms:number)=>void}){
  const [scrub,setScrub]=useState<number|null>(null);
  const max=Math.max(0,duration-1);
  const commit=()=>{
    if(scrub!==null&&scrub!==cursor)onSeek(scrub);
    setScrub(null);
  };
  return <label>Live replay position<input type="range" min="0" max={max} step={100}
    value={Math.min(max,scrub??cursor)} disabled={disabled} onChange={event=>setScrub(Number(event.target.value))}
    onPointerUp={commit} onPointerCancel={()=>setScrub(null)} onBlur={commit}
    onKeyUp={event=>{if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','PageUp','PageDown'].includes(event.key))commit();}}/>
  </label>;
}

async function sendPack(path:string,body:FormData){
  const response=await fetch(mediaUrl(packEndpoint+path),{method:'POST',body,headers,signal:AbortSignal.timeout(90_000)});
  if(!response.ok){
    const failed=await response.json().catch(()=>null);
    throw new Error(typeof failed?.detail==='string'?failed.detail:'Mymio could not complete this show pack.');
  }
  return response;
}

export function ShowPacks({planId,onImported}:{planId?:string;onImported?:(id:string)=>void}){
  useProducerAnchor('show-packs');
  const [open,setOpen]=useState(false);
  const [data,setData]=useState<PackOptions|null>(null);
  const [style,setStyle]=useState('');
  const [selectedPlan,setSelectedPlan]=useState('');
  const [assets,setAssets]=useState<File[]>([]);
  const [review,setReview]=useState<{file:File;value:PackPreview}|null>(null);
  const [title,setTitle]=useState('');
  const [mapping,setMapping]=useState<Record<string,string|null>>({});
  const [board,setBoard]=useState(true);
  const [useStyle,setUseStyle]=useState(true);
  const [busy,setBusy]=useState('');
  const [problem,setProblem]=useState('');
  const [notice,setNotice]=useState('');
  const [imported,setImported]=useState<{id:string;files:Asset[]}|null>(null);
  const activePlan=selectedPlan||planId||data?.plans[0]?.id||'';

  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    void streamControlApi<PackOptions>(packEndpoint+'/options',{signal:controller.signal})
      .then(setData).catch(error=>{if(!controller.signal.aborted)setProblem(issue(error));});
    return()=>controller.abort();
  },[open,planId]);

  async function exportPack(){
    setBusy('export');setProblem('');setNotice('');
    const body=new FormData();
    if(style)body.set('style_id',style);
    for(const asset of assets)body.append('media',asset);
    try{
      const response=await sendPack('/export/'+encodeURIComponent(activePlan),body);
      const url=URL.createObjectURL(await response.blob());
      const link=document.createElement('a');
      link.href=url;link.download='mymio-show-pack.zip';link.click();
      setTimeout(()=>URL.revokeObjectURL(url),10_000);
      setNotice('Show pack downloaded.');
    }catch(error){setProblem(issue(error));}
    finally{setBusy('');}
  }

  async function checkPack(file:File){
    setReview(null);setImported(null);setProblem('');
    if(file.size>64*1024*1024+300_000){setProblem('Choose a show pack under 64 MB.');return;}
    setBusy('review');setNotice('');
    const body=new FormData();body.set('pack',file);
    try{
      const response=await sendPack('/review',body);
      const value:PackPreview=await response.json();
      setReview({file,value});setTitle(value.title);setBoard(true);setUseStyle(true);
      setMapping(Object.fromEntries(value.scenes.map(scene=>[scene,data?.scenes.includes(scene)?scene:null])));
    }catch(error){setProblem(issue(error));}
    finally{setBusy('');}
  }

  async function importPack(){
    if(!review||!title.trim())return;
    setBusy('import');setProblem('');
    const body=new FormData();body.set('pack',review.file);
    body.set('choices',JSON.stringify({title:title.trim(),mapping,use_board:board,use_style:useStyle}));
    try{
      const response=await sendPack('/import',body);
      const result:{id:string;title:string;files:Asset[];skipped_buttons:number}=await response.json();
      setImported(result);setReview(null);
      setNotice('Imported '+result.title+(result.skipped_buttons?' · '+result.skipped_buttons+' buttons need local setup.':'.'));
      onImported?.(result.id);
    }catch(error){setProblem(issue(error));}
    finally{setBusy('');}
  }

  const importedFiles=imported?.files??[];
  return <details className="panel producer-tool" id="show-packs" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><PackageOpen size={17}/>Show packs</summary>
    {open&&<div className="producer-tool-content">
      <p>Share a show plan with its portable Launchpad controls, overlay styling, and selected media files.</p>
      {problem&&<p role="alert" className="workspace-feedback is-error">{problem}</p>}
      {notice&&<p role="status">{notice}</p>}
      <section aria-label="Export a show pack" className="producer-subsection">
        <h3>Export</h3>
        <div className="producer-controls">
          <label>Show plan<select value={activePlan} disabled={Boolean(busy)} onChange={event=>setSelectedPlan(event.target.value)}>
            {!data?.plans.length&&<option value="">Save a plan first</option>}
            {data?.plans.map(row=><option value={row.id} key={row.id}>{row.title}</option>)}
          </select></label>
          <label>Overlay style<select value={style} onChange={event=>setStyle(event.target.value)}>
            <option value="">Skip style</option>{data?.styles.map(row=><option value={row.id} key={row.id}>{row.name}</option>)}
          </select></label>
          <label>Media for this show <small>(optional)</small><input type="file" multiple accept="image/png,image/webp,image/jpeg,image/gif,audio/wav,audio/mpeg,audio/ogg,video/mp4,video/webm,video/quicktime"
            onChange={event=>setAssets(Array.from(event.target.files??[]))}/></label>
          <button type="button" className="button" disabled={Boolean(busy)||!activePlan||!data?.plans.length||assets.length>10} onClick={()=>void exportPack()}>
            <Download size={16}/>{busy==='export'?'Packaging…':'Download show pack'}</button>
        </div>
        {assets.length>10&&<p role="alert">Choose up to ten media files.</p>}
      </section>
      <section aria-label="Import a show pack" className="producer-subsection">
        <h3>Import</h3>
        <label>Choose a show pack<input type="file" accept=".zip,application/zip" disabled={Boolean(busy)}
          onChange={event=>{const file=event.target.files?.[0];if(file)void checkPack(file);event.currentTarget.value='';}}/></label>
        {busy==='review'&&<p role="status">Checking the show pack…</p>}
        {review&&<form className="producer-tool-content" onSubmit={event=>{event.preventDefault();void importPack();}}>
          <label>Imported show name<input value={title} maxLength={90} onChange={event=>setTitle(event.target.value)} required/></label>
          <p>{review.value.buttons} portable buttons · {review.value.files.length} media files</p>
          {review.value.skipped_buttons.length>0&&<p>Buttons with local connections to set up separately: {review.value.skipped_buttons.join(', ')}.</p>}
          {review.value.scenes.length>0&&<fieldset><legend>Match scenes to this OBS setup</legend>
            {review.value.scenes.map(scene=><label key={scene}>{scene}<select value={mapping[scene]??''} onChange={event=>setMapping({...mapping,[scene]:event.target.value||null})}>
              <option value="">Leave unassigned</option>{data?.scenes.map(name=><option value={name} key={name}>{name}</option>)}
            </select></label>)}
          </fieldset>}
          {review.value.buttons>0&&<label className="producer-checkbox"><input type="checkbox" checked={board} onChange={event=>setBoard(event.target.checked)}/>Import Launchpad board</label>}
          {review.value.style&&<label className="producer-checkbox"><input type="checkbox" checked={useStyle} onChange={event=>setUseStyle(event.target.checked)}/>Import overlay style as a new preset</label>}
          <button className="button primary" disabled={Boolean(busy)||!title.trim()}>{busy==='import'?'Importing…':'Import a copy'}</button>
        </form>}
        {imported&&importedFiles.length>0&&<ul>{importedFiles.map(file=><li key={file.name}><a download href={mediaUrl(packEndpoint+'/media/'+imported.id+'/'+encodeURIComponent(file.name))}>
          {file.name}</a> · {Math.ceil(file.bytes/1024)} KB</li>)}</ul>}
        {!imported&&Object.keys(data?.imports??{}).length>0&&<details><summary>Previously imported media</summary>{Object.entries(data!.imports).map(([id,files])=>{
          const title=data?.plans.find(plan=>plan.id===id)?.title??'Imported show';
          return <section key={id}><h4>{title}</h4><ul>{files.map(file=><li key={file.name}>
            <a download href={mediaUrl(packEndpoint+'/media/'+id+'/'+encodeURIComponent(file.name))}>{file.name}</a></li>)}</ul></section>;
        })}</details>}
      </section>
    </div>}
  </details>;
}

export function InstantReplay(){
  useProducerAnchor('instant-replay');
  const [open,setOpen]=useState(false);
  const [data,setData]=useState<Replay|null>(null);
  const [selected,setSelected]=useState('');
  const [scene,setScene]=useState('');
  const [mode,setMode]=useState('overlay');
  const [start,setStart]=useState('0');
  const [end,setEnd]=useState('');
  const [position,setPosition]=useState('bottom_right');
  const [size,setSize]=useState(35);
  const [speed,setSpeed]=useState(100);
  const [volume,setVolume]=useState(0);
  const [loop,setLoop]=useState(false);
  const [autoReturn,setAutoReturn]=useState(true);
  const [busy,setBusy]=useState('');
  const [problem,setProblem]=useState('');
  const version=useRef(0);
  const running=useRef(false);
  const preview=useRef<HTMLVideoElement|null>(null);
  const clip=data?.queue.find(item=>item.id===selected);
  const startMs=Math.round(Number(start)*1000);
  const endMs=Math.round(Number(end)*1000);
  const selection=clip?data?.prepared?.[clip.id]:undefined;
  const matchesSelection=selection?.start_ms===startMs&&selection?.end_ms===endMs;
  const validRange=clip&&startMs>=0&&endMs<=Math.round(clip.duration*1000)+50&&endMs-startMs>=500&&endMs-startMs<=120000;
  const active=data?.active;
  useEffect(()=>{
    if(!open)return;
    let reading=false;
    const ctl=new AbortController();
    const stop=pollWhileVisible(()=>{
      if(reading||running.current)return;
      reading=true;
      const current=version.current;
      void streamControlApi<Replay>(replayEndpoint,{signal:ctl.signal}).then(value=>{
        if(!ctl.signal.aborted&&version.current===current&&Array.isArray(value?.queue))setData(value);
      }).catch(error=>{if(!ctl.signal.aborted)setProblem(issue(error));}).finally(()=>{reading=false;});
    },1600);
    return()=>{stop();ctl.abort();};
  },[open]);

  async function change(path:string,body?:object,method='POST'){
    if(running.current)return;
    version.current++;running.current=true;
    setProblem('');setBusy(path);
    try{
      const value=await streamControlApi<Replay>(replayEndpoint+path,{method,headers,body:body?JSON.stringify(body):undefined});
      setData(value);
    }catch(error){setProblem(issue(error));}
    finally{setBusy('');running.current=false;}
  }

  return <details className="panel producer-tool" id="instant-replay" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Clapperboard size={17}/>Instant replay</summary>
    {open&&<div className="producer-tool-content">
      <p>Save a moment from the OBS Replay Buffer, preview it privately, then choose how it appears on stream.</p>
      {problem&&<p role="alert" className="workspace-feedback is-error">{problem}</p>}
      {data?.message&&<p role="status">{data.message}</p>}
      <div className="producer-controls">
        <button type="button" className="button" disabled={!data?.connected||!!busy||data.capturing} onClick={()=>void change('/capture')}>{data?.capturing?'Saving replay…':'Queue OBS replay'}</button>
        <a className="button" href="/live/streamer/#viewer-highlights">Review viewer highlight requests</a>
        {active&&<button type="button" className="button primary" disabled={!!busy} onClick={()=>void change('/return')}>
          {active.overlay?'Dismiss replay':'Return to program'}</button>}
      </div>
      {active?.overlay&&<section className="producer-subsection" aria-label="On-air replay controls">
        <h3>On-air replay · {active.scene}</h3>
        <div className="producer-controls">
          <button type="button" className="button small" disabled={!!busy} onClick={()=>void change('/overlay/control',
            {action:active.paused?'play':'pause'})}>{active.paused?'Resume replay':'Pause replay'}</button>
          <button type="button" className="button small" disabled={!!busy} onClick={()=>void change('/overlay/control',
            {action:'restart'})}>Restart replay</button>
          <button type="button" className="button small" disabled={!!busy} onClick={()=>void change('/overlay/control',
            {action:'volume',value:active.volume?0:50})}>{active.volume?'Mute replay':'Unmute replay at 50%'}</button>
          <ReplayLivePosition key={active.id} cursor={active.cursor_ms??0} duration={active.duration_ms??0} disabled={!!busy}
            onSeek={value=>void change('/overlay/control',{action:'seek',value})}/>
          <label>On-air replay volume<select value={active.volume??0} disabled={!!busy}
            onChange={event=>void change('/overlay/control',{action:'volume',value:Number(event.target.value)})}>
            {[0,25,50,75,100].map(level=><option key={level} value={level}>{level===0?'Muted':`${level}%`}</option>)}
          </select></label>
        </div>
      </section>}
      {data?.queue.length ? <ul className="producer-replay-list" aria-label="Queued replays">{data.queue.map(item=><li key={item.id}>
        <button type="button" className="button small" aria-pressed={item.id===selected} onClick={()=>{
          const saved=data.prepared?.[item.id];
          setSelected(item.id);setStart(String((saved?.start_ms??0)/1000));
          setEnd(String((saved?.end_ms??Math.round(Math.min(item.duration,120)*1000))/1000));
        }}>{item.name} · {Math.round(item.duration)} s</button>
        <button type="button" className="text-button" disabled={!!busy||data.active?.id===item.id||data.preparing===item.id} onClick={()=>void change('/queue/'+item.id,undefined,'DELETE')}>Remove <span className="sr-only">{item.name}</span></button>
      </li>)}</ul>:null}
      {clip&&<>
        <label>Replay layout<select value={mode} onChange={event=>setMode(event.target.value)}>
          <option value="overlay">Picture-in-picture in the current scene</option><option value="scene">Switch to a replay scene</option>
        </select></label>
        <video ref={preview} key={clip.id} className="producer-replay-preview" src={mediaUrl(clip.preview)} controls preload="metadata" aria-label="Private replay preview"/>
        {mode==='overlay'?<section className="producer-subsection" aria-label="Picture-in-picture settings">
          <h3>Choose a moment</h3>
          <div className="producer-controls">
            <label>Start (seconds)<input type="number" min="0" max={clip.duration} step="0.1" value={start} onChange={event=>setStart(event.target.value)}/></label>
            <button type="button" className="button small" onClick={()=>{if(preview.current)setStart(preview.current.currentTime.toFixed(2));}}>Use playhead as start</button>
            <label>End (seconds)<input type="number" min="0.5" max={clip.duration} step="0.1" value={end} onChange={event=>setEnd(event.target.value)}/></label>
            <button type="button" className="button small" onClick={()=>{if(preview.current)setEnd(preview.current.currentTime.toFixed(2));}}>Use playhead as end</button>
            <button type="button" className="button" disabled={!validRange||!!busy||!!data?.preparing||active?.id===clip.id}
              onClick={()=>void change('/overlay/prepare',{id:clip.id,start_ms:startMs,end_ms:endMs})}>
              {data?.preparing===clip.id?'Preparing…':'Prepare private preview'}</button>
          </div>
          {!validRange&&<p role="status">Choose at least half a second and at most two minutes within the recording.</p>}
          {selection&&matchesSelection&&data?.preparing!==clip.id&&<video className="producer-replay-preview" src={mediaUrl(selection.preview)}
            controls preload="metadata" aria-label="Prepared replay selection" ref={element=>{if(element){element.playbackRate=speed/100;element.volume=volume/100;}}}/>}
          <div className="producer-controls">
            <label>Corner<select value={position} onChange={event=>setPosition(event.target.value)}>
              <option value="bottom_right">Bottom right</option><option value="bottom_left">Bottom left</option>
              <option value="top_right">Top right</option><option value="top_left">Top left</option></select></label>
            <label>Size<select value={size} onChange={event=>setSize(Number(event.target.value))}>
              <option value="25">Small</option><option value="35">Medium</option><option value="45">Large</option></select></label>
            <label>Speed<select value={speed} onChange={event=>setSpeed(Number(event.target.value))}>
              {[50,75,100,125,150].map(rate=><option key={rate} value={rate}>{rate}%</option>)}</select></label>
            <label>Replay volume<select value={volume} onChange={event=>setVolume(Number(event.target.value))}>
              {[0,25,50,75,100].map(level=><option key={level} value={level}>{level===0?'Muted':`${level}%`}</option>)}</select></label>
            <label className="producer-checkbox"><input type="checkbox" checked={loop} onChange={event=>setLoop(event.target.checked)}/>Loop selection (up to 3 minutes)</label>
            <button type="button" className="button primary" disabled={!!busy||!!active||!data?.connected||!data.program||!!data.preparing||!matchesSelection}
              onClick={()=>void change('/overlay/take',{id:clip.id,expected_program:data?.program,start_ms:startMs,end_ms:endMs,
                position,size,speed,volume,loop})}><Play size={16}/>Take replay overlay live</button>
          </div>
        </section>:<>
        <div className="producer-controls">
          <label>Replay scene<select value={scene} onChange={event=>setScene(event.target.value)}>
            <option value="">Choose an off-air OBS scene</option>{data?.scenes.filter(name=>name!==data.program).map(name=><option value={name} key={name}>{name}</option>)}
          </select></label>
          <label className="producer-checkbox"><input type="checkbox" checked={autoReturn} onChange={event=>setAutoReturn(event.target.checked)}/>Return when the clip ends</label>
          <button type="button" className="button primary" disabled={!!busy||!!data?.active||!data?.program||!scene||scene===data.program||!data.scenes.includes(scene)}
            onClick={()=>void change('/play',{id:clip.id,scene,expected_program:data?.program,return_to_program:autoReturn})}><Play size={16}/>Take replay live</button>
        </div>
        </>}
      </>}
    </div>}
  </details>;
}
