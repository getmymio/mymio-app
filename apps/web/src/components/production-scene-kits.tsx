'use client';

import {useEffect,useState} from 'react';
import {Camera,Layers,Monitor,RectangleVertical} from 'lucide-react';
import {api,mediaUrl} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import './producer-tools.css';
import './production-scene-kits.css';

type Box=[number,number,number,number];
type KitScene={name:string;role:string;orientation:'landscape'|'portrait';width:number;height:number;
  camera_box?:Box|null;content_box?:Box|null};
type Installed={id:string;title:string;collection:string;scenes:KitScene[];pairs:{landscape:string;portrait:string}[]};
type KitOptions={connected:boolean;collection?:string;program?:string;sources:{name:string;kind:string}[];
  portraits:{id:string;name:string;width:number;height:number}[];installed:Installed[]};
type Draft={title:string;theme:'broadcast'|'interview'|'minimal';accent:string;camera:string|null;content:string|null;
  alerts:boolean;portrait_canvas:string|null};
type KitPreview={preview_id:string;collection:string;scenes:KitScene[]};

const endpoint='/api/production/scene-kits';
const header={'X-Mymio-Production-Tools':'1'};
const firstDraft:Draft={title:'My show',theme:'broadcast',accent:'#26b595',camera:null,content:null,alerts:true,portrait_canvas:null};
const errorText=(reason:unknown)=>reason instanceof Error?reason.message:'Mymio could not complete the scene kit.';

function CaptureBox({box,name,camera}:{box?:Box|null;name:string;camera?:boolean}){
  if(!box)return null;
  const [x,y,w,h]=box;
  return <span className="scene-kit-capture" style={{left:`${100*x}%`,top:`${100*y}%`,width:`${100*w}%`,height:`${100*h}%`}}>
    {camera?<Camera size={19}/>:<Monitor size={19}/>}<small>{name}</small>
  </span>;
}

export function SceneKits(){
  useProducerAnchor('scene-kits');
  const [open,setOpen]=useState(false);
  const [options,setOptions]=useState<KitOptions|null>(null);
  const [draft,setDraft]=useState<Draft>(firstDraft);
  const [review,setReview]=useState<KitPreview|null>(null);
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [orientation,setOrientation]=useState<'landscape'|'portrait'>('landscape');
  const [previewFrame,setPreviewFrame]=useState<{id:string;index:number}|null>(null);
  const [undo,setUndo]=useState<string|null>(null);

  async function load(signal?:AbortSignal){
    const result=await api<KitOptions>(endpoint,{signal:signal??AbortSignal.timeout(15000)});
    if(!Array.isArray(result?.sources))throw new Error('Restart Mymio to load Scene Kits.');
    setOptions(result);
  }
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    void load(controller.signal).catch(reason=>{if(!controller.signal.aborted)setError(errorText(reason));});
    return()=>controller.abort();
  },[open]);
  function edit<K extends keyof Draft>(key:K,value:Draft[K]){
    setDraft(previous=>({...previous,[key]:value}));setReview(null);setError('');
  }
  async function action(kind:'preview'|'stage'|'undo'|'refresh'){
    setBusy(kind);setError('');setNotice('');
    try{
      if(kind==='refresh'){
        setReview(null);
        await load();
      }else if(kind==='preview'){
        const result=await api<KitPreview>(endpoint+'/preview',{method:'POST',headers:header,
          body:JSON.stringify(draft),signal:AbortSignal.timeout(30000)});
        setReview(result);setOrientation('landscape');
      }else if(kind==='stage'&&review){
        const result=await api<Installed>(endpoint+'/stage',{method:'POST',headers:header,
          body:JSON.stringify({...draft,preview_id:review.preview_id}),signal:AbortSignal.timeout(90000)});
        setReview(null);setOptions(previous=>previous?{...previous,installed:[result,...previous.installed].slice(0,12)}:previous);
        setNotice(`${result.scenes.length} scenes are ready in ${result.collection}. Preview them in OBS before switching.`);
      }else if(kind==='undo'&&undo){
        await api(endpoint+'/'+encodeURIComponent(undo),{method:'DELETE',headers:header,signal:AbortSignal.timeout(90000)});
        setPreviewFrame(null);setUndo(null);
        setOptions(previous=>previous?{...previous,installed:previous.installed.filter(item=>item.id!==undo)}:previous);
        setNotice('The staged scene kit was removed from OBS.');
      }
    }catch(reason){setError(errorText(reason));}
    finally{setBusy('');}
  }

  return <details id="scene-kits" className="panel producer-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Layers size={17}/>OBS scene kits</summary>
    {open&&<div className="producer-tool-content">
      <p>Create coordinated scenes using the camera, game capture and alerts you already use. Stage them in your OBS collection when the previews look right.</p>
      {error&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
      {notice&&<p role="status">{notice}</p>}
      {!options?.connected&&<div className="producer-controls"><p>{options?'Connect OBS in Streamer to stage scenes.':'Checking OBS…'}</p>
        <button className="button small" disabled={!!busy} type="button" onClick={()=>void action('refresh')}>Refresh OBS sources</button></div>}
      {options?.connected&&<form onSubmit={event=>{event.preventDefault();void action('preview');}}>
        <fieldset className="producer-controls scene-kit-fields" disabled={!!busy}>
          <label>Kit name<input value={draft.title} maxLength={48} onChange={event=>edit('title',event.target.value)} required/></label>
          <label>Style<select value={draft.theme} onChange={event=>edit('theme',event.target.value as Draft['theme'])}>
            <option value="broadcast">Broadcast · gameplay and guests</option><option value="interview">Interview · talk and screen share</option>
            <option value="minimal">Minimal · gameplay and breaks</option></select></label>
          <label>Accent<input type="color" value={draft.accent} onChange={event=>edit('accent',event.target.value)}/></label>
          <label>Camera source<select value={draft.camera??''} onChange={event=>edit('camera',event.target.value||null)}>
            <option value="">Leave empty</option>{options.sources.map(source=><option key={source.name}>{source.name}</option>)}</select></label>
          <label>Game, screen or guest source<select value={draft.content??''} onChange={event=>edit('content',event.target.value||null)}>
            <option value="">Leave empty</option>{options.sources.map(source=><option key={source.name}>{source.name}</option>)}</select></label>
          {options.portraits.length>0&&<label>Portrait canvas<select value={draft.portrait_canvas??''} onChange={event=>edit('portrait_canvas',event.target.value||null)}>
            <option value="">Landscape only</option>{options.portraits.map(canvas=><option value={canvas.id} key={canvas.id}>
              {canvas.name} · {canvas.width} × {canvas.height}</option>)}</select></label>}
          <label className="producer-checkbox"><input type="checkbox" checked={draft.alerts} onChange={event=>edit('alerts',event.target.checked)}/>Include shared alert source</label>
          <button className="button" type="submit" disabled={!draft.title.trim()}>{busy==='preview'?'Preparing preview…':'Preview scene kit'}</button>
          <button className="text-button" type="button" onClick={()=>void action('refresh')}>Refresh OBS sources</button>
        </fieldset>
      </form>}
      {review&&<section className="producer-subsection" aria-label="Scene kit preview">
        <div className="producer-controls"><h3>Preview in {review.collection}</h3>
          {review.scenes.some(scene=>scene.orientation==='portrait')&&<div className="producer-controls" role="group" aria-label="Preview orientation">
            <button className="button small" type="button" aria-pressed={orientation==='landscape'} onClick={()=>setOrientation('landscape')}><Monitor size={15}/>Landscape</button>
            <button className="button small" type="button" aria-pressed={orientation==='portrait'} onClick={()=>setOrientation('portrait')}><RectangleVertical size={15}/>Portrait</button>
          </div>}
        </div>
        <div className="scene-kit-grid">
          {review.scenes.filter(scene=>scene.orientation===orientation).map(scene=>{
            const query=new URLSearchParams({theme:draft.theme,role:scene.role,accent:draft.accent,title:draft.title.trim()});
            return <figure key={scene.name}><div className="scene-kit-frame" style={{aspectRatio:`${scene.width}/${scene.height}`}}>
              <iframe title={scene.name} src={mediaUrl(endpoint+'/art?'+query)} sandbox="" tabIndex={-1}/>
              <CaptureBox box={scene.content_box} name={draft.content??''}/><CaptureBox box={scene.camera_box} name={draft.camera??''} camera/>
            </div><figcaption>{scene.name}</figcaption></figure>;
          })}
        </div>
        <button type="button" className="button primary" disabled={!!busy} onClick={()=>void action('stage')}>
          {busy==='stage'?'Staging in OBS…':`Stage ${review.scenes.length} scenes in OBS`}</button>
      </section>}
      {options?.installed.length?<section className="producer-subsection" aria-label="Staged scene kits">
        <h3>Staged kits</h3>
        {options.installed.map(kit=><details className="scene-kit-history" key={kit.id}>
          <summary>{kit.title} · {kit.scenes.length} scenes</summary>
          <p>{kit.collection}{kit.pairs.length?` · ${kit.pairs.length} paired portrait scenes`:''}</p>
          <div className="producer-controls">
            <label>OBS snapshot<select value={previewFrame?.id===kit.id?String(previewFrame.index):''} onChange={event=>setPreviewFrame(event.target.value?{id:kit.id,index:Number(event.target.value)}:null)}>
              <option value="">Choose a staged scene</option>{kit.scenes.map((scene,index)=><option key={scene.name} value={index}>{scene.name}</option>)}</select></label>
            <button className="text-button" type="button" disabled={!!busy} onClick={()=>setUndo(kit.id)}>Undo this kit</button>
          </div>
          {previewFrame?.id===kit.id&&<img className="scene-kit-snapshot" alt={kit.scenes[previewFrame.index]?.name+' · OBS snapshot'}
            src={mediaUrl(endpoint+'/frame/'+kit.id+'/'+previewFrame.index)} onError={()=>{setPreviewFrame(null);setError('OBS could not show this scene snapshot. Open it in OBS preview instead.');}}/>}
          {undo===kit.id&&<div className="producer-controls" role="group" aria-label="Confirm kit removal">
            <p>Remove the staged scenes from OBS? Leave the kit in place if you want to keep using it.</p>
            <button className="button" type="button" disabled={!!busy} onClick={()=>setUndo(null)}>Keep scenes</button>
            <button className="button" type="button" disabled={!!busy} onClick={()=>void action('undo')}>{busy==='undo'?'Removing…':'Remove staged scenes'}</button>
          </div>}
        </details>)}
      </section>:null}
    </div>}
  </details>;
}
