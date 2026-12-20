'use client';

import {useEffect,useRef,useState,type KeyboardEvent,type PointerEvent} from 'react';
import {Activity,Camera,Grip,Layers,Plus,RefreshCw} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {streamControlApi} from '@/lib/stream-control-api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import './producer-tools.css';
import './production-sources.css';

const endpoint='/api/production/sources';
const headers={'X-Mymio-Production-Tools':'1'};
const pageTabs=[['layout','Scene sources'],['performance','Source checks'],['camera','Virtual camera']] as const;
type Tab=typeof pageTabs[number][0];
type Geometry={x:number;y:number;width:number;height:number;source_width:number|null;source_height:number|null;
  crop_left:number;crop_right:number;crop_top:number;crop_bottom:number};
type Draft=Omit<Geometry,'source_width'|'source_height'>;
type Item={id:number;name:string;kind:string;enabled:boolean|null;locked:boolean;group:boolean;geometry:Geometry|null;maskable:boolean};
type SourceCheck={item:Item;active:boolean|null;showing:boolean|null;filters:{name:string;enabled:boolean}[]|null};
type MaskShape='off'|'oval'|'rounded'|'diamond'|'image';
type Mask={available:boolean;message:string|null;enabled:boolean;managed:boolean;shape:MaskShape|null;revision:string};
type Snapshot={connected:boolean;message?:string;collection:string;scenes:string[];program:string;preview:string|null;
  scene:string;revision:string;streaming:boolean|null;recording:boolean|null;other_output:boolean;canvas:{width:number|null;height:number|null};
  items:Item[];inputs:{name:string;kind:string}[];addable:{kind:string;label:string;category:string}[];
  performance:{fps:number|null;cpu:number|null;render_ms:number|null;skipped_frames:number|null;missed_frames:number|null};
  virtual_camera:{active:boolean|null;controls:boolean;supported:boolean|null};spout:boolean|null};
type Confirmation={label:string;description:string;run:()=>Promise<void>};
type Drag={mode:'move'|'resize';id:number;clientX:number;clientY:number;displayWidth:number;displayHeight:number;box:Draft};

const getError=(reason:unknown)=>reason instanceof Error?reason.message:'OBS could not confirm this action.';
const precision=(n:number)=>Math.round(n*100)/100;
const scale=(m:number,n:number)=>`${100*m/n}%`;
const measure=(value:number|null,unit='',digits=0)=>value===null?'Unavailable':`${value.toFixed(digits)}${unit}`;
const metrics=[['fps','Frame rate',' FPS',1],['cpu','OBS CPU','%',1],['render_ms','Render time',' ms',1],
  ['missed_frames','Render frames missed','',0],['skipped_frames','Encode frames skipped','',0]] as const;
const toDraft=({x,y,width,height,crop_left,crop_right,crop_top,crop_bottom}:Geometry):Draft=>({x,y,width,height,crop_left,crop_right,crop_top,crop_bottom});

function nearest(value:number,targets:number[],threshold:number){
  const target=targets.reduce<number|null>((current,point)=>Math.abs(point-value)<=threshold
    &&(current===null||Math.abs(point-value)<Math.abs(current-value))?point:current,null);
  return target??value;
}

function SourceBoard({snapshot,selected,draft,snap,setDraft,choose,previewVersion}:{snapshot:Snapshot;selected:number|null;draft:Draft|null;
  snap:boolean;setDraft:(value:Draft)=>void;choose:(id:number)=>void;previewVersion:number}){
  const [imageError,setImageError]=useState(false);
  const drag=useRef<Drag|null>(null);
  const board=useRef<HTMLDivElement>(null);
  const width=snapshot.canvas.width??1920,height=snapshot.canvas.height??1080;
  useEffect(()=>{setImageError(false);drag.current=null;},[snapshot.scene,previewVersion]);

  function start(event:PointerEvent<HTMLButtonElement>,item:Item,mode:Drag['mode']){
    if(event.button!==0)return;
    choose(item.id);
    const position=item.id===selected&&draft?draft:item.geometry?toDraft(item.geometry):null;
    const bounds=board.current?.getBoundingClientRect();
    if(!position||!bounds?.width||!bounds.height||item.locked)return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current={mode,id:item.id,clientX:event.clientX,clientY:event.clientY,displayWidth:bounds.width,displayHeight:bounds.height,box:position};
  }
  function move(event:PointerEvent<HTMLButtonElement>){
    const active=drag.current;
    if(!active||active.id!==selected)return;
    const from=active.box;
    const dx=(event.clientX-active.clientX)*width/active.displayWidth;
    const dy=(event.clientY-active.clientY)*height/active.displayHeight;
    const xSnap=9*width/active.displayWidth,ySnap=9*height/active.displayHeight;
    if(active.mode==='resize'){
      const w=from.width+dx,h=from.height+dy;
      setDraft({...from,width:precision(Math.max(16,snap?nearest(w,[width/3,width/2,width-from.x],xSnap):w)),
        height:precision(Math.max(16,snap?nearest(h,[height/3,height/2,height-from.y],ySnap):h))});
    }else{
      const x=from.x+dx,y=from.y+dy;
      setDraft({...from,x:precision(snap?nearest(x,[0,width*.05,(width-from.width)/2,width-from.width,width*.95-from.width],xSnap):x),
        y:precision(snap?nearest(y,[0,height*.05,(height-from.height)/2,height-from.height,height*.95-from.height],ySnap):y)});
    }
  }
  function moveByKey(event:KeyboardEvent<HTMLButtonElement>,item:Item,mode:Drag['mode']){
    if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)||!item.geometry||item.locked)return;
    event.preventDefault();choose(item.id);
    const from=item.id===selected&&draft?draft:toDraft(item.geometry),step=event.shiftKey?10:1;
    const x=event.key==='ArrowLeft'?-step:event.key==='ArrowRight'?step:0;
    const y=event.key==='ArrowUp'?-step:event.key==='ArrowDown'?step:0;
    setDraft(mode==='move'?{...from,x:from.x+x,y:from.y+y}:
      {...from,width:Math.max(16,from.width+x),height:Math.max(16,from.height+y)});
  }
  function boxStyle(box:Draft){return {left:scale(box.x,width),top:scale(box.y,height),width:scale(box.width,width),height:scale(box.height,height)};}
  const item=snapshot.items.find(row=>row.id===selected);
  const box=item?.geometry?(draft??item.geometry):null;
  return <div ref={board} className="source-board" style={{aspectRatio:`${width} / ${height}`}} aria-label="Private scene layout">
    {imageError?<span className="source-board-unavailable">OBS preview unavailable</span>:
      <img alt="Current OBS scene before draft changes" src={mediaUrl(`${endpoint}/preview?scene=${encodeURIComponent(snapshot.scene)}&frame=${previewVersion}`)}
        onError={()=>setImageError(true)}/>}
    {snap&&<span className="source-board-guides" aria-hidden="true"/>}
    {snapshot.items.toReversed().map(source=>{
      const area=source.id===selected&&box?box:source.geometry;
      if(!area)return null;
      const sw=source.geometry?.source_width,sh=source.geometry?.source_height;
      const showCrop=source.id===selected&&!!(area.crop_top||area.crop_right||area.crop_bottom||area.crop_left);
      return <button key={source.id} type="button" aria-label={`Select and position ${source.name}`} aria-pressed={source.id===selected}
        className={'source-board-item'+(source.id===selected?' is-selected':'')+(!source.enabled?' is-hidden':'')}
        style={boxStyle(area)} onClick={()=>choose(source.id)} onPointerDown={event=>start(event,source,'move')}
        onPointerMove={move} onLostPointerCapture={()=>{drag.current=null;}} onKeyDown={event=>moveByKey(event,source,'move')}>
        {showCrop&&sw&&sh?<i className="source-board-crop" aria-hidden="true" style={{inset:
          `${scale(area.crop_top,sh)} ${scale(area.crop_right,sw)} ${scale(area.crop_bottom,sh)} ${scale(area.crop_left,sw)}`}}/>:null}
        <span>{source.name}</span></button>;
    })}
    {item&&box&&!item.locked&&<button type="button" className="source-board-grip" aria-label={`Resize ${item.name}`} title="Resize selected source"
      style={{left:scale(box.x+box.width,width),top:scale(box.y+box.height,height)}}
      onPointerDown={event=>start(event,item,'resize')} onPointerMove={move} onLostPointerCapture={()=>{drag.current=null;}}
      onKeyDown={event=>moveByKey(event,item,'resize')}><Grip size={14}/></button>}
  </div>;
}

async function read<T>(path:string,signal?:AbortSignal){return streamControlApi<T>(endpoint+path,{signal});}
async function write<T>(path:string,body:object){return streamControlApi<T>(endpoint+path,{method:'POST',headers,body:JSON.stringify(body)});}

function SourceMask({scene,revision,item,disabled,canStage,onApplied}:{scene:string;revision:string;item:Item;
  disabled:boolean;canStage:boolean;onApplied:()=>void}){
  const [open,setOpen]=useState(false),[data,setData]=useState<Mask|null>(null),[shape,setShape]=useState<MaskShape>('off');
  const [file,setFile]=useState<File|null>(null),[approved,setApproved]=useState(false),[busy,setBusy]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState('');
  const query=`?scene=${encodeURIComponent(scene)}&item=${item.id}`;
  const choices=[['off','Original',null],['oval','Oval','ellipse(48% 47%)'],['rounded','Rounded','inset(1px round 5px)'],
    ['diamond','Diamond','polygon(50% 0, 100% 50%, 50% 100%, 0 50%)'],['image','PNG image',null]] as const;
  function accept(value:Mask){setData(value);setShape(value.enabled&&value.shape?value.shape:'off');setApproved(false);}
  async function refresh(){
    setBusy(true);setError('');setNotice('');
    try{accept(await read<Mask>('/mask'+query));}catch(reason){setError(getError(reason));}finally{setBusy(false);}
  }
  async function apply(){
    if(!data||!approved)return;
    setBusy(true);setError('');setNotice('');
    try{
      const image=shape==='image'?await new Promise<string>((resolve,reject)=>{
        if(!file||file.size>2*1024*1024){reject(new Error('Choose a PNG up to 2 MB.'));return;}
        const reader=new FileReader();
        reader.onerror=()=>reject(new Error('Could not open this PNG.'));
        reader.onload=()=>resolve(String(reader.result).split(',',2)[1]??'');
        reader.readAsDataURL(file);
      }):undefined;
      const updated=await streamControlApi<Mask>(endpoint+'/mask',{method:'PUT',headers,
        body:JSON.stringify({scene,revision,item:item.id,source:item.name,mask_revision:data.revision,shape,image,confirm_shared:true})});
      accept(updated);setFile(null);onApplied();
      setNotice(updated.enabled?'Mask applied in OBS.':'Original source shape restored.');
    }catch(reason){setError(getError(reason));}finally{setBusy(false);}
  }
  return <details onToggle={event=>{const expanded=event.currentTarget.open;setOpen(expanded);if(expanded&&!data&&!busy)void refresh();}}>
    <summary>Source shape and image mask</summary>
    {open&&<div className="producer-tool-content">
      <p>Apply a shape to {item.name}. OBS uses the same filter wherever this input appears.</p>
      {error&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
      {notice&&<p role="status">{notice}</p>}
      {data?.message&&<p role="status">{data.message}</p>}
      {data?.available&&<form className="producer-tool-content" onSubmit={event=>{event.preventDefault();void apply();}}>
        <div className="producer-controls" role="group" aria-label="Mask shape">{choices.map(([id,label,clip])=><button
          type="button" className={'button small'+(shape===id?' primary':'')} aria-pressed={shape===id} key={id} onClick={()=>setShape(id)}>
          {clip&&<span aria-hidden="true" style={{display:'inline-block',width:20,height:15,background:'currentColor',clipPath:clip}}/>}{label}</button>)}</div>
        {shape==='image'&&<label>Mask PNG<input type="file" accept="image/png,.png" onChange={event=>setFile(event.target.files?.[0]??null)}/>
          <small>Transparent areas disappear. For opaque PNGs, white stays visible and black disappears.</small></label>}
        <label className="producer-checkbox"><input type="checkbox" checked={approved} onChange={event=>setApproved(event.target.checked)}/>
          Apply to every placement of {item.name}</label>
        <div className="producer-controls"><button className="button primary" disabled={disabled||busy||!canStage||!approved||
          (shape==='image'&&!file)||(shape==='off'&&!data.enabled)}>{shape==='off'?'Disable mask':'Apply mask'}</button></div>
        {!canStage&&<small>Stop active OBS outputs to edit a shared mask.</small>}
      </form>}
      <div className="producer-controls">
        <button type="button" className="button small" disabled={disabled||busy} onClick={()=>void refresh()}>Refresh mask</button>
        <button type="button" className="button small" disabled={disabled||busy} onClick={()=>{
          setError('');void write('/filters-dialog',{scene,revision,item:item.id}).catch(reason=>setError(getError(reason)));
        }}>Open filters in OBS</button>
      </div>
    </div>}
  </details>;
}

export function ProductionSources({online=true}:{online?:boolean}={}){
  useProducerAnchor('production-sources');
  const [open,setOpen]=useState(false),[tab,setTab]=useState<Tab>('layout');
  const [data,setData]=useState<Snapshot|null>(null),[itemId,setItemId]=useState<number|null>(null);
  const [draft,setDraft]=useState<Draft|null>(null),[snap,setSnap]=useState(true),[previewVersion,setPreviewVersion]=useState(0);
  const [sourceCheck,setSourceCheck]=useState<SourceCheck|null>(null);
  const [baseline,setBaseline]=useState<Snapshot['performance']|null>(null);
  const [busy,setBusy]=useState(''),[reading,setReading]=useState(false),[error,setError]=useState(''),[note,setNote]=useState('');
  const [confirmation,setConfirmation]=useState<Confirmation|null>(null);
  const [sceneName,setSceneName]=useState(''),[existing,setExisting]=useState(''),[replacement,setReplacement]=useState('');
  const [newKind,setNewKind]=useState(''),[newName,setNewName]=useState(''),[newUrl,setNewUrl]=useState('');
  const selected=data?.items?.find(row=>row.id===itemId);
  const currentDraft=draft??(selected?.geometry?toDraft(selected.geometry):null);
  const canStage=data?.streaming===false&&data.recording===false&&!data.other_output&&data.virtual_camera.active!==true;
  const canEdit=canStage&&!!selected?.geometry&&!selected.locked;
  const check=sourceCheck?.item.id===itemId?sourceCheck:null;

  function accept(value:Snapshot,created?:string){
    setData(value);setPreviewVersion(n=>n+1);setDraft(null);setSourceCheck(null);setReplacement('');
    if(!value.connected)setBaseline(null);
    const previousIds=created&&data?.scene===value.scene?new Set(data.items.map(item=>item.id)):null;
    const added=created&&value.connected?value.items.find(item=>item.name===created&&!previousIds?.has(item.id)):null;
    setItemId(previous=>added?.id??(value.items?.some(item=>item.id===previous)?previous:value.items?.[0]?.id??null));
  }
  useEffect(()=>{
    if(!open||!online)return;
    const controller=new AbortController();
    setReading(true);setError('');
    void read<Snapshot>('',controller.signal).then(value=>{
      if(!controller.signal.aborted)accept(value);
    }).catch(reason=>{if(!controller.signal.aborted)setError(getError(reason));})
      .finally(()=>{if(!controller.signal.aborted)setReading(false);});
    return()=>controller.abort();
  },[open,online]);

  function choose(id:number){
    if(id!==itemId){setItemId(id);setDraft(null);setSourceCheck(null);setReplacement('');}
  }
  async function perform(name:string,fn:()=>Promise<void>){
    setBusy(name);setError('');setNote('');setConfirmation(null);
    try{await fn();}
    catch(reason){setError(getError(reason));}
    finally{setBusy('');}
  }
  function load(scene?:string){
    void perform('refresh',async()=>accept(await read<Snapshot>(scene?`?scene=${encodeURIComponent(scene)}`:'')));
  }
  async function update(path:string,body:object,message:string,created?:string){
    if(!data)return;
    accept(await write<Snapshot>(path,{...body,scene:data.scene,revision:data.revision}),created);setNote(message);
  }
  async function addInput(body:object,name:string,message:string){
    await update('/source',body,message,name);
    setExisting('');setNewKind('');setNewName('');setNewUrl('');setTab('performance');
  }
  async function inspect(scene:string,id:number){
    setSourceCheck(await read<SourceCheck>(`/check?scene=${encodeURIComponent(scene)}&item=${id}`));
  }
  function confirmVisibility(item:Item){
    if(item.enabled===null)return;
    const command=item.enabled?'Hide':'Show';
    setConfirmation({label:`${command} ${item.name}`,description:'This changes the selected scene item in OBS immediately. It can affect the picture viewers see if this scene is in use.',
      run:()=>update('/visibility',{item:item.id,enabled:!item.enabled,confirm_program:true},`${item.name} is now ${item.enabled?'hidden':'visible'} in this scene.`)});
  }
  function confirmFilter(item:Item,filter:{name:string;enabled:boolean}){
    if(!data)return;
    const {scene,revision}=data;
    setConfirmation({label:`${filter.enabled?'Bypass':'Enable'} ${filter.name}`,description:`OBS shares filters on ${item.name} across scenes. This change affects every use of this input.`,run:async()=>{
      await write('/filter',{scene,revision,item:item.id,name:filter.name,enabled:!filter.enabled,expected:filter.enabled,confirm_shared:true,confirm_program:true});
      await inspect(scene,item.id);setNote(`${filter.name} ${filter.enabled?'bypassed':'enabled'} in OBS.`);
    }});
  }
  function patch(field:keyof Draft,value:number){
    if(currentDraft&&Number.isFinite(value))setDraft({...currentDraft,[field]:value});
  }
  const disabled=!!busy||reading||!online;
  const selectedSnapshot=data?.connected?data:null;
  return <details className="panel producer-tool production-sources" id="production-sources" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Layers size={17}/>OBS source tools</summary>
    {open&&<div className="producer-tool-content">
      {error&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
      {note&&<p role="status">{note}</p>}
      {!selectedSnapshot&&<div className="producer-controls"><p role="status">{!online?'Open Mymio to connect OBS.':data?.message??(reading?'Checking OBS…':'Connect OBS in Streamer.')}</p>
        <button type="button" className="button small" disabled={disabled} onClick={()=>load()}>Refresh connection</button></div>}
      {selectedSnapshot&&<>
        <div className="source-tool-tabs" role="group" aria-label="OBS source tools">
          {pageTabs.map(([id,label])=><button key={id} type="button" className={'button small'+(tab===id?' primary':'')} aria-pressed={tab===id}
            onClick={()=>{setTab(id);setConfirmation(null);}}>{label}</button>)}
        </div>
        {tab!=='camera'&&<div className="producer-controls">
          <label>OBS scene<select value={selectedSnapshot.scene} disabled={disabled} onChange={event=>load(event.target.value)}>
            {selectedSnapshot.scenes.map(scene=><option key={scene} value={scene}>{scene}{scene===selectedSnapshot.program?' · Program':scene===selectedSnapshot.preview?' · Preview':''}</option>)}
          </select></label>
          <button type="button" className="button small" disabled={disabled} onClick={()=>load(selectedSnapshot.scene)}><RefreshCw size={14}/> Refresh OBS sources</button>
        </div>}
        {tab==='layout'&&<>
          <p>Drag source outlines over a private OBS still, or use the arrow keys. Use the grip to resize.</p>
          {!canStage&&<p role="status">Stop active OBS outputs, including the virtual camera, to apply layout and setup changes.</p>}
          <div className="source-tool-layout">
            <div className="source-tool-canvas">
              <SourceBoard snapshot={selectedSnapshot} selected={itemId} draft={draft} snap={snap} setDraft={setDraft} choose={choose} previewVersion={previewVersion}/>
              <div className="producer-controls"><label className="producer-checkbox"><input type="checkbox" checked={snap} onChange={event=>setSnap(event.target.checked)}/>Snap to canvas guides</label>
                <button type="button" className="button small" onClick={()=>setPreviewVersion(n=>n+1)}>Refresh still</button></div>
            </div>
            <div className="source-tool-inspector">
              <label>Scene source<select value={itemId??''} onChange={event=>choose(Number(event.target.value))}>
                {selectedSnapshot.items.length===0&&<option value="">No sources yet</option>}
                {selectedSnapshot.items.map(item=><option key={item.id} value={item.id}>{item.name}{item.enabled===false?' · Hidden':''}{item.locked?' · Locked':''}</option>)}
              </select></label>
              {selected&&currentDraft&&!selected.locked&&<form onSubmit={event=>{event.preventDefault();if(draft)void perform('layout',()=>update('/layout',
                {...draft,item:selected.id},`Updated the placement of ${selected.name} in OBS.`));}}>
                <fieldset className="source-tool-fields" disabled={disabled}><legend>Placement</legend>
                  {([['x','Left'],['y','Top'],['width','Width'],['height','Height']] as const).map(([field,label])=><label key={field}>{label}<input type="number" step="any"
                    min={field==='x'||field==='y'?-16384:16} max={16384} value={currentDraft[field]} onChange={event=>patch(field,event.target.valueAsNumber)}/></label>)}
                </fieldset>
                <div className="producer-controls"><button type="button" className="text-button" onClick={()=>setDraft({...currentDraft,x:0,y:0,
                  width:selectedSnapshot.canvas.width??1920,height:selectedSnapshot.canvas.height??1080})}>Fit canvas</button>
                  {draft&&<button type="button" className="text-button" onClick={()=>setDraft(null)}>Discard draft</button>}</div>
                <details><summary>Crop source</summary><fieldset className="source-tool-fields" disabled={disabled}><legend>Crop margins in source pixels</legend>
                  {([['crop_left','Crop left'],['crop_top','Crop top'],['crop_right','Crop right'],['crop_bottom','Crop bottom']] as const).map(([field,label])=><label key={field}>{label}
                    <input type="number" step={1} min={0} max={16383} value={currentDraft[field]} onChange={event=>patch(field,event.target.valueAsNumber)}/></label>)}
                </fieldset></details>
                <button className="button primary" type="submit" disabled={disabled||!canEdit||!draft}>Apply source layout</button>
              </form>}
              {selected&&!currentDraft&&<p>Check this source in OBS for available video dimensions. Edit rotated sources and groups directly in OBS.</p>}
              {selected?.locked&&<p>Unlock this source in OBS to change its placement.</p>}
            </div>
          </div>
          {selected?.maskable&&<SourceMask key={`${selectedSnapshot.collection}-${selectedSnapshot.scene}-${selected.id}`}
            scene={selectedSnapshot.scene} revision={selectedSnapshot.revision} item={selected} disabled={disabled} canStage={canStage}
            onApplied={()=>setPreviewVersion(value=>value+1)}/>}
          <details><summary><Plus size={16}/> Add a scene or source</summary>
            <p>Set up sources off air, then configure the device or capture target in OBS before showing the source.</p>
            <form className="producer-controls" onSubmit={event=>{event.preventDefault();void perform('new scene',async()=>{
              accept(await write<Snapshot>('/scene',{name:sceneName.trim(),collection:selectedSnapshot.collection}));setSceneName('');setNote('Created a separate scene for setup.');
            });}}>
              <label>New staging scene<input value={sceneName} maxLength={150} onChange={event=>setSceneName(event.target.value)}/></label>
              <button className="button small" type="submit" disabled={disabled||!sceneName.trim()}>Create staging scene</button>
            </form>
            <form className="producer-controls" onSubmit={event=>{event.preventDefault();void perform('reuse',()=>addInput(
              {mode:'existing',source:existing},existing,'Added as a hidden item. Show it when ready.'));}}>
              <label>Reuse an OBS input<select value={existing} onChange={event=>setExisting(event.target.value)}><option value="">Choose a source</option>
                {selectedSnapshot.inputs.map(input=><option key={input.name}>{input.name}</option>)}
              </select></label><button className="button small" type="submit" disabled={disabled||!canStage||!existing}>Add existing source</button>
            </form>
            <form className="producer-controls" onSubmit={event=>{event.preventDefault();void perform('new input',()=>addInput(
              {mode:'new',kind:newKind,source:newName.trim(),...(newKind==='browser_source'?{url:newUrl.trim()}:{})},
              newName.trim(),'Created a hidden OBS source. Open its settings in OBS, check it, then show it.'));}}>
              <label>New source type<select value={newKind} onChange={event=>setNewKind(event.target.value)}><option value="">Choose a type</option>
                {selectedSnapshot.addable.map(entry=><option value={entry.kind} key={entry.kind}>{entry.label}</option>)}
              </select></label>
              {newKind&&<label>OBS source name<input value={newName} maxLength={150} onChange={event=>setNewName(event.target.value)}/></label>}
              {newKind==='browser_source'&&<label>Browser Source URL<input type="url" value={newUrl} maxLength={1024} onChange={event=>setNewUrl(event.target.value)}/></label>}
              <button className="button small" type="submit" disabled={disabled||!canStage||!newKind||!newName.trim()||(newKind==='browser_source'&&!newUrl.trim())}>Create source</button>
            </form>
          </details>
        </>}
        {tab==='performance'&&<>
          <div className="source-tool-stat-block"><strong><Activity size={15}/> OBS performance snapshot</strong>
            <dl className="source-tool-stats">
              {metrics.map(([metric,label,unit,digits])=><div key={metric}><dt>{label}</dt><dd>
                <span>{measure(selectedSnapshot.performance[metric],unit,digits)}</span>
                {baseline&&<small>Baseline {measure(baseline[metric],unit,digits)}</small>}
              </dd></div>)}
            </dl><small>Figures cover OBS as a whole. Save a baseline, change one thing, then refresh to compare.</small>
            <div className="producer-controls">
              <button className="button small" type="button" disabled={disabled}
                onClick={()=>setBaseline(selectedSnapshot.performance)}>{baseline?'Update baseline':'Keep current figures as baseline'}</button>
              {baseline&&<button className="text-button" type="button" onClick={()=>setBaseline(null)}>Clear baseline</button>}
            </div>
          </div>
          {selectedSnapshot.items.length===0?<p>Add a source to this OBS scene to check it here.</p>:<>
            <div className="producer-controls"><label>Source to check<select value={itemId??''} onChange={event=>choose(Number(event.target.value))}>
              {selectedSnapshot.items.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}
            </select></label><button className="button small" type="button" disabled={disabled||!selected}
              onClick={()=>{if(selected)void perform('check',()=>inspect(selectedSnapshot.scene,selected.id));}}>Check source</button>
              {selected&&selected.enabled!==null&&<button className="button small" type="button" disabled={disabled||selected.locked}
                onClick={()=>confirmVisibility(selected)}>{selected.enabled?'Hide this scene item':'Show this scene item'}</button>}
              {selected?.kind&&<button className="button small" type="button" disabled={disabled} onClick={()=>void perform('source properties',async()=>{
                await write('/properties',{scene:selectedSnapshot.scene,revision:selectedSnapshot.revision,item:selected.id});
                setNote(`Opened ${selected.name} settings on the OBS computer.`);
              })}>Open source settings in OBS</button>}
            </div>
            {check&&<div className="source-tool-inspector">
              <p>{check.item.enabled===false?'Hidden in this scene.':check.active===false?'OBS reports that this input is inactive.':
                check.active===true?'OBS reports that this input is active.':'OBS did not report activity for this input.'}
                {' '}{check.showing===true?'Visible in the OBS interface.':check.showing===false?'Currently hidden in the OBS interface.':''}</p>
              {!check.item.geometry&&<p>OBS returned no editable frame for this source. Open its properties and verify the device, capture target, or URL.</p>}
              {check.filters===null?<p>OBS did not return a filter list.</p>:check.filters.length===0?<p>No OBS filters on this input.</p>:
                <ul className="source-tool-filter-list">{check.filters.map(filter=><li key={filter.name}>
                  <span>{filter.name} <small>{filter.enabled?'Enabled':'Bypassed'}</small></span><button type="button" className="button small" disabled={disabled}
                    onClick={()=>confirmFilter(check.item,filter)}>{filter.enabled?'Bypass':'Enable'}<span className="sr-only"> {filter.name}</span></button>
                </li>)}</ul>}
            </div>}
            {selected&&!selected.group&&<details><summary>Repair a source placement</summary>
              <p>Choose a working OBS input to use in the same placement. The original stays in the scene and is hidden if it was visible.</p>
              <div className="producer-controls"><label>Replacement input<select value={replacement} onChange={event=>setReplacement(event.target.value)}>
                <option value="">Choose a working input</option>{selectedSnapshot.inputs.filter(row=>row.name!==selected.name).map(row=><option key={row.name}>{row.name}</option>)}
              </select></label><button className="button small" type="button" disabled={disabled||!canStage||selected.locked||!replacement}
                onClick={()=>setConfirmation({label:'Replace scene placement',description:`Use ${replacement} in the placement occupied by ${selected.name}.`,
                  run:()=>update('/source',{mode:'existing',source:replacement,replace_item:selected.id},'Updated the placement. The original input is still available.')})}>
                Review replacement</button></div>
            </details>}
          </>}
        </>}
        {tab==='camera'&&<div className="source-tool-virtual">
          <p>Use the OBS picture as a camera in another app, or feed a physical OBS camera to Facecast. In OBS, open the gear next to Virtual Camera and choose the intended output.</p>
          <ol><li>For Facecast tracking, choose <strong>Source</strong> and select your physical webcam.</li>
            <li>Start the virtual camera, then select <strong>OBS Virtual Camera</strong> from the camera list in Facecast or your meeting app.</li>
            <li>Check the picture there before using it. Selecting the whole Program can feed the Facecast output back into tracking.</li></ol>
          <div className="producer-controls"><span>Virtual camera · {selectedSnapshot.virtual_camera.active===true?'Running':
            selectedSnapshot.virtual_camera.active===false?'Stopped':selectedSnapshot.virtual_camera.supported===false?'Unavailable in this OBS connection':'Status unavailable'}</span>
            <button type="button" className="button small" disabled={disabled} onClick={()=>load(selectedSnapshot.scene)}>Check OBS status</button>
            {selectedSnapshot.virtual_camera.controls&&selectedSnapshot.virtual_camera.active!==null&&<button type="button" className="button small" disabled={disabled}
              onClick={()=>{const running=selectedSnapshot.virtual_camera.active;if(running===null)return;
                setConfirmation({label:running?'Stop OBS Virtual Camera':'Start OBS Virtual Camera',description:running?
                  'Apps using this OBS camera will lose its feed.':'OBS will share the picture selected in its Virtual Camera properties with apps that use this device.',
                run:async()=>{const result=await write<{active:boolean}>('/virtual-camera',{expected:running,active:!running,confirm:true});
                  setData({...selectedSnapshot,virtual_camera:{...selectedSnapshot.virtual_camera,active:result.active}});setNote(`OBS Virtual Camera ${result.active?'started':'stopped'}.`);}});}}>
                <Camera size={15}/> {selectedSnapshot.virtual_camera.active?'Stop virtual camera':'Start virtual camera'}</button>}
          </div>
          <p><strong>Spout2 capture</strong> · {selectedSnapshot.spout===true?'OBS reports a Spout2 input type. If your avatar app is sending, add Spout2 Capture in OBS to select it.':
            selectedSnapshot.spout===false?'OBS does not report a Spout2 input type. Use the existing Facecast browser source, or install a supported Windows Spout2 OBS plugin to receive an external sender.':
            'OBS did not provide its source-type list, so Spout2 availability could not be verified.'}</p>
        </div>}
        {confirmation&&<div className="source-tool-confirmation" aria-label="Confirm OBS action">
          <p>{confirmation.description}</p><div className="producer-controls"><button className="button small" type="button" onClick={()=>setConfirmation(null)}>Cancel</button>
            <button className="button small primary" type="button" disabled={disabled} onClick={()=>void perform('confirmed action',confirmation.run)}>{confirmation.label}</button></div>
        </div>}
      </>}
    </div>}
  </details>;
}
