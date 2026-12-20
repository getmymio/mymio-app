'use client';

import {useEffect,useState} from 'react';
import {ArrowLeftRight,Star} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import './producer-tools.css';

type Draft={name:string|null;duration_ms:number|null};
type Snapshot=Draft&{connected:boolean;collection:string;program:string;preview:string|null;scene:string;scenes:string[];
  transitions:{name:string;fixed:boolean}[];default_name:string|null;revision:string;off_air:boolean;
  editable:boolean;studio_mode:boolean;message:string|null};
type Favorite=Draft&{id:string};

const endpoint='/api/production/transitions';
const headers={'X-Mymio-Production-Tools':'1'};
const keyFor=(collection:string)=>`mymio.transition-favorites.${collection}`;

function savedFavorites(collection:string):Favorite[]{
  try{
    const value:unknown=JSON.parse(localStorage.getItem(keyFor(collection))??'[]');
    return Array.isArray(value)?value.filter(row=>typeof row?.id==='string'&&typeof row?.name==='string'&&
      (row.duration_ms===null||typeof row.duration_ms==='number')).slice(0,12):[];
  }catch{return [];}
}

export function ProductionTransitions({online=true}:{online?:boolean}={}){
  useProducerAnchor('production-transitions');
  const [open,setOpen]=useState(false),[data,setData]=useState<Snapshot|null>(null),[busy,setBusy]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[favorites,setFavorites]=useState<Favorite[]>([]);
  const [draft,setDraft]=useState<Draft>({name:null,duration_ms:null});
  const [review,setReview]=useState(false);

  function accept(next:Snapshot){
    setData(next);
    if(next.connected){setDraft({name:next.name,duration_ms:next.duration_ms});setFavorites(savedFavorites(next.collection));}
  }

  useEffect(()=>{
    if(!open||!online)return;
    const controller=new AbortController();
    void streamControlApi<Snapshot>(endpoint,{signal:controller.signal}).then(accept).catch(reason=>{
      if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:'Could not check OBS transitions.');
    });
    return()=>controller.abort();
  },[open,online]);

  async function run(scene?:string,mode:'read'|'save'|'preview'='read'){
    setBusy(true);setError('');setNotice('');setReview(false);
    try{
      const path=mode==='preview'?'/preview':mode==='read'&&scene?`?scene=${encodeURIComponent(scene)}`:'';
      const value=await streamControlApi<Snapshot>(endpoint+path,mode==='read'?{}:{
        method:mode==='save'?'PUT':'POST',headers,body:JSON.stringify({scene:data?.scene,revision:data?.revision,
          ...(mode==='save'?draft:{})}),
      });
      if(mode==='preview')setData(value);else accept(value);
      if(mode==='save')setNotice(draft.name?`Saved ${draft.name} for ${value.scene}.`:`${value.scene} now uses the OBS default.`);
      if(mode==='preview')setNotice(`${value.scene} is in OBS Preview.`);
    }catch(reason){setError(reason instanceof Error?reason.message:'OBS could not complete the transition change.');}
    finally{setBusy(false);}
  }

  async function take(){
    if(!data||!review)return;
    setBusy(true);setError('');setNotice('');setReview(false);
    try{
      const value=await streamControlApi<{snapshot:Snapshot;message:string|null}>(endpoint+'/take',{method:'POST',headers,
        body:JSON.stringify({scene:data.scene,revision:data.revision,program:data.program,confirmed:true,...draft})});
      setData(value.snapshot);setNotice(value.message??`OBS accepted the transition from ${data.program} to ${data.scene}.`);
    }catch(reason){setError(reason instanceof Error?reason.message:'Check OBS Program before trying the take again.');}
    finally{setBusy(false);}
  }

  function toggleFavorite(){
    if(!data||!draft.name)return;
    const id=JSON.stringify([draft.name,draft.duration_ms]);
    const matching=favorites.some(row=>row.id===id);
    const next=matching?favorites.filter(row=>row.id!==id):[{...draft,id},...favorites].slice(0,12);
    try{localStorage.setItem(keyFor(data.collection),JSON.stringify(next));setFavorites(next);}
    catch{setError('Favorite transitions could not be saved in this browser.');}
  }

  const selected=data?.connected?data:null;
  const choice=selected?.transitions.find(row=>row.name===draft.name);
  const favorite=favorites.some(row=>row.id===JSON.stringify([draft.name,draft.duration_ms]));
  const changed=!!selected&&(draft.name!==selected.name||draft.duration_ms!==selected.duration_ms);
  return <details className="producer-tool panel" id="production-transitions" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><ArrowLeftRight size={17}/>Scene transitions</summary>
    {open&&<div className="producer-tool-content">
      {error&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
      {notice&&<p role="status">{notice}</p>}
      {!selected&&<p role="status">{data?.message??(online?'Checking OBS transitions…':'Open Mymio to connect OBS.')}</p>}
      {selected&&<><div className="producer-controls"><label>Scene switching in<select value={selected.scene} disabled={busy}
        onChange={event=>void run(event.target.value)}>{selected.scenes.map(scene=><option key={scene}>{scene}</option>)}</select></label>
        <span>OBS default {selected.default_name||'unavailable'}</span></div>
        {selected.message&&<p role="status">{selected.message}</p>}
        {selected.editable&&<form className="producer-tool-content" onSubmit={event=>{event.preventDefault();void run(selected.scene,'save');}}>
          <div className="producer-controls"><label>Transition<select value={draft.name??''} onChange={event=>{
            setReview(false);setDraft({name:event.target.value||null,duration_ms:null});}}>
            <option value="">Use OBS default</option>{selected.transitions.map(row=><option key={row.name}>{row.name}</option>)}
          </select></label>
          {choice&&!choice.fixed&&<label>Duration (ms)<input type="number" min={50} max={20000} step={1} placeholder="300"
            value={draft.duration_ms??''} onChange={event=>{setReview(false);setDraft({...draft,duration_ms:event.target.value===''?null:event.target.valueAsNumber});}}/></label>}
          {choice&&<button type="button" className="button small" aria-pressed={favorite} onClick={toggleFavorite}><Star size={14}/>{favorite?'Remove favorite':'Favorite transition'}</button>}</div>
          {favorites.some(row=>selected.transitions.some(transition=>transition.name===row.name))&&<div className="producer-controls" role="group" aria-label="Favorite transitions">
            {favorites.filter(row=>selected.transitions.some(transition=>transition.name===row.name)).map(row=><button type="button" className="button small" key={row.id}
              onClick={()=>{setReview(false);setDraft({name:row.name,duration_ms:row.duration_ms});}}>{row.name}{row.duration_ms?` · ${row.duration_ms} ms`:''}</button>)}</div>}
          <div className="producer-controls"><button className="button primary" disabled={!online||busy||!selected.off_air||!changed||!!draft.name&&!choice}>Save scene transition</button>
            <button type="button" className="button small" disabled={!online||busy||!selected.studio_mode||selected.preview===selected.scene||selected.program===selected.scene}
              onClick={()=>void run(selected.scene,'preview')}>Send scene to OBS Preview</button>
            {selected.studio_mode&&selected.preview===selected.scene&&selected.program!==selected.scene&&choice&&<button type="button" className="button small"
              disabled={!online||busy||draft.duration_ms!==null&&(!Number.isInteger(draft.duration_ms)||draft.duration_ms<50||draft.duration_ms>20000)}
              onClick={()=>setReview(true)}>Use transition once</button>}</div>
          {review&&<div className="producer-controls">
            <span>Take {selected.scene} live from {selected.program} with {draft.name} once?</span>
            <button type="button" className="button small" onClick={()=>setReview(false)}>Cancel</button>
            <button type="button" className="button small primary" disabled={busy} onClick={()=>void take()}>Take live</button>
          </div>}
          {!selected.off_air&&<small>Stop active OBS outputs to save a transition.</small>}
          {!selected.studio_mode&&<small>Enable Studio Mode in OBS to send scenes to Preview.</small>}
        </form>}
        <details><summary>Animate individual sources</summary><p>In OBS, right-click a source within its scene. Choose Show Transition or Hide Transition. Test it with the visibility button in <a href="#production-sources">OBS source tools</a>.</p></details>
      </>}
      <div className="producer-controls"><button type="button" className="button small" disabled={busy||!online}
        onClick={()=>void run(selected?.scene)}>Refresh OBS transitions</button></div>
    </div>}
  </details>;
}
