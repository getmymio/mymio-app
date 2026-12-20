'use client';

import {useEffect,useState} from 'react';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {Monitor,RectangleVertical} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {streamControlApi} from '@/lib/stream-control-api';
import './producer-tools.css';

type Pair={landscape:string;portrait:string};
type Layouts={width:number;height:number;pairs:Pair[]};
type Snapshot={status:'disconnected'|'unavailable'|'ready';message:string|null;settings:Layouts;
  landscape:string|null;portrait:string|null;landscape_scenes:string[];portrait_scenes:string[];
  streaming:boolean|null;recording:boolean|null};
type LayerList={revision:string;layers:{id:number;name:string;enabled:boolean;locked:boolean}[]};
type Placement={x:number;y:number;width:number;height:number};
type SharedSource={id:number;source:string;portrait_id:number|null;ambiguous:boolean;landscape:Placement;portrait:Placement|null;
  copy_available:boolean;link_available:boolean};
type SceneMatch={landscape_revision:string;portrait_revision:string;rows:SharedSource[]};
type Mix={collection:string;tracks:number[];inputs:{name:string;enabled:number[]}[];message:string|null};
const endpoint='/api/production/portrait';
const headers={'X-Mymio-Production-Tools':'1'};

export function PortraitProduction(){
  useProducerAnchor('portrait-production');
  const [open,setOpen]=useState(false);
  const [data,setData]=useState<Snapshot|null>(null);
  const [draft,setDraft]=useState<Layouts|null>(null);
  const [selection,setSelection]=useState('');
  const [portraitOnly,setPortraitOnly]=useState(false);
  const [portraitScene,setPortraitScene]=useState('');
  const [frames,setFrames]=useState(0);
  const [safe,setSafe]=useState(true);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [confirmation,setConfirmation]=useState<'recording'|'streaming'|'portrait'|null>(null);
  useEffect(()=>{
    if(!open)return;
    const ctl=new AbortController();
    void streamControlApi<Snapshot>(endpoint,{signal:ctl.signal}).then(value=>{
      if(!ctl.signal.aborted&&value?.settings){setData(value);setDraft(value.settings);}
    }).catch(reason=>{if(!ctl.signal.aborted)setError(reason.message);});
    return()=>ctl.abort();
  },[open]);
  async function change(path='',method='GET',body?:object){
    setBusy(true);setError('');
    try{
      const value=await streamControlApi<Snapshot>(endpoint+path,{method,headers,body:body?JSON.stringify(body):undefined});
      setData(value);
      if(method==='PUT'||!draft)setDraft(value.settings);
      setFrames(current=>current+1);
    }catch(reason){setError(reason instanceof Error?reason.message:'Could not read the portrait output.');}
    finally{setBusy(false);}
  }
  const pair=data?.settings.pairs.find(row=>row.landscape===selection);
  const landscape=pair?.landscape??data?.landscape;
  const portrait=portraitOnly?(portraitScene||data?.portrait):(pair?.portrait??data?.portrait);
  return <details className="producer-tool panel" id="portrait-production" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><RectangleVertical size={17}/>Portrait production</summary>
    {open&&<div className="producer-tool-content">
      <p>Pair landscape scenes with scenes on an Aitum Vertical canvas. Set the portrait destination in Aitum before starting its output.</p>
      {data?.message&&<p role="status">{data.message} <a href="https://github.com/Aitum/obs-vertical-canvas/releases" target="_blank" rel="noreferrer">Aitum Vertical</a></p>}
      {error&&<p role="alert" className="workspace-feedback is-error">{error}</p>}
      <div className="producer-controls">
        <button className="button small" type="button" disabled={busy} onClick={()=>void change()}>Refresh canvas and previews</button>
        {data?.status==='ready'&&<span role="status">Portrait · {data.streaming?'Sending':'Off air'} · {data.recording?'Recording':'Recorder idle'}</span>}
      </div>
      {data?.status==='ready'&&<>
        <div className="producer-controls"><label className="producer-checkbox"><input type="checkbox" checked={portraitOnly} onChange={event=>{setPortraitOnly(event.target.checked);setConfirmation(null);}}/>Rehearse portrait only</label></div>
        {portraitOnly?<label>Portrait scene<select value={portraitScene} onChange={event=>{setPortraitScene(event.target.value);setConfirmation(null);}}>
          <option value="">Current portrait scene</option>{data.portrait_scenes.map(scene=><option key={scene}>{scene}</option>)}
        </select></label>:<label>Preview a saved pair<select value={selection} onChange={event=>{setSelection(event.target.value);setFrames(frames+1);}}>
          <option value="">Current program scenes</option>{data.settings.pairs.map(row=><option value={row.landscape} key={row.landscape}>{row.landscape} → {row.portrait}</option>)}
        </select></label>}
        <div className="producer-portrait-frames">
          {!portraitOnly&&<SceneStill key={'landscape'+landscape+frames} orientation="landscape" scene={landscape} stamp={frames}/>}
          <SceneStill key={'portrait'+portrait+frames} orientation="portrait" scene={portrait} stamp={frames} safe={safe}/>
        </div>
        <div className="producer-controls">
          <label className="producer-checkbox"><input type="checkbox" checked={safe} onChange={event=>setSafe(event.target.checked)}/>Portrait safe area</label>
          {!portraitOnly&&pair&&<button type="button" className="button primary" disabled={busy||!data.landscape||!data.portrait}
            onClick={()=>void change('/take','POST',{landscape:pair.landscape,expected_portrait:pair.portrait,
              current_landscape:data.landscape,current_portrait:data.portrait})}><Monitor size={16}/>Take scene pair live</button>}
          {portraitOnly&&portrait&&portrait!==data.portrait&&<button type="button" className="button" disabled={busy||!data.portrait} onClick={()=>setConfirmation('portrait')}>Switch portrait scene only</button>}
        </div>
        <div className="producer-controls">
          {(['streaming','recording'] as const).map(kind=><button type="button" className="button" key={kind}
            disabled={busy||!data.portrait||data[kind]===null} onClick={()=>setConfirmation(kind)}>
            {data[kind]?'Stop ':'Start '}portrait {kind==='streaming'?'stream':'recording'}</button>)}
        </div>
        {confirmation&&<div className="producer-controls">
          <span>{confirmation==='portrait'?`Switch portrait output to “${portrait}”?`:
            `${data[confirmation]?'Stop':'Start'} the portrait ${confirmation==='streaming'?'stream':'recording'} on “${data.portrait}”?`}</span>
          <button type="button" className="button" onClick={()=>setConfirmation(null)}>Cancel</button>
          <button type="button" className="button primary" disabled={busy} onClick={()=>{
            const kind=confirmation;setConfirmation(null);
            if(kind==='portrait')void change('/take/portrait-only','POST',{scene:portrait,expected_current:data.portrait});
            else void change('/'+kind+'/output','POST',{active:!data[kind],scene:data.portrait});
          }}>Confirm</button>
        </div>}
        {!portraitOnly&&pair&&<PortraitSourceMatch key={`${pair.landscape}→${pair.portrait}`} pair={pair}
          offAir={data.streaming===false&&data.recording===false} onChange={()=>setFrames(value=>value+1)}/>}
        {portrait&&<PortraitLayers key={portrait} scene={portrait} offAir={data.streaming===false&&data.recording===false} onChange={()=>setFrames(value=>value+1)}/>}
        <PortraitAudio offAir={data.streaming===false&&data.recording===false}/>
      </>}
      {draft&&<details><summary>Canvas size and scene pairs</summary>
        <form className="producer-tool-content" onSubmit={event=>{event.preventDefault();void change('','PUT',draft);}}>
          <div className="producer-controls">
            <label>Portrait width<input type="number" min={360} max={2160} required value={draft.width||''} onChange={event=>setDraft({...draft,width:Number(event.target.value)})}/></label>
            <label>Portrait height<input type="number" min={640} max={3840} required value={draft.height||''} onChange={event=>setDraft({...draft,height:Number(event.target.value)})}/></label>
          </div>
          {draft.pairs.map((item,index)=><div className="producer-controls" key={index}>
            <label>Landscape scene<select required value={item.landscape} onChange={event=>setDraft({...draft,pairs:draft.pairs.map((row,i)=>i===index?{...row,landscape:event.target.value}:row)})}>
              <option value="">Choose a scene</option>{Array.from(new Set([...(data?.landscape_scenes??[]),item.landscape])).filter(Boolean).map(name=><option key={name}>{name}</option>)}
            </select></label>
            <label>Portrait scene<select required value={item.portrait} onChange={event=>setDraft({...draft,pairs:draft.pairs.map((row,i)=>i===index?{...row,portrait:event.target.value}:row)})}>
              <option value="">Choose a scene</option>{Array.from(new Set([...(data?.portrait_scenes??[]),item.portrait])).filter(Boolean).map(name=><option key={name}>{name}</option>)}
            </select></label>
            <button type="button" className="text-button" onClick={()=>setDraft({...draft,pairs:draft.pairs.filter((_,i)=>i!==index)})}>Remove pair</button>
          </div>)}
          <div className="producer-controls">
            <button type="button" className="button small" disabled={data?.status!=='ready'||draft.pairs.length>=40} onClick={()=>setDraft({...draft,pairs:[...draft.pairs,{landscape:'',portrait:''}]})}>Add scene pair</button>
            <button className="button primary" disabled={busy}>Save canvas setup</button>
          </div>
        </form>
      </details>}
    </div>}
  </details>;
}

function PortraitSourceMatch({pair,offAir,onChange}:{pair:Pair;offAir:boolean;onChange:()=>void}){
  const [data,setData]=useState<SceneMatch|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [review,setReview]=useState<SharedSource|null>(null);
  const dimensions=(placement:Placement)=>`${Math.round(placement.width)} × ${Math.round(placement.height)}`;
  async function refresh(){
    setBusy(true);setError('');setNotice('');setReview(null);
    try{setData(await streamControlApi<SceneMatch>(endpoint+'/match?'+new URLSearchParams(pair)));}
    catch(reason){setError(reason instanceof Error?reason.message:'Could not compare the two OBS scenes.');}
    finally{setBusy(false);}
  }
  async function update(row:SharedSource,action:'link'|'copy_placement'){
    if(!data)return;
    setBusy(true);setError('');setNotice('');
    try{
      setData(await streamControlApi<SceneMatch>(endpoint+'/match',{method:'PATCH',headers,body:JSON.stringify({...pair,item:row.id,
        landscape_revision:data.landscape_revision,portrait_revision:data.portrait_revision,action})}));
      setReview(null);onChange();setNotice(action==='link'?`Added ${row.source} as a hidden portrait layer. Show it under Portrait layers when ready.`:
        `Copied ${row.source} placement to portrait. You can refine it under Portrait layers.`);
    }catch(reason){setError(reason instanceof Error?reason.message:'Could not update the portrait layout.');}
    finally{setBusy(false);}
  }
  return <details onToggle={event=>{if(event.currentTarget.open&&!data&&!busy)void refresh();}}>
    <summary>Match sources across layouts</summary>
    <div className="producer-tool-content">
      <p>Share one OBS input and place it independently in landscape and portrait.</p>
      {error&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
      {notice&&<p role="status">{notice}</p>}
      {!offAir&&<p role="status">Stop both streams and recordings to edit shared placements.</p>}
      <div className="producer-controls"><button type="button" className="button small" disabled={busy} onClick={()=>void refresh()}>Refresh source matches</button></div>
      {data?.rows.length===0&&<p>There are no individual video inputs in {pair.landscape} to share.</p>}
      {!!data?.rows.length&&<ul className="source-tool-filter-list">{data.rows.map(row=><li key={row.id}>
        <div><strong>{row.source}</strong><br/><small>Landscape {dimensions(row.landscape)} · {row.ambiguous?'Multiple placements found':row.portrait?
          `Portrait ${dimensions(row.portrait)}`:row.portrait_id!==null?'On both canvases':'Landscape only'}</small></div>
        {row.link_available&&<button type="button" className="button small" disabled={busy||!offAir} onClick={()=>void update(row,'link')}>Add to portrait</button>}
        {row.copy_available&&review?.id!==row.id&&<button type="button" className="button small" disabled={busy||!offAir}
          onClick={()=>setReview(row)}>Copy placement to portrait</button>}
        {review?.id===row.id&&<div className="producer-controls"><small>Update the portrait position and size for {row.source}?</small>
          <button type="button" className="button small" disabled={busy} onClick={()=>setReview(null)}>Cancel</button>
          <button type="button" className="button small primary" disabled={busy||!offAir} onClick={()=>void update(row,'copy_placement')}>Apply placement</button></div>}
      </li>)}</ul>}
    </div>
  </details>;
}

function PortraitLayers({scene,offAir,onChange}:{scene:string;offAir:boolean;onChange:()=>void}){
  const [open,setOpen]=useState(false),[data,setData]=useState<LayerList|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [item,setItem]=useState<number|null>(null);
  const selected=data?.layers.find(row=>row.id===item);
  async function request(action?:string){
    setBusy(true);setError('');
    try{
      const value=await streamControlApi<LayerList>(endpoint+'/layers'+(action?'':'?scene='+encodeURIComponent(scene)),action&&selected&&data?
        {method:'PATCH',headers,body:JSON.stringify({scene,item:selected.id,source:selected.name,revision:data.revision,action})}:{});
      setData(value);
      if(action)onChange();
    }catch(reason){setError(reason instanceof Error?reason.message:'The portrait layout could not be read.');}
    finally{setBusy(false);}
  }
  return <details onToggle={event=>{setOpen(event.currentTarget.open);if(event.currentTarget.open&&!data&&!busy)void request();}}>
    <summary>Portrait scene layers</summary>
    {open&&<div className="producer-tool-content">
      <p>Adjust individual layers in “{scene}” before starting your stream or recording.</p>
      {error&&<p role="alert" className="workspace-feedback is-error">{error}</p>}
      <div className="producer-controls">
        {data&&<label>Layer<select value={item??''} onChange={event=>setItem(event.target.value?Number(event.target.value):null)}>
          <option value="">Choose a layer</option>{data.layers.map(layer=><option key={layer.id} value={layer.id}>{layer.name}{layer.locked?' · Locked':''}{layer.enabled?'':' · Hidden'}</option>)}
        </select></label>}
        <button className="button small" type="button" disabled={busy} onClick={()=>void request()}>Refresh layers</button>
      </div>
      {selected&&<div className="producer-controls" role="group" aria-label="Portrait layer placement">
        <button className="button small" type="button" disabled={busy||!offAir||selected.locked} onClick={()=>void request(selected.enabled?'hide':'show')}>{selected.enabled?'Hide layer':'Show layer'}</button>
        {Object.entries({center:'Center',top_left:'Top left',bottom_right:'Bottom right'}).map(([action,label])=><button key={action} className="button small" type="button" disabled={busy||!offAir||selected.locked} onClick={()=>void request(action)}>{label}</button>)}
      </div>}
    </div>}
  </details>;
}

function PortraitAudio({offAir}:{offAir:boolean}){
  const [open,setOpen]=useState(false),[mix,setMix]=useState<Mix|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [track,setTrack]=useState<number|null>(null),[confirmed,setConfirmed]=useState(false);
  async function refresh(){
    setBusy(true);setError('');setConfirmed(false);
    try{const value=await streamControlApi<Mix>(endpoint+'/audio');setMix(value);setTrack(current=>current&&value.tracks.includes(current)?current:null);}
    catch(reason){setError(reason instanceof Error?reason.message:'The portrait audio track is unavailable.');}
    finally{setBusy(false);}
  }
  async function route(name:string,enabled:boolean){
    if(!mix||!track||!confirmed)return;
    setBusy(true);setError('');
    try{
      await streamControlApi(endpoint+'/audio',{method:'PATCH',headers,body:JSON.stringify({track,name,expected:!enabled,enabled,
        collection:mix.collection,confirmed_in_aitum:true})});
      setMix({...mix,inputs:mix.inputs.map(input=>input.name===name?{...input,enabled:enabled?[...input.enabled,track]:input.enabled.filter(value=>value!==track)}:input)});
    }catch(reason){setConfirmed(false);setError(reason instanceof Error?reason.message:'OBS could not update the portrait audio mix.');}
    finally{setBusy(false);}
  }
  return <details onToggle={event=>{setOpen(event.currentTarget.open);if(event.currentTarget.open&&!mix&&!busy)void refresh();}}>
    <summary>Separate portrait audio</summary>
    {open&&<div className="producer-tool-content">
      <p>Choose an unused audio track in Aitum’s portrait output settings, then choose the same track here. Include the inputs you want on portrait.</p>
      {mix?.message&&<p role="status">{mix.message}</p>}
      {!offAir&&<p role="status">Stop the portrait output to update its audio routing.</p>}
      {error&&<p role="alert" className="workspace-feedback is-error">{error}</p>}
      <div className="producer-controls">
        {!!mix?.tracks.length&&<label>Audio track in Aitum<select value={track??''} onChange={event=>{setTrack(Number(event.target.value)||null);setConfirmed(false);}}>
          <option value="">Choose a track</option>{mix.tracks.map(value=><option value={value} key={value}>Track {value}</option>)}
        </select></label>}
        <button type="button" className="button small" disabled={busy} onClick={()=>void refresh()}>Refresh audio tracks</button>
      </div>
      {track&&<><label className="producer-checkbox"><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>I selected track {track} for portrait in Aitum</label>
        <div className="producer-controls" role="group" aria-label="Audio inputs on portrait">{mix?.inputs.map(input=><label className="producer-checkbox" key={input.name}>
          <input type="checkbox" disabled={busy||!offAir||!confirmed} checked={input.enabled.includes(track)} onChange={event=>void route(input.name,event.target.checked)}/>{input.name}</label>)}
        </div></>}
    </div>}
  </details>;
}

function SceneStill({orientation,scene,stamp,safe}:{orientation:'landscape'|'portrait';scene?:string|null;stamp:number;safe?:boolean}){
  const [error,setError]=useState(false);
  return <figure><figcaption>{orientation==='portrait'?'Portrait':'Landscape'}{scene?' · '+scene:''}</figcaption>
    <div className={'producer-portrait-frame'+(orientation==='portrait'?' is-portrait':'')}>
      {scene&&!error?/* A private local OBS snapshot. */ <img alt={scene+' preview'} src={mediaUrl(endpoint+'/preview/'+orientation+'?scene='+encodeURIComponent(scene)+'&refresh='+stamp)} onError={()=>setError(true)}/>:<small>Preview unavailable</small>}
      {safe&&<span className="producer-safe-zone" aria-label="Portrait safe area"/>}
    </div>
  </figure>;
}
