'use client';

import {useCallback,useEffect,useRef,useState,type PointerEvent} from 'react';
import {Box,Camera,Diamond,Focus,Gauge,Image,Medal,Monitor,Play,Plus,RectangleVertical,Square,Timer,Trash2,Type,UserRound} from 'lucide-react';
import {api,mediaUrl} from '@/lib/api';
import {interactionHeaders,interactionPath,layerNames,type Bounds,type Keyframe,type Layer,type LayerKind,type Recipe,type Step} from './live-interactions-types';

export type Motion={recipeId:string;index:number};
type Animate=Extract<Step,{type:'animate'}>;
const layerIcons={text:Type,image:Image,card:UserRound,counter:Gauge,timer:Timer,zone:Focus,shape:Square,model:Box,camera:Camera,leaderboard:Medal};
const clamp=(value:number,min:number,max:number)=>Math.max(min,Math.min(max,value));
const percent=(value:number)=>Math.round(value*100);
const seconds=(value:number)=>value.toFixed(1)+' s';

export function InteractionScene({layers,sceneChoices,previewUrl,focused,select,add,remove,change,recipes,motion,
  selectMotion,changeMotion,addMotion}:{
  layers:Layer[];sceneChoices:string[];previewUrl:string;focused:string|null;select:(id:string)=>void;add:(kind:LayerKind)=>void;
  remove:(id:string)=>void;change:(layer:Layer)=>void;recipes:Recipe[];motion:Motion|null;selectMotion:(motion:Motion|null)=>void;
  changeMotion:(motion:Motion,animate:Animate)=>void;addMotion:(layer:string)=>void;
}){
  const [portrait,setPortrait]=useState(false);
  const [at,setAt]=useState(0);
  const [previewMotion,setPreviewMotion]=useState(false);
  const [addOpen,setAddOpen]=useState(false);
  const [confirm,setConfirm]=useState('');
  const [uploadIssue,setUploadIssue]=useState('');
  const [uploading,setUploading]=useState(false);
  const frame=useRef<HTMLIFrameElement>(null);
  const plane=useRef<HTMLDivElement>(null);
  const current=layers.find(item=>item.id===focused);
  const choices=recipes.flatMap(recipe=>recipe.steps.flatMap((step,index)=>step.type==='animate'?
    [{recipeId:recipe.id,index,step,name:`${recipe.name} · ${layers.find(item=>item.id===step.target)?.label??'Animation'}`}]:[]));
  const selectedMotion=motion&&choices.find(row=>row.recipeId===motion.recipeId&&row.index===motion.index);
  const previewReady=Boolean(previewUrl);
  const src=previewReady?mediaUrl(previewUrl):'';
  const send=useCallback(()=>{
    if(!src||!frame.current?.contentWindow)return;
    try{
      frame.current.contentWindow.postMessage({type:'mymio-interaction-preview',layers,portrait,at_ms:at*1000,
        animation:selectedMotion?.step},new URL(src,window.location.href).origin);
    }catch{}
  },[src,layers,portrait,at,selectedMotion?.step]);
  useEffect(()=>{send();},[send]);
  const duration=Math.max(2,...(selectedMotion?.step.keyframes.map(item=>item.at)??[]));

  useEffect(()=>{
    if(!previewMotion)return;
    const start=performance.now()-at*1000;
    let animationId=0;
    function play(now:number){
      const next=(now-start)/1000;
      if(next>=duration){setAt(duration);setPreviewMotion(false);return;}
      setAt(next);animationId=requestAnimationFrame(play);
    }
    animationId=requestAnimationFrame(play);
    return()=>cancelAnimationFrame(animationId);
    // Use the scrub position only when playback starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[previewMotion,duration]);

  const bounds=(layer:Layer)=>portrait?(layer.portrait??layer):layer;
  function move(layer:Layer,patch:Partial<Bounds>){
    if(portrait){
      const {x,y,width,height}=bounds(layer);
      change({...layer,portrait:{x,y,width,height,...patch}});
    }else change({...layer,...patch});
  }
  const gesture=useRef<{id:string;startX:number;startY:number;x:number;y:number;width:number;height:number}|null>(null);
  function begin(event:PointerEvent<HTMLButtonElement>,layer:Layer){
    if(event.button!==0||!plane.current)return;
    select(layer.id);
    const rect=plane.current.getBoundingClientRect(),{x,y}=bounds(layer);
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current={id:layer.id,startX:event.clientX,startY:event.clientY,x,y,width:rect.width,height:rect.height};
  }
  function drag(event:PointerEvent<HTMLButtonElement>,layer:Layer){
    const g=gesture.current;
    if(!g||g.id!==layer.id||!g.width||!g.height)return;
    const x=clamp(g.x+(event.clientX-g.startX)/g.width,.02,.98),y=clamp(g.y+(event.clientY-g.startY)/g.height,.02,.98);
    move(layer,{x:Math.round(x*1000)/1000,y:Math.round(y*1000)/1000});
  }
  async function upload(file:File,layer:Layer){
    setUploadIssue('');setUploading(true);
    try{
      const data=new FormData();data.append('file',file);
      const result=await api<{src:string;name:string}>(interactionPath+'/media',{method:'POST',headers:interactionHeaders,body:data});
      change({...layer,src:result.src});
    }catch(error){setUploadIssue(error instanceof Error?error.message:'The artwork was not added.');}
    finally{setUploading(false);}
  }

  return <div className="li-scene">
    <div className="li-scene-top">
      <div className="li-scenes-layout">
        <div className="li-list-heading"><h3>Layer preview</h3>
          <div className="li-segment" aria-label="Output orientation">
            <button type="button" className="button small" aria-pressed={!portrait} onClick={()=>setPortrait(false)}><Monitor size={14}/>Landscape</button>
            <button type="button" className="button small" aria-pressed={portrait} onClick={()=>setPortrait(true)}><RectangleVertical size={14}/>Portrait</button>
          </div>
        </div>
        <div className="li-stage-bay">
          <div className="li-stage" data-portrait={portrait} ref={plane}>
            {src&&<iframe title="Private interaction layer preview" src={src} ref={frame} onLoad={send} tabIndex={-1}/>}
            {layers.map(layer=>{
              const rect=bounds(layer),Icon=layerIcons[layer.kind];
              return <button type="button" key={layer.id} className="li-canvas-layer" data-selected={layer.id===focused}
                style={{left:`${rect.x*100}%`,top:`${rect.y*100}%`,width:`${rect.width*100}%`,height:`${rect.height*100}%`}}
                aria-label={`Move ${layer.label}`} onClick={()=>select(layer.id)} onFocus={()=>select(layer.id)}
                onPointerDown={event=>begin(event,layer)} onPointerMove={event=>drag(event,layer)}
                onPointerUp={()=>{gesture.current=null;}} onPointerCancel={()=>{gesture.current=null;}}
                onKeyDown={event=>{
                  const direction={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
                  if(!direction)return;
                  event.preventDefault();const amount=event.shiftKey ? .05 : .01;
                  move(layer,{x:clamp(rect.x+direction[0]*amount,.02,.98),y:clamp(rect.y+direction[1]*amount,.02,.98)});
                }}><span><Icon size={13}/>{layer.label}</span></button>;
            })}
            {!layers.length&&<div className="li-stage-empty">Add a layer to start arranging your overlay.</div>}
          </div>
        </div>
      </div>
      <div className="li-layer-pane">
        <div className="li-list-heading"><h3>Layers</h3><button className="button small" type="button" aria-expanded={addOpen} onClick={()=>setAddOpen(!addOpen)}><Plus size={15}/>Add layer</button></div>
        {addOpen&&<div className="li-layer-picker">{(Object.keys(layerNames) as LayerKind[]).map(kind=>{
          const Icon=layerIcons[kind];
          return <button key={kind} type="button" className="button small" onClick={()=>{add(kind);setAddOpen(false);}}><Icon size={15}/>{layerNames[kind]}</button>;
        })}</div>}
        {!!layers.length&&<div className="li-layer-list" aria-label="Scene layers">{layers.map(layer=>{
          const Icon=layerIcons[layer.kind];
          return <button type="button" className="button small" key={layer.id} onClick={()=>{select(layer.id);setConfirm('');setUploadIssue('');}}
            aria-pressed={layer.id===focused}><Icon size={14}/>{layer.label}</button>;
        })}</div>}
        {current&&<fieldset className="li-layer-fields" disabled={uploading}>
          <legend>{layerNames[current.kind]} settings</legend>
          <label>Layer name<input maxLength={80} value={current.label} onChange={event=>change({...current,label:event.target.value})}/></label>
          <div className="li-fields">
            <label>Accent<input type="color" value={current.color??'#f0b396'} onChange={event=>change({...current,color:event.target.value})}/></label>
            <label className="li-switch"><input type="checkbox" checked={current.visible} onChange={event=>change({...current,visible:event.target.checked})}/>Show layer</label>
          </div>
          {(current.kind==='text'||current.kind==='card')&&<label>{current.kind==='card'?'Display name':'Text'}<input value={current.text??''} maxLength={160}
            onChange={event=>change({...current,text:event.target.value})}/></label>}
          {current.kind==='model'&&<label>3D shape<select value={current.src?.startsWith('builtin:')?current.src:current.src?'custom':''}
            onChange={event=>change({...current,src:event.target.value||undefined})}>
            <option value="">Texture cube</option><option value="builtin:crate">Breakable crate</option><option value="builtin:card">Rotating card</option>
            <option value="builtin:coin">Coin sculpture</option>{current.src&&!current.src.startsWith('builtin:')&&<option value="custom" disabled>Uploaded artwork</option>}
          </select></label>}
          {(current.kind==='image'||current.kind==='model'||current.kind==='card')&&<label>{current.src?'Replace artwork':'Choose artwork'}
            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={event=>{
              const file=event.target.files?.[0];if(file)void upload(file,current);event.target.value='';
            }}/></label>}
          {current.kind==='camera'&&<p>Uses the processed Camera Studio feed when it is shared.</p>}
          {uploading&&<small role="status">Adding artwork…</small>}{uploadIssue&&<small role="alert">{uploadIssue}</small>}
          <details className="li-fold"><summary>Size and tracking</summary>
            <div className="li-fields">
              {(['x','y','width','height'] as const).map(property=><label key={property}>
                {{x:'Horizontal position',y:'Vertical position',width:'Width',height:'Height'}[property]} <output>{percent(bounds(current)[property])}%</output>
                <input type="range" min={2} max={100} value={percent(bounds(current)[property])}
                  onChange={event=>move(current,{[property]:Number(event.target.value)/100})}/>
              </label>)}
            </div>
            <label>Follow Facecast<select value={current.follow??''} onChange={event=>change({...current,follow:(event.target.value||undefined) as Layer['follow'],
              tracking:event.target.value?(current.tracking??'v2'):undefined})}>
              <option value="">Fixed placement</option><option value="head">Head</option><option value="left_hand">Left hand</option><option value="right_hand">Right hand</option>
            </select></label>
            {current.follow&&<label>Facecast source<select value={current.tracking??'v2'} onChange={event=>change({...current,tracking:event.target.value as Layer['tracking']})}>
              <option value="v2">Facecast V2</option><option value="v1">Facecast V1</option>
            </select></label>}
            {portrait&&current.portrait&&<button type="button" className="button small" onClick={()=>change({...current,portrait:undefined})}>Match landscape placement</button>}
          </details>
          <details className="li-fold"><summary>OBS scenes</summary>
            <label className="li-switch"><input type="checkbox" checked={current.shared??false} onChange={event=>change({...current,shared:event.target.checked})}/>Keep this layer across scenes</label>
            {!current.shared&&!!sceneChoices.length&&<div aria-label="Show in these scenes">{sceneChoices.map(scene=><label key={scene} className="li-switch">
              <input type="checkbox" checked={current.scenes?.includes(scene)??false} onChange={event=>change({...current,scenes:event.target.checked?
                 [...(current.scenes??[]),scene]:(current.scenes??[]).filter(name=>name!==scene)})}/>{scene}</label>)}</div>}
            {!current.shared&&!current.scenes?.length&&<small>Available on every scene until you choose scenes.</small>}
          </details>
          <div className="li-controls">
            <button type="button" className="button small" onClick={()=>addMotion(current.id)}><Diamond size={15}/>Animate this layer</button>
            <button type="button" className="icon-button li-danger" aria-label="Remove layer" onClick={()=>setConfirm(current.id)}><Trash2 size={16}/></button>
          </div>
          {confirm===current.id&&<div className="li-banner"><span>Remove this layer and actions that require it?</span>
            <button type="button" className="button small" onClick={()=>{remove(current.id);setConfirm('');}}>Remove</button>
            <button type="button" className="button small" onClick={()=>setConfirm('')}>Cancel</button></div>}
        </fieldset>}
      </div>
    </div>
    <section className="li-timeline" aria-label="Animation timeline">
      <div className="li-list-heading"><h3><Diamond size={16}/>Animation timeline</h3>
        {choices.length>0&&<select aria-label="Animation track" value={selectedMotion?`${selectedMotion.recipeId}:${selectedMotion.index}`:''} onChange={event=>{
          const item=choices.find(({recipeId,index})=>`${recipeId}:${index}`===event.target.value);
          selectMotion(item?{recipeId:item.recipeId,index:item.index}:null);setAt(0);setPreviewMotion(false);
        }}><option value="">Choose an animation</option>{choices.map(item=><option key={`${item.recipeId}:${item.index}`} value={`${item.recipeId}:${item.index}`}>{item.name}</option>)}</select>}
      </div>
      {selectedMotion?<Timeline key={`${selectedMotion.recipeId}:${selectedMotion.index}`} value={selectedMotion.step} layers={layers}
        at={at} seek={value=>{setPreviewMotion(false);setAt(value);}}
        play={()=>{if(at>=duration-.01)setAt(0);setPreviewMotion(!previewMotion);}} playing={previewMotion}
        change={step=>changeMotion(selectedMotion,step)}/>:<p>Select an animation or choose <strong>Animate this layer</strong> to add one.</p>}
    </section>
  </div>;
}

function Timeline({value,layers,at,seek,playing,play,change}:{
  value:Animate;layers:Layer[];at:number;seek:(at:number)=>void;playing:boolean;play:()=>void;change:(value:Animate)=>void;
}){
  const [selection,setSelection]=useState<number|null>(null);
  const frame=selection==null?null:value.keyframes[selection];
  const layer=layers.find(item=>item.id===value.target);
  function update(patch:Partial<Keyframe>){
    if(selection==null)return;
    change({...value,keyframes:value.keyframes.map((item,index)=>index===selection?{...item,...patch}:item)});
  }
  function insert(){
    const time=Math.min(20,Math.round(at*10)/10);
    const existing=value.keyframes.findIndex(item=>Math.abs(item.at-time)<.001);
    if(existing>=0){setSelection(existing);return;}
    const items=[...value.keyframes,{at:time,scale:1,opacity:1}].sort((a,b)=>a.at-b.at);
    change({...value,keyframes:items});setSelection(items.findIndex(item=>item.at===time));
  }
  return <div className="li-timeline-editor">
    <div className="li-controls">
      <button type="button" className="button small" onClick={play}><Play size={14}/>{playing?'Pause':'Play animation'}</button>
      <button type="button" className="button small" disabled={value.keyframes.length>=16} onClick={insert}><Plus size={15}/>Add keyframe</button>
      <output>{seconds(at)}</output>
    </div>
    <div className="li-time-track">
      <div className="li-frame-lane">
        {value.keyframes.map((item,index)=><button type="button" key={index} className="icon-button li-keyframe" aria-label={`Keyframe at ${seconds(item.at)}`}
          data-selected={selection===index} style={{left:`${100*item.at/20}%`}} onClick={()=>{setSelection(index);seek(item.at);}}><Diamond size={14}/></button>)}
        <i style={{left:`${100*at/20}%`}} aria-hidden="true"/>
      </div>
      <input type="range" aria-label="Scrub animation" min={0} max={20} step={.1} value={at} onChange={event=>seek(Number(event.target.value))}/>
      <div className="li-time-labels">{[0,5,10,15,20].map(number=><span key={number}>{number}s</span>)}</div>
    </div>
    {frame&&<div className="li-keyframe-fields">
      {([
        ['x','Horizontal',0,1,.01,layer?.x??.5],['y','Vertical',0,1,.01,layer?.y??.5],
        ['scale','Scale',.2,3,.05,1],['opacity','Opacity',0,1,.05,1],['rotation','Rotation',-360,360,5,0],
      ] as const).map(([key,label,min,max,step,defaultValue])=><label key={key}>
        {label} <output>{key==='rotation'?(frame[key]??defaultValue)+'°':percent(frame[key]??defaultValue)+'%'}</output>
        <input type="range" min={min} max={max} step={step} value={frame[key]??defaultValue} onChange={event=>update({[key]:Number(event.target.value)})}/>
      </label>)}
      <button type="button" className="icon-button li-danger" aria-label="Remove selected keyframe" disabled={value.keyframes.length<=1} onClick={()=>{
        change({...value,keyframes:value.keyframes.filter((_,index)=>index!==selection)});setSelection(null);
      }}><Trash2 size={15}/></button>
    </div>}
  </div>;
}
