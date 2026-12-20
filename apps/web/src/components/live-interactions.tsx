'use client';

import {useEffect,useId,useRef,useState} from 'react';
import {ArrowRight,Box,Cast,Check,ChevronRight,Clipboard,Clapperboard,Coins,Download,ExternalLink,FlaskConical,History,Pause,Play,
  Plus,RotateCcw,Scissors,Snowflake,Timer,Upload,Workflow} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {ChatDialog} from './chat-dialog';
import {InteractionRecipes} from './live-interaction-recipes';
import {InteractionScene,type Motion} from './live-interaction-scene';
import {exportInteractionPack,interactionPackLimit,restoreInteractionArtwork} from './live-interaction-packs';
import {buildInteractionTemplate,createLayer,createRecipe,createStep,interactionHeaders,interactionPath,interactionTemplates,layerNames,newSample,
  stepNames,triggerNames,type InteractionSettings,type InteractionSnapshot,type Layer,type LayerKind,type Recipe,type Rehearsal,type Sample,type Step,type TemplateId,type Trace} from './live-interactions-types';
import './producer-tools.css';
import './live-interactions.css';

type View='recipes'|'scene'|'rehearsal';
const views={recipes:{label:'Interactions',icon:Workflow},scene:{label:'Scene & motion',icon:Clapperboard},rehearsal:{label:'Rehearsal',icon:FlaskConical}} as const;
const icons={snow:Snowflake,coin:Coins,timer:Timer,wheel:RotateCcw,clip:Scissors,camera:Box};
const statusLabels:Record<string,string>={queued:'Queued',running:'Running',completed:'Finished',failed:'Failed',skipped:'Skipped',stopped:'Stopped',
  planned:'Planned',matched:'Matched',passed:'Passed',blocked:'Blocked',ready:'Ready',simulated:'Simulated',would_run:'Would run',waiting:'Waiting'};

function request<T>(path='',method='GET',data?:unknown,signal?:AbortSignal){
  return streamControlApi<T>(interactionPath+path,{method,headers:interactionHeaders,signal,cache:'no-store',
    ...(data===undefined?{}:{body:JSON.stringify(data)})});
}

function problem(error:unknown){
  return error instanceof Error?error.message:'Mymio could not finish this interaction.';
}

function withoutLayer(steps:Step[],id:string):Step[]{
  return steps.flatMap<Step>(step=>{
    if(step.type==='branch')return step.target===id?[]:[{...step,then:withoutLayer(step.then,id),otherwise:withoutLayer(step.otherwise??[],id)}];
    if('target' in step&&step.target===id&&step.type!=='launchpad'&&step.type!=='facecast'){
      return step.type==='spawn'||step.type==='message'?[{...step,target:undefined}]:[];
    }
    return [step];
  });
}

function dropLayer(settings:InteractionSettings,id:string):InteractionSettings{
  return {...settings,layers:settings.layers.filter(item=>item.id!==id),recipes:settings.recipes.map(recipe=>({
    ...recipe,steps:withoutLayer(recipe.steps,id),
    trigger:recipe.trigger.target===id?{kind:'manual'}:recipe.trigger,
    enabled:recipe.trigger.target===id?false:recipe.enabled,
  }))};
}

function allowedPack(value:unknown):value is Pick<InteractionSettings,'layers'|'recipes'>{
  if(!value||typeof value!=='object')return false;
  const pack=value as Record<string,unknown>;
  const record=(item:unknown):item is Record<string,unknown>=>Boolean(item&&typeof item==='object'&&!Array.isArray(item));
  function steps(items:unknown,level=0):boolean{
    return Array.isArray(items)&&items.length<=(level?12:24)&&items.every(item=>record(item)&&typeof item.type==='string'&&Object.hasOwn(stepNames,item.type)&&
      (item.type==='animate'?typeof item.target==='string'&&Array.isArray(item.keyframes)&&item.keyframes.length>0&&item.keyframes.length<=16&&
        item.keyframes.every(frame=>record(frame)&&typeof frame.at==='number'):item.type==='branch'?
        level<3&&steps(item.then,level+1)&&steps(item.otherwise??[],level+1):true)&&
      (item.type!=='game'||item.choices===undefined||Array.isArray(item.choices)));
  }
  return Array.isArray(pack.layers)&&pack.layers.length<=32&&pack.layers.every(item=>record(item)&&typeof item.id==='string'&&
    typeof item.label==='string'&&typeof item.kind==='string'&&Object.hasOwn(layerNames,item.kind)&&
    ['x','y','width','height'].every(key=>typeof item[key]==='number'))&&Array.isArray(pack.recipes)&&pack.recipes.length<=32&&
    pack.recipes.every(item=>record(item)&&typeof item.id==='string'&&typeof item.name==='string'&&record(item.trigger)&&
      typeof item.trigger.kind==='string'&&Object.hasOwn(triggerNames,item.trigger.kind)&&steps(item.steps));
}

export function LiveInteractionsPanel({online=true,rehearsalOnly=false}:{online?:boolean;rehearsalOnly?:boolean}){
  const id=rehearsalOnly?'interaction-rehearsal':'live-interactions';
  useProducerAnchor(id);
  const file=useRef<HTMLInputElement>(null);
  const inFlight=useRef(false);
  const [open,setOpen]=useState(false);
  const [snapshot,setSnapshot]=useState<InteractionSnapshot|null>(null);
  const [draft,setDraft]=useState<InteractionSettings|null>(null);
  const [dialog,setDialog]=useState<View|null>(null);
  const [selected,setSelected]=useState('');
  const [layer,setLayer]=useState<string|null>(null);
  const [motion,setMotion]=useState<Motion|null>(null);
  const [dirty,setDirty]=useState(false);
  const [discard,setDiscard]=useState(false);
  const [busy,setBusy]=useState('');
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');
  const [scene,setScene]=useState('');
  const [format,setFormat]=useState<'landscape'|'portrait'>('landscape');
  const [reset,setReset]=useState(false);
  const [run,setRun]=useState('');
  const [preview,setPreview]=useState<Rehearsal|null>(null);
  const [sampleDraft,setSampleDraft]=useState<Sample|null>(null);
  useEffect(()=>{
    if(!open||!online)return;
    const controller=new AbortController();
    let waiting=false;
    const stop=pollWhileVisible(()=>{
      if(waiting||inFlight.current)return;
      waiting=true;
      void request<InteractionSnapshot>('', 'GET', undefined, controller.signal).then(result=>{
        if(!controller.signal.aborted&&!inFlight.current){
          setSnapshot(result);setScene(current=>current&&result.obs_scenes.includes(current)?current:result.obs_scene??'');
        }
      }).catch(failure=>{if(!controller.signal.aborted)setError(problem(failure));}).finally(()=>{waiting=false;});
    },3000);
    return()=>{controller.abort();stop();};
  },[open,online]);

  async function mutate<T>(message:string,operation:()=>Promise<T>,success?:string):Promise<T|null>{
    if(inFlight.current)return null;
    inFlight.current=true;
    setBusy(message);setError('');setNotice('');
    try{const result=await operation();if(success)setNotice(success);return result;}
    catch(failure){setError(problem(failure));return null;}
    finally{inFlight.current=false;setBusy('');}
  }
  function launch(view:View,template?:TemplateId){
    if(!snapshot)return;
    const same=draft&&dirty?draft:snapshot.settings;
    const added=template?buildInteractionTemplate(template):null;
    const next=added?{...same,layers:[...same.layers,...added.layers],recipes:[...same.recipes,...added.recipes]}:same;
    setError('');setNotice('');setDiscard(false);setDraft(next);setDirty(Boolean(template||draft&&dirty));setPreview(null);
    if(!selected||template||!next.recipes.some(item=>item.id===selected)){
      setSelected(added?.recipes[0]?.id??next.recipes[0]?.id??'');setSampleDraft(null);
    }
    setDialog(view);
  }
  function edit(action:(state:InteractionSettings)=>InteractionSettings){
    setDraft(state=>state?action(state):state);setDirty(true);setPreview(null);setDiscard(false);
  }
  function closeDialog(){
    if(busy)return;
    if(dirty&&!rehearsalOnly&&!discard){setDiscard(true);return;}
    setDialog(null);setDiscard(false);setPreview(null);setDirty(false);setDraft(null);setError('');
  }
  function pickRecipe(id:string){
    setSelected(id);setSampleDraft(null);setPreview(null);
  }
  function saveDraft(){
    if(!draft||rehearsalOnly)return;
    void mutate('Saving interaction setup…',()=>request<InteractionSnapshot>('','PUT',draft),'Interaction setup saved.').then(result=>{
      if(result){setSnapshot(result);setDraft(result.settings);setDirty(false);setDiscard(false);}
    });
  }
  async function setEnabled(enabled:boolean){
    if(!snapshot)return;
    const result=await mutate(enabled?'Enabling interactions…':'Turning interactions off…',
      ()=>request<InteractionSnapshot>('','PUT',{...snapshot.settings,enabled}),enabled?'Enabled rules can now run on stream.':'Interactions switched off.');
    if(result)setSnapshot(result);
  }
  async function control(action:'pause_clear'|'resume'|'clear'|'reset_challenge'){
    const outcome={pause_clear:'Effects paused. Pending actions and visible effects cleared.',resume:'Interaction effects resumed.',
      clear:'Pending actions and visible effects cleared.',reset_challenge:'Challenge scores and time reset.'};
    const result=await mutate('Updating interactions…',()=>request<Partial<InteractionSnapshot>>('/control','POST',{action}),outcome[action]);
    if(result)setSnapshot(current=>current?{...current,...result}:current);
    setReset(false);
  }
  async function attach(){
    if(!scene)return;
    const added=await mutate('Adding OBS source…',()=>request<{message?:string}>('/obs','POST',{scene,format}));
    if(added)setNotice(added.message??'Interaction Browser Source added to '+scene+'.');
  }
  async function copy(value:string){
    try{await navigator.clipboard.writeText(value);setNotice('Browser Source link copied.');}
    catch{setNotice('Select and copy the Browser Source URL.');}
  }
  async function fire(){
    const pressed=snapshot?.settings.recipes.find(item=>item.id===run);
    if(!pressed)return;
    await mutate('Running '+pressed.name+'…',()=>request('/recipes/'+pressed.id+'/run','POST'),pressed.name+' queued for output.');
  }

  const active=draft?.recipes.find(item=>item.id===selected)??null;
  const source=snapshot?mediaUrl(format==='portrait'?snapshot.portrait_url:snapshot.overlay_url):'';
  const manual=snapshot?.settings.recipes.filter(item=>item.enabled)??[];
  const sample=active?(sampleDraft??newSample(active.trigger)):null;
  const offline=Boolean(!online||!snapshot);
  async function rehearse(){
    if(!active||!draft||!sample)return;
    const result=await mutate('Simulating viewer event…',()=>request<Rehearsal>('/rehearse','POST',{recipe:active,layers:draft.layers,sample,seed:17}));
    if(result)setPreview(result);
  }
  function addRecipe(){
    if(!draft||draft.recipes.length>=32)return;
    const fresh=createRecipe();
    edit(state=>({...state,recipes:[...state.recipes,fresh]}));pickRecipe(fresh.id);
  }
  function changeRecipe(recipe:Recipe){
    edit(state=>({...state,recipes:state.recipes.map(item=>item.id===recipe.id?recipe:item)}));
    if(recipe.trigger.kind!==active?.trigger.kind)setSampleDraft(null);
  }
  function addLayer(kind:LayerKind){
    if(!draft||draft.layers.length>=32){setError('Remove an unused layer before adding another.');return;}
    const created=createLayer(kind);
    edit(state=>({...state,layers:[...state.layers,created]}));setLayer(created.id);
  }
  function addMotion(target:string){
    if(!draft)return;
    if((!active&&draft.recipes.length>=32)||(active&&active.steps.length>=24)){
      setError('Remove an unused action or interaction before adding an animation.');return;
    }
    const named=active??createRecipe({name:'Animate '+(draft.layers.find(item=>item.id===target)?.label??'layer')});
    const step=createStep('animate',draft.layers,snapshot?.buttons??[]);
    if(step.type!=='animate')return;
    const updated={...named,steps:[...named.steps,{...step,target}]};
    edit(state=>({...state,recipes:active?state.recipes.map(item=>item.id===updated.id?updated:item):[...state.recipes,updated]}));
    setMotion({recipeId:updated.id,index:updated.steps.length-1});pickRecipe(updated.id);setDialog('scene');
  }
  function mergeCurrentTemplate(template:TemplateId){
    if(!draft)return;
    const added=buildInteractionTemplate(template);
    if(draft.layers.length+added.layers.length>32||draft.recipes.length+added.recipes.length>32){
      setError('This show has too many layers or interactions for another template. Remove an unused item first.');return;
    }
    edit(state=>({...state,layers:[...state.layers,...added.layers],recipes:[...state.recipes,...added.recipes]}));
    pickRecipe(added.recipes[0].id);setLayer(added.layers[0]?.id??null);
  }
  async function importPack(picked:File){
    setError('');
    try{
      if(!draft||picked.size>interactionPackLimit)throw new Error('Choose a Mymio interaction pack smaller than 17 MB.');
      const pack:unknown=JSON.parse(await picked.text());
      if(!allowedPack(pack))throw new Error('The file is missing a valid interaction layout.');
      if(draft.layers.length+pack.layers.length>32||draft.recipes.length+pack.recipes.length>32)throw new Error('This show does not have room for another pack.');
      if(pack.layers.some(item=>draft.layers.some(layer=>layer.id===item.id))||
          pack.recipes.some(item=>draft.recipes.some(recipe=>recipe.id===item.id)))throw new Error('This show already contains part of that pack.');
      const artwork='artwork' in pack?pack.artwork:undefined;
      const layers=await mutate('Importing pack artwork…',()=>restoreInteractionArtwork(pack.layers,artwork));
      if(!layers)return;
      const imported=pack.recipes.map(item=>({...item,enabled:false}));
      edit(state=>({...state,layers:[...state.layers,...layers],recipes:[...state.recipes,...imported]}));
      pickRecipe(imported[0]?.id??selected);
      setNotice('Pack added to the draft. Rehearse each imported interaction before enabling it.');
    }catch(failure){setError(failure instanceof SyntaxError?'The file is not valid JSON. Export an interaction pack and try again.':problem(failure));}
  }
  const panelId=useId();

  return <details className="panel producer-tool li-panel" id={id} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Workflow size={17}/>{rehearsalOnly?'Rehearse interactions':'Interaction builder'}</summary>
    {open&&<div className="producer-tool-content li-panel-inner">
      {!!error&&!dialog&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
      {!!notice&&!dialog&&<p className="workspace-feedback" role="status">{notice}</p>}
      {offline?<p role="status">{online?'Opening interaction tools…':'Start Mymio to use the interaction builder.'}</p>:snapshot&&<>
        <div className="li-overview">
          <div><h3>{rehearsalOnly?'Try a viewer event':'Make your stream respond'}</h3>
            <p>{rehearsalOnly?'Preview saved interactions with a sample event.':'Connect donations, chat, or a Launchpad button to effects, animation, and games.'}</p></div>
          {!rehearsalOnly&&<span className="li-state" data-active={snapshot.settings.enabled&&!snapshot.paused}>
            {snapshot.paused?'Paused':snapshot.settings.enabled?'Enabled':'Off'}
          </span>}
        </div>
        <div className="li-controls">
          {!rehearsalOnly&&<button type="button" className="button primary" disabled={!!busy} onClick={()=>launch('recipes')}><Workflow size={16}/>Open builder</button>}
          <button type="button" className={rehearsalOnly?'button primary':'button'} disabled={!!busy} onClick={()=>launch('rehearsal')}><FlaskConical size={16}/>Open private rehearsal</button>
          {!rehearsalOnly&&<button type="button" className="button" disabled={!!busy||!snapshot.settings.recipes.length}
            onClick={()=>void setEnabled(!snapshot.settings.enabled)}>{snapshot.settings.enabled?'Switch off':'Enable saved rules'}</button>}
        </div>
        {!snapshot.settings.recipes.length&&<TemplatePicker onChoose={template=>launch(rehearsalOnly?'rehearsal':'recipes',template)} compact/>}
        {!rehearsalOnly&&<>
          <div className="li-live-row">
            <span>{snapshot.pending} pending · {snapshot.settings.recipes.filter(item=>item.enabled).length} enabled rules</span>
            <div className="li-controls">
              {snapshot.paused?<button type="button" className="button small" disabled={!!busy} onClick={()=>void control('resume')}><Play size={14}/>Resume effects</button>:
                <button type="button" className="button small li-stop" disabled={!!busy} onClick={()=>void control('pause_clear')}><Pause size={14}/>Pause and clear</button>}
            </div>
          </div>
          {!!manual.length&&<div className="li-controls">
            <label>Run an interaction<select value={run} onChange={event=>setRun(event.target.value)}><option value="">Choose interaction</option>
              {manual.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            <button type="button" className="button small" disabled={!!busy||!run||snapshot.paused||!snapshot.settings.enabled} onClick={()=>void fire()}><Play size={14}/>Run live</button>
          </div>}
          <details className="li-fold"><summary><Cast size={16}/>OBS output</summary>
            <div className="li-fields">
              <label>Canvas<select value={format} onChange={event=>setFormat(event.target.value as typeof format)}><option value="landscape">Landscape</option><option value="portrait">Portrait</option></select></label>
              <label>OBS scene<select value={scene} onChange={event=>setScene(event.target.value)}><option value="">Choose scene</option>
                {snapshot.obs_scenes.map(item=><option key={item}>{item}</option>)}</select></label>
            </div>
            <label>Browser Source URL<input value={source} readOnly onFocus={event=>event.target.select()}/></label>
            <div className="li-controls">
              <button type="button" className="button small" onClick={()=>void copy(source)}><Clipboard size={15}/>Copy URL</button>
              <button type="button" className="button small" disabled={!!busy||!scene} onClick={()=>void attach()}><Cast size={15}/>Add to OBS</button>
              <a className="button small" href={source} target="_blank" rel="noreferrer"><ExternalLink size={14}/>Open output</a>
            </div>
          </details>
          <details className="li-fold"><summary><History size={16}/>Recent runs and challenge</summary>
            <div className="li-history">
              {snapshot.history.length?snapshot.history.slice(0,12).map(item=><details key={item.id}>
                <summary><strong>{item.recipe_name}</strong><span>{statusLabels[item.status]??item.status}</span></summary>
                {item.message&&<p>{item.message}</p>}<TraceList rows={item.trace}/>
              </details>):<p>Interaction runs appear here as viewers trigger them.</p>}
            </div>
            <ScoreList scores={snapshot.scoreboard} counters={snapshot.counters} timer={snapshot.timer_end_ms} layers={snapshot.settings.layers}/>
            <div className="li-controls">
              <button type="button" className="button small" disabled={!!busy} onClick={()=>setReset(true)}><RotateCcw size={15}/>Reset challenge</button>
              {reset&&<><button type="button" className="button small" disabled={!!busy} onClick={()=>void control('reset_challenge')}>Confirm reset</button>
                <button type="button" className="button small" onClick={()=>setReset(false)}>Cancel</button></>}
            </div>
          </details>
        </>}
      </>}
      {!!busy&&!dialog&&<p role="status">{busy}</p>}
    </div>}
    {dialog&&draft&&snapshot&&<ChatDialog id={'interaction-workbench-'+panelId} title={rehearsalOnly?'Private interaction rehearsal':'Interaction builder'}
      description={rehearsalOnly?undefined:'Build a trigger, shape its scene, then check it privately.'} onClose={closeDialog}>
      <div className="li-workbench">
        {!rehearsalOnly&&<nav className="li-tabbar" aria-label="Interaction builder">
          {(Object.entries(views) as [View,typeof views[View]][]).map(([view,meta])=>{
            const Icon=meta.icon;
            return <button type="button" key={view} aria-current={dialog===view?'page':undefined} onClick={()=>{setDialog(view);setError('');}}><Icon size={17}/>{meta.label}</button>;
          })}
        </nav>}
        <div className="li-workbench-content">
          {!!error&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
          {!!notice&&<p className="workspace-feedback" role="status">{notice}</p>}
          {!draft.recipes.length&&!draft.layers.length&&<TemplatePicker onChoose={mergeCurrentTemplate}/>}
          {dialog==='recipes'&&<>
            {(draft.recipes.length>0||draft.layers.length>0)&&<details className="li-fold"><summary><Plus size={15}/>Add a template</summary><TemplatePicker onChoose={mergeCurrentTemplate}/></details>}
            <InteractionRecipes recipes={draft.recipes} layers={draft.layers} buttons={snapshot.buttons}
              current={active} select={pickRecipe} change={changeRecipe} add={addRecipe}
              remove={removed=>{edit(state=>({...state,recipes:state.recipes.filter(item=>item.id!==removed)}));pickRecipe(draft.recipes.find(item=>item.id!==removed)?.id??'');}}
              motion={entry=>{setMotion(entry);setDialog('scene');}} disabled={Boolean(busy)||draft.recipes.length>=32}/>
          </>}
          {dialog==='scene'&&<InteractionScene layers={draft.layers} sceneChoices={snapshot.obs_scenes} previewUrl={snapshot.preview_url}
            focused={layer} select={setLayer} add={addLayer}
            remove={removed=>{edit(state=>dropLayer(state,removed));if(removed===layer)setLayer(null);}}
            change={value=>edit(state=>({...state,layers:state.layers.map(item=>item.id===value.id?value:item)}))}
            recipes={draft.recipes} motion={motion} selectMotion={setMotion} addMotion={addMotion}
            changeMotion={(selection,value)=>edit(state=>({...state,recipes:state.recipes.map(item=>item.id===selection.recipeId?
              {...item,steps:item.steps.map((step,index)=>index===selection.index?value:step)}:item)}))}/>}
          {dialog==='rehearsal'&&<RehearsalPanel recipes={draft.recipes} recipe={active} select={pickRecipe} setSample={value=>{
            setSampleDraft(value);setPreview(null);
          }} sample={sample} preview={preview} busy={!!busy} run={()=>void rehearse()} layers={draft.layers}/>}
        </div>
        <footer className="li-footer">
          {rehearsalOnly?<a href="/live/streamer/#live-interactions" className="button small">Edit in Streamer <ArrowRight size={15}/></a>:
            <details className="li-pack"><summary>Interaction packs</summary><div className="li-controls">
              <button type="button" className="button small" disabled={!!busy||!draft.recipes.length&&!draft.layers.length}
                onClick={()=>void mutate('Packing layout and artwork…',()=>exportInteractionPack(draft),'Interaction pack downloaded.')}>
                <Download size={14}/>Export JSON
              </button>
              <input ref={file} type="file" accept=".json,application/json" hidden onChange={event=>{
                const uploaded=event.target.files?.[0];if(uploaded)void importPack(uploaded);event.target.value='';
              }}/>
              <button type="button" className="button small" disabled={!!busy} onClick={()=>file.current?.click()}><Upload size={14}/>Import JSON</button>
            </div></details>}
          <div className="li-controls">
            {busy?<span role="status">{busy}</span>:discard?<span role="status">Discard unsaved changes?</span>:
              !rehearsalOnly&&dirty?<span role="status">Unsaved changes</span>:null}
            <button type="button" className="button" disabled={!!busy} onClick={closeDialog}>{discard?'Discard changes':'Close'}</button>
            {!rehearsalOnly&&<button type="button" className="button primary" disabled={!dirty||!!busy} onClick={saveDraft}><Check size={16}/>Save setup</button>}
          </div>
        </footer>
      </div>
    </ChatDialog>}
  </details>;
}

function TemplatePicker({onChoose,compact=false}:{onChoose:(id:TemplateId)=>void;compact?:boolean}){
  return <div className="li-templates" data-compact={compact}>
    {(compact?interactionTemplates.slice(0,3):interactionTemplates).map(template=>{
      const Icon=icons[template.symbol];
      return <button type="button" key={template.id} onClick={()=>onChoose(template.id)}>
        <span className="li-template-symbol"><Icon size={22}/></span>
        <span><strong>{template.name}</strong><small>{template.description}</small></span>
        <ChevronRight size={14}/>
      </button>;
    })}
  </div>;
}

function TraceList({rows}:{rows:Trace[]}){
  if(!rows?.length)return null;
  return <ol className="li-trace">{rows.map((row,index)=><li key={index}>
    <span data-status={row.status}>{statusLabels[row.status]??row.status.replaceAll('_',' ')}</span>
    <span>{row.message}</span>
  </li>)}</ol>;
}

function ScoreList({scores,counters,timer,layers}:{scores:InteractionSnapshot['scoreboard'];counters:Record<string,number>;timer:number|null;layers:Layer[]}){
  if(!scores?.length&&!Object.keys(counters??{}).length&&!timer)return null;
  return <div className="li-results">
    {!!scores?.length&&<div><h4>Viewer scores</h4><ul>{scores.slice(0,8).map(row=><li key={row.actor}><span>{row.actor}</span><strong>{row.score}</strong></li>)}</ul></div>}
    {!!Object.keys(counters??{}).length&&<div><h4>Counters</h4><ul>{Object.entries(counters).map(([id,value])=><li key={id}><span>{layers.find(item=>item.id===id)?.label||id}</span><strong>{value}</strong></li>)}</ul></div>}
    {!!timer&&<div><h4>Countdown ends</h4><span>{new Date(timer).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit'})}</span></div>}
  </div>;
}

function RehearsalPanel({recipes,recipe,select,sample,setSample,preview,busy,run,layers}:{
  recipes:Recipe[];recipe:Recipe|null;select:(id:string)=>void;sample:Sample|null;setSample:(value:Sample)=>void;
  preview:Rehearsal|null;busy:boolean;run:()=>void;layers:Layer[];
}){
  const [portrait,setPortrait]=useState(false);
  const rehearsalUrl=preview?mediaUrl(preview.preview_url):'';
  if(!recipe||!sample)return <div className="li-empty"><FlaskConical size={28}/><p>Add or choose an interaction to start a rehearsal.</p></div>;
  const previewSource=rehearsalUrl?(rehearsalUrl+(portrait?(rehearsalUrl.includes('?')?'&':'?')+'format=portrait':'')):'';
  return <div className="li-rehearsal">
    <form className="li-form" onSubmit={event=>{event.preventDefault();run();}}>
      <div className="li-list-heading"><h3>Sample event</h3><span className="li-state">Private</span></div>
      <label>Interaction<select value={recipe.id} onChange={event=>select(event.target.value)}>
        {recipes.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}
      </select></label>
      <div className="li-fields">
        <label>Viewer display name<input maxLength={80} value={sample.actor} required onChange={event=>setSample({...sample,actor:event.target.value})}/></label>
        <label>Event<select value={sample.kind} onChange={event=>{
          const kind=event.target.value as Sample['kind'];
          setSample({...newSample(kind===recipe.trigger.kind?recipe.trigger:{kind}),actor:sample.actor});
        }}>
          {Object.entries(triggerNames).map(([kind,name])=><option value={kind} key={kind}>{name}</option>)}
        </select></label>
      </div>
      {sample.kind==='donation'&&<div className="li-fields">
        <label>Amount<input type="number" min={0} max={100000} step={.01} value={sample.amount??0} onChange={event=>setSample({...sample,amount:Number(event.target.value)})}/></label>
        <label>Currency<input value={sample.currency??'USD'} maxLength={3} onChange={event=>setSample({...sample,currency:event.target.value.toUpperCase()})}/></label>
      </div>}
      {(sample.kind==='chat'||sample.kind==='donation')&&<label>{sample.kind==='chat'?'Chat message':'Donation message'}<input maxLength={300}
        value={sample.text??''} onChange={event=>setSample({...sample,text:event.target.value})}/></label>}
      {sample.kind==='reward'&&<label>Reward ID<input maxLength={120} value={sample.reward_id??''} onChange={event=>setSample({...sample,reward_id:event.target.value})}/></label>}
      {sample.kind==='chat'&&<label>Viewer role<select value={sample.role??'viewer'} onChange={event=>setSample({...sample,role:event.target.value as Sample['role']})}>
        <option value="viewer">Viewer</option><option value="moderator">Moderator</option><option value="broadcaster">Broadcaster</option>
      </select></label>}
      {(['chat','donation','reward'] as Sample['kind'][]).includes(sample.kind)&&<label>Platform<select value={sample.platform??''}
        onChange={event=>setSample({...sample,platform:(event.target.value||undefined) as Sample['platform']})}>
        <option value="">Unspecified</option><option value="twitch">Twitch</option><option value="kick">Kick</option><option value="youtube">YouTube</option>
      </select></label>}
      <button type="submit" className="button primary" disabled={busy}><FlaskConical size={16}/>Run private rehearsal</button>
      <p>Sample events stay in this rehearsal. Launchpad and OBS actions appear in the trace.</p>
    </form>
    <section className="li-form" aria-label="Rehearsal outcome">
      <div className="li-list-heading"><h3>What your viewers would see</h3>
        {preview&&<div className="li-segment"><button type="button" className="button small" aria-pressed={!portrait} onClick={()=>setPortrait(false)}>Landscape</button>
          <button type="button" className="button small" aria-pressed={portrait} onClick={()=>setPortrait(true)}>Portrait</button></div>}
      </div>
      {previewSource?<div className="li-stage-bay"><div className="li-stage" data-portrait={portrait}>
        <iframe title="Private viewer event rehearsal" src={previewSource} key={previewSource}/>
      </div></div>:<div className="li-empty li-preview-empty"><FlaskConical size={24}/><p>Run a sample event to see the scene and action trace.</p></div>}
      {preview&&<>
        <h4>Action trace</h4>
        <TraceList rows={preview.trace}/>
        <ScoreList scores={preview.scoreboard} counters={preview.counters} timer={preview.timer_end_ms} layers={layers}/>
      </>}
    </section>
  </div>;
}
