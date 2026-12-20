'use client';

import {Suspense, useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode} from 'react';
import {useSearchParams} from 'next/navigation';
import {ArrowLeft, ArrowRight, Clapperboard, Clock3, ExternalLink, Monitor, Pencil, Play, Plus, RefreshCw} from 'lucide-react';
import {api} from '@/lib/api';
import {activeShowSelection, showSetupChanged} from '@/lib/show-setup-selection';
import {pollWhileVisible} from '@/lib/visible-polling';
import Link from './app-link';
import {CuePlanEditor, CuePlanStarters} from './cue-plan-editor';
import {CueQuestions} from './cue-card-questions';
import {CueShowControls, CueShowReadiness} from './cue-show-setup';
import {CueTeleprompter, TeleprompterLink} from './cue-teleprompter';
import {ShowTimeline} from './show-timeline';
import {ObsProductionPanel} from './obs-production';
import {InstantReplay,ShowPacks} from './production-show-tools';
import {ProductionShowMe} from './production-show-me';
import {ShowSnapshots} from './production-capture-tools';
import {SceneKits} from './production-scene-kits';
import {CuePlaylistPanel} from './production-media';
import {BackstageProducer} from './episode-producer';
import {cueCommand, deleteCuePlan, endpoint, timeText, type CuePlan, type CueRun, type CueSnapshot, type RunAction, type ShowAction} from './cue-cards-model';
import './cue-cards.css';

type Update = (revision:number,signal:AbortSignal)=>Promise<CueSnapshot>;
const message = (error:unknown) => error instanceof Error ? error.message : 'Cue Cards could not complete that action.';
const planPreference='mymio:cue-cards:plan:v1';

function CueCardsOpening() {
  return <p className="cue-field-note" role="status">Opening Cue Cards…</p>;
}

export function CueCardsRoute({children}:{children:ReactNode}) {
  return <Suspense fallback={<CueCardsOpening/>}><CueCardsView>{children}</CueCardsView></Suspense>;
}

function CueCardsView({children}:{children:ReactNode}){
  const view=useSearchParams().get('view');
  if(view==='teleprompter')return <main><CueCards teleprompter/></main>;
  return view==='panel'?<main className="cue-cards-popup"><CueCards popup/></main>:children;
}

function CueTimer({seconds,startedAt,serverTime,received}: {seconds:number; startedAt:string; serverTime:string; received:number}) {
  const [now,setNow]=useState(()=>Date.now());
  useEffect(()=>{
    const timer=window.setInterval(()=>setNow(Date.now()),250);
    return ()=>window.clearInterval(timer);
  },[]);
  const position=(Date.parse(serverTime)-Date.parse(startedAt)+Math.max(0,now-received))/1000;
  const remaining=Math.max(0,seconds-Math.floor(Number.isFinite(position)?position:0));
  return <div className="cue-timer" data-ended={remaining===0}>
    <Clock3 size={18} aria-hidden="true"/><span role="timer" aria-label={remaining?'Time remaining':'Time target reached'}>{timeText(remaining)}</span>
    <small>{remaining?'remaining':'Time target reached'}</small>
  </div>;
}

function PopupLink() {
  function pop(event:MouseEvent<HTMLAnchorElement>){
    if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
    const panel=window.open(event.currentTarget.href,'mymio-cue-cards','popup,width=460,height=690');
    if(panel){event.preventDefault();panel.focus();}
  }
  return <a href="?view=panel" target="mymio-cue-cards" onClick={pop} className="button"><ExternalLink size={16} aria-hidden="true"/> Open producer panel</a>;
}

function Presenter({plan,run,received,serverTime,obsConnected,busy,online,popup,onRun}: {
  plan:CuePlan; run:CueRun; received:number; serverTime:string; obsConnected:boolean; busy:boolean;
  online:boolean; popup:boolean; onRun:(action:RunAction,value?:boolean)=>Promise<void>;
}){
  const [confirm,setConfirm]=useState<'restart'|'end'|null>(null);
  const [savingScenePreference,setSavingScenePreference]=useState<boolean|null>(null);
  const slot=plan.cues.findIndex(cue=>cue.id===run.cue_id);
  const current=plan.cues[slot];
  const next=plan.cues[slot+1];
  const disabled=!online||busy;
  if(!current)return <p className="cue-error" role="status">The current segment is unavailable. Reconnect to reload the show.</p>;
  return <section className="cue-panel cue-presenter" aria-labelledby="cue-current-heading">
    <div className="cue-inline-head cue-current-meta"><span>Segment {slot+1} of {plan.cues.length}</span>
      {current.seconds!==null&&<CueTimer seconds={current.seconds} startedAt={run.started_at} received={received} serverTime={serverTime}/>}
    </div>
    <h2 id="cue-current-heading">{current.title}</h2>
    {current.notes.trim()&&<p className="cue-notes">{current.notes}</p>}
    <div className="cue-up-next"><span>Up next</span><strong>{next?.title??'End of the show'}</strong></div>
    <div className="cue-row cue-show-controls">
      <button className="button" type="button" disabled={disabled||slot<=0} onClick={()=>onRun('previous')}><ArrowLeft size={16} aria-hidden="true"/> Previous cue</button>
      <button className="button primary" type="button" disabled={disabled} onClick={()=>next?onRun('next'):setConfirm('end')}>{next?'Next cue':'Finish show'}<ArrowRight size={16} aria-hidden="true"/></button>
    </div>
    {run.scene_result&&<p className={`cue-scene-notice${run.scene_result.status==='failed'?' cue-error':''}`} role={run.scene_result.status==='failed'?'alert':'status'}><Monitor size={16} aria-hidden="true"/>{run.scene_result.message}{run.scene_result.status==='failed'&&run.scene_switching&&<button type="button" className="text-button" disabled={disabled||!obsConnected} onClick={()=>onRun('retry_scene')}>Retry scene</button>}</p>}
    {confirm&&<div className="cue-confirm" role="status"><p>{confirm==='end'?'Finish the current show?':'Restart from the first cue?'}</p><button className="button small" type="button" onClick={()=>setConfirm(null)}>Keep going</button><button className="button small" type="button" disabled={disabled} onClick={()=>{onRun(confirm);setConfirm(null);}}>{confirm==='end'?'Finish show':'Restart show'}</button></div>}
    <details className="cue-details cue-run-options"><summary>Show controls</summary>
      <div className="cue-row">
        {current.seconds!==null&&<button type="button" className="button small" disabled={disabled} onClick={()=>onRun('reset_timer')}>Reset timer</button>}
        <button type="button" className="button small" disabled={disabled} onClick={()=>setConfirm('restart')}>Restart show</button>
        <button type="button" className="button small" disabled={disabled} onClick={()=>setConfirm('end')}>End show</button>
      </div>
      {!popup&&<label className="cue-check"><input type="checkbox" checked={savingScenePreference??run.scene_switching} disabled={disabled||savingScenePreference!==null||!obsConnected&&!run.scene_switching} onChange={async event=>{
        const enabled=event.currentTarget.checked;
        setSavingScenePreference(enabled);
        try{await onRun('set_scene_switching',enabled);}finally{setSavingScenePreference(null);}
      }}/> Switch OBS scenes as cues change</label>}
      {!popup&&current.scene&&<p>Scene for this segment: {current.scene}</p>}
      {!popup&&<p>On Launchpad, find <strong>Next cue</strong> in the <strong>Stream tools</strong> presets.</p>}
    </details>
  </section>;
}

function Agenda({plan,run}: {plan:CuePlan; run:CueRun|null}) {
  if(!plan.cues.length)return null;
  return <details className="cue-panel cue-agenda"><summary>Show rundown <span>{plan.cues.length} {plan.cues.length===1?'segment':'segments'}</span></summary>
    <ol>{plan.cues.map((cue,index)=><li key={cue.id??index} aria-current={run?.cue_id&&cue.id===run.cue_id?'step':undefined}>
      <span className="cue-segment-index">{index+1}</span><strong>{cue.title}</strong><small>{cue.seconds?timeText(cue.seconds):''}</small>
    </li>)}</ol>
  </details>;
}

export function CueCards({popup=false,teleprompter=false}:{popup?:boolean;teleprompter?:boolean}){
  const [snapshot,setSnapshot]=useState<CueSnapshot|null>(null);
  const snapshotRef=useRef<CueSnapshot|null>(null);
  const [received,setReceived]=useState(0);
  const [pending,setPending]=useState('');
  const [offline,setOffline]=useState(false);
  const [problem,setProblem]=useState('');
  const [notice,setNotice]=useState('');
  const [selected,setSelected]=useState<string|null>(null);
  const [editor,setEditor]=useState<CuePlan|null>(null);
  const [starter,setStarter]=useState(false);
  const [deleting,setDeleting]=useState(false);
  const [switchScenes,setSwitchScenes]=useState<boolean|null>(null);
  const busy=useRef(false);
  const read=useRef<AbortController|null>(null);
  const mounted=useRef(false);

  const accept=useCallback((value:CueSnapshot)=>{
    snapshotRef.current=value;
    setSnapshot(value);
    setReceived(Date.now());
    setOffline(false);
  },[]);

  const refresh=useCallback(async()=>{
    if(busy.current||read.current)return;
    const request=new AbortController();
    read.current=request;
    try{
      const value=await api<CueSnapshot>(endpoint,{signal:AbortSignal.any([request.signal,AbortSignal.timeout(5000)]),cache:'no-store'});
      if(!request.signal.aborted)accept(value);
    }catch{
      if(!request.signal.aborted)setOffline(true);
    }finally{
      if(read.current===request)read.current=null;
    }
  },[accept]);

  useEffect(()=>{
    mounted.current=true;
    const stop=pollWhileVisible(()=>void refresh(),2000);
    return ()=>{mounted.current=false;read.current?.abort();read.current=null;stop();};
  },[refresh]);

  useEffect(()=>{
    if(popup||teleprompter)return;
    const linked=new URLSearchParams(window.location.search).get('plan');
    if(linked&&/^[a-f0-9]{32}$/.test(linked)){setSelected(linked);return;}
    try{setSelected(localStorage.getItem(planPreference));}catch{}
    const scope=new AbortController();
    function useShowPlan(){
      void activeShowSelection(scope.signal).then(value=>{
        if(!scope.signal.aborted&&value.cue_plan)setSelected(value.cue_plan);
      }).catch(()=>{});
    }
    useShowPlan();
    window.addEventListener(showSetupChanged,useShowPlan);
    return ()=>{scope.abort();window.removeEventListener(showSetupChanged,useShowPlan);};
  },[popup,teleprompter]);

  async function update(label:string,operation:Update){
    if(busy.current||offline||!snapshotRef.current)return null;
    read.current?.abort();
    read.current=null;
    busy.current=true;
    setPending(label);
    setProblem('');
    setNotice('');
    let reconcile=false;
    try{
      const timeout=AbortSignal.timeout(15000);
      const value=await operation(snapshotRef.current.revision,timeout);
      if(mounted.current)accept(value);
      return value;
    }catch(error){
      reconcile=true;
      if(mounted.current)setProblem(error instanceof Error&&error.name==='TimeoutError'?'Mymio has not confirmed the change yet. Check the refreshed show before trying again.':message(error));
      return null;
    }finally{
      busy.current=false;
      if(mounted.current){setPending('');if(reconcile)void refresh();}
    }
  }

  const run=snapshot?.run??null;
  const plans=snapshot?.plans??[];
  const plan=plans.find(plan=>plan.id===(run?.plan_id??selected))??plans[0];
  const available=Boolean(snapshot&&!offline&&!pending);
  const sceneAvailable=Boolean(snapshot?.obs.connected&&plan?.cues.some(cue=>cue.scene));
  const sceneSwitching=switchScenes??plan?.setup?.switch_scenes??false;
  const planChanged=Boolean(editor?.id&&JSON.stringify(plans.find(item=>item.id===editor.id))!==JSON.stringify(editor));

  function choosePlan(id:string|null){
    setSelected(id);setSwitchScenes(null);setDeleting(false);
    try{if(id)localStorage.setItem(planPreference,id);else localStorage.removeItem(planPreference);}catch{}
  }

  async function changeRun(action:RunAction,requestedSceneSwitching?:boolean){
    const value=await update(action,(revision,signal)=>cueCommand('/run',{
      revision,action,...(action==='start'?{plan_id:plan?.id,scene_switching:sceneAvailable&&sceneSwitching}:{}),
      ...(action==='set_scene_switching'?{scene_switching:requestedSceneSwitching}:{}),
    },signal));
    if(value&&action==='end'){
      choosePlan(plan?.id??null);
      setNotice('Show finished.');
    }
  }

  async function savePlan(draft:CuePlan){
    const value=await update('saving',(revision,signal)=>cueCommand('/plans',{revision,...draft},signal));
    if(value){choosePlan(value.saved_plan_id??draft.id??null);setEditor(null);setNotice('Show plan saved.');}
  }

  async function showAction(action:ShowAction,pollIndex?:number){
    const value=await update('show-action',(revision,signal)=>cueCommand('/show-action',{
      revision,action,...(pollIndex===undefined?{}:{poll_index:pollIndex}),
    },signal));
    if(value?.show_message)setNotice(value.show_message);
  }

  async function removePlan(){
    if(!plan?.id)return;
    const value=await update('deleting',(revision,signal)=>deleteCuePlan(plan.id!,revision,signal));
    if(value){choosePlan(null);setNotice('Show plan removed.');}
  }

  function openEditor(plan:CuePlan){setProblem('');setStarter(false);setEditor(plan);}

  if(teleprompter){
    const slot=plan?.cues.findIndex(cue=>run?.cue_id===cue.id)??-1;
    return <><CueTeleprompter cue={plan?.cues[slot]} planId={run?.plan_id} slot={slot} total={plan?.cues.length??0} offline={offline} busy={Boolean(pending)} onRun={changeRun}/>
      {problem&&<p className="cue-error cue-prompt-feedback" role="alert">{problem}</p>}</>;
  }

  return <div className="cue-cards-workspace" data-cue-cards-running={Boolean(run)} data-presentation={popup?'panel':'workspace'}>
    <header className="cue-cards-header"><div><h1 id="cue-cards-heading">Cue Cards</h1>{!popup&&<p>Follow your show plan and keep talking points and viewer questions in one private workspace.</p>}</div>
      {popup?<a className="text-button" href="?" target="_blank" rel="noopener">Open workspace</a>:<div className="cue-row"><ProductionShowMe/><TeleprompterLink/><PopupLink/></div>}
    </header>
    {offline?<div className="cue-offline" role="status"><div><strong>Cue Cards is disconnected</strong><p>{snapshot?'Showing the last known show. Reconnect before making changes.':'Start Mymio on this computer to load your show plans.'}</p></div><button className="button" type="button" onClick={()=>void refresh()}><RefreshCw size={16} aria-hidden="true"/> Reconnect</button></div>:!snapshot?<CueCardsOpening/>:null}
    {problem&&!editor&&<p className="cue-error cue-feedback" role="alert">{problem}</p>}
    {notice&&<p className="cue-field-note cue-feedback" role="status">{notice}</p>}
    {snapshot&&<div className="cue-workspace-grid">
      <div className="cue-working-column">
        {run&&plan?<Presenter plan={plan} run={run} received={received} serverTime={snapshot.server_time} obsConnected={snapshot.obs.connected} busy={Boolean(pending)} online={!offline} popup={popup} onRun={changeRun}/>:
          popup?<section className="cue-panel cue-empty"><Clapperboard size={24} aria-hidden="true"/><h2>Ready for the next show</h2><p>Start a show in the Cue Cards workspace. This panel follows the active cue.</p></section>:
          <section className="cue-panel cue-setup" aria-labelledby="cue-plan-heading">
            <div className="cue-inline-head"><h2 id="cue-plan-heading">{plan?'Show plan':'Your first show plan'}</h2>
              {plan&&<button className="button small" type="button" disabled={!available||plans.length>=30} onClick={()=>{setProblem('');setStarter(true);}}><Plus size={16} aria-hidden="true"/> New plan</button>}
            </div>
            {plan?<>
              <div className="cue-row cue-plan-pick"><label>Choose a plan<select value={plan.id} disabled={!available} onChange={event=>choosePlan(event.currentTarget.value)}>{plans.map(entry=><option value={entry.id} key={entry.id}>{entry.title}</option>)}</select></label>
                <button className="button" type="button" disabled={!available} onClick={()=>openEditor(plan)}><Pencil size={16} aria-hidden="true"/> Edit plan</button>
              </div>
              <label className="cue-check"><input type="checkbox" checked={sceneSwitching&&sceneAvailable} disabled={!available||!sceneAvailable} onChange={event=>setSwitchScenes(event.currentTarget.checked)}/> Switch OBS scenes as cues change</label>
              {plan.cues.some(cue=>cue.scene)&&!snapshot.obs.connected&&<p className="cue-field-note">Connect OBS in <Link href="/streamer/?tab=connections#obs-connection-settings">Streamer</Link> to enable scene changes.</p>}
              <div className="cue-row cue-start-actions"><button className="button primary" type="button" disabled={!available} onClick={()=>void changeRun('start')}><Play size={16} aria-hidden="true"/> {pending==='start'?'Starting show…':'Start show'}</button>
                <button className="text-button" type="button" disabled={!available} onClick={()=>setDeleting(!deleting)}>Manage plan</button></div>
              {deleting&&<div className="cue-confirm"><p>Delete “{plan.title}”?</p><button className="button small" type="button" disabled={!available} onClick={()=>setDeleting(false)}>Keep plan</button><button className="button small" type="button" disabled={!available} onClick={()=>void removePlan()}>Delete plan</button></div>}
            </>:<><p>Start with a plan for gameplay, an interview or a community night. You can change any of the segments.</p><button className="button primary" type="button" disabled={!available} onClick={()=>setStarter(true)}><Plus size={16} aria-hidden="true"/> Create a show plan</button></>}
          </section>}
        {run&&plan?.setup&&<CueShowControls setup={plan.setup} busy={!available} onAction={showAction}/>}
        {!popup&&plan?.id&&<BackstageProducer key={`backstage-${plan.id}`} plan={plan} locked={offline} running={Boolean(run)}/>}
        {!popup&&<><CuePlaylistPanel online={!offline}/><ObsProductionPanel locked={offline}/><InstantReplay/><SceneKits/><ShowPacks planId={plan?.id} onImported={id=>{choosePlan(id);void refresh();}}/><ShowSnapshots/></>}
        {!popup&&!run&&plan?.id&&<CueShowReadiness key={plan.id} plan={plan} available={available}/>}
        {!popup&&plan&&<Agenda plan={plan} run={run}/>}
        {!popup&&<ShowTimeline title={plan?.title}/>}
      </div>
      <CueQuestions questions={snapshot.questions} busy={Boolean(pending)} canChange={!offline} popup={popup} moderatorPins={snapshot.moderator_pins}
        problem={problem} onPreference={async enabled=>Boolean(await update('preference',(revision,signal)=>cueCommand('/preferences',{revision,moderator_pins:enabled},signal)))}
        change={async(action,value)=>Boolean(await update('question',(revision,signal)=>cueCommand('/questions',{revision,action,...(action==='add'?{text:value}:{id:value})},signal)))}/>
    </div>}
    {starter&&<CuePlanStarters onChoose={openEditor} onClose={()=>setStarter(false)}/>}
    {editor&&snapshot&&<CuePlanEditor initial={editor} changed={planChanged} scenes={snapshot.obs.scenes} saving={pending==='saving'} error={problem} onSave={plan=>void savePlan(plan)} onClose={()=>{setEditor(null);setProblem('');}}/>}
  </div>;
}
