'use client';

import {useEffect, useId, useState} from 'react';
import {ArrowUpRight, CheckCircle2, ClipboardCheck, Film, GalleryVertical, Vote} from 'lucide-react';
import {api} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {endpoint, type CuePlan, type ShowAction, type ShowSetup, type ShowSource} from './cue-cards-model';
import {QuickPollFields, choiceLimits, initialQuickPoll, pollDestinationLabel, pollForSubmit, pollQuestionLimit} from './launchpad-quick-poll';
import './cue-show-setup.css';

type BoardChoice = {id:string; name:string};
type Options = {boards:BoardChoice[]; items:string[]; media:string[]};
type Readiness = {messages:string[]; checklist:string[]; connected:boolean};

const problemText=(error:unknown)=>error instanceof Error?error.message:'Mymio could not complete that step.';

function SourcePicker({label,value,scenes,kind,onChange,nextScene,onNext}:{label:string;value:ShowSource|null;scenes:string[];kind:'media'|'items';onChange:(value:ShowSource|null)=>void;nextScene?:string|null;onNext?:(scene:string|null)=>void}){
  const [scene,setScene]=useState(value?.scene??'');
  const [result,setResult]=useState<{scene:string; names:string[]; error:string}|null>(null);
  const online=Boolean(scene&&scenes.includes(scene));
  useEffect(()=>{
    if(!online)return;
    const request=new AbortController();
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(6000)]);
    void api<Options>(`${endpoint}/show-options?scene=${encodeURIComponent(scene)}`,{signal,cache:'no-store'}).then(options=>{
      if(!request.signal.aborted)setResult({scene,names:options[kind],error:''});
    }).catch(error=>{if(!request.signal.aborted)setResult({scene,names:[],error:problemText(error)});});
    return ()=>request.abort();
  },[kind,online,scene]);
  const available=result?.scene===scene?result:null;
  const names=available?.names??[];
  return <fieldset className="cue-source-fields"><legend>{label}</legend>
    <label>Scene<select aria-label="Scene" value={scene} onChange={event=>{setScene(event.currentTarget.value);setResult(null);onChange(null);}}>
      <option value="">None</option>
      {scene&&!scenes.includes(scene)&&<option value={scene}>{scene} (unavailable)</option>}
      {scenes.map(name=><option key={name}>{name}</option>)}
    </select></label>
    {scene&&<label>Source<select aria-label="Source" value={value?.source??''} disabled={!online||!available} onChange={event=>onChange(event.currentTarget.value?{scene,source:event.currentTarget.value}:null)}>
      <option value="">{online&&!available?'Loading sources…':'Choose source'}</option>
      {value?.source&&!names.includes(value.source)&&<option value={value.source}>{value.source} (saved)</option>}
      {names.map(name=><option key={name}>{name}</option>)}
    </select></label>}
    {available?.error&&<small role="status">{available.error}</small>}
    {onNext&&value&&<label>After playback<select value={nextScene??''} onChange={event=>onNext(event.currentTarget.value||null)}>
      <option value="">Stay on current scene</option>
      {nextScene&&!scenes.includes(nextScene)&&<option value={nextScene}>{nextScene} (unavailable)</option>}
      {scenes.filter(name=>name!==value.scene).map(name=><option key={name}>{name}</option>)}
    </select></label>}
  </fieldset>;
}

export function preparedShowSetup(setup:ShowSetup):ShowSetup {
  const checklist=Array.from(new Set(setup.checklist.map(item=>item.trim()).filter(Boolean)));
  if(checklist.length>10||checklist.some(item=>item.length>140))throw new Error('Use up to ten checklist lines of 140 characters each.');
  const polls=setup.polls.map(pollForSubmit);
  for(const [index,poll] of polls.entries()){
    const {count,length}=choiceLimits(poll.target);
    if(!poll.title||poll.title.length>pollQuestionLimit(poll.target)||poll.choices.length<2||poll.choices.length>count||poll.choices.some(item=>item.length>length)||new Set(poll.choices.map(item=>item.toLowerCase())).size!==poll.choices.length||!Number.isInteger(poll.duration)||poll.duration<15||poll.duration>1800){
      throw new Error(`Check the question, distinct answers, and duration for poll ${index+1}.`);
    }
  }
  return {...setup,checklist,polls};
}

export function CueShowSetupFields({value,scenes,onChange}:{value:ShowSetup;scenes:string[];onChange:(value:ShowSetup)=>void}){
  const [open,setOpen]=useState(false);
  const [boards,setBoards]=useState<BoardChoice[]>([]);
  const [boardsError,setBoardsError]=useState('');
  useEffect(()=>{
    if(!open)return;
    const request=new AbortController();
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(6000)]);
    void api<Options>(`${endpoint}/show-options`,{signal,cache:'no-store'}).then(options=>{
      if(!request.signal.aborted){setBoards(options.boards);setBoardsError('');}
    }).catch(error=>{if(!request.signal.aborted)setBoardsError(problemText(error));});
    return ()=>request.abort();
  },[open]);
  return <details className="cue-show-setup-fields" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><GalleryVertical size={16} aria-hidden="true"/> Show setup</summary>
    <p>Save the OBS sources, Launchpad board, polls and checklist you reuse for this show.</p>
    <div className="cue-show-sources">
      <SourcePicker label="Intro video" kind="media" value={value.intro} scenes={scenes} onChange={intro=>onChange({...value,intro,intro_next_scene:intro&&value.intro_next_scene!==intro.scene?value.intro_next_scene:null})}
        nextScene={value.intro_next_scene} onNext={intro_next_scene=>onChange({...value,intro_next_scene})}/>
      <SourcePicker label="Outro video" kind="media" value={value.outro} scenes={scenes} onChange={outro=>onChange({...value,outro,outro_next_scene:outro&&value.outro_next_scene!==outro.scene?value.outro_next_scene:null})}
        nextScene={value.outro_next_scene} onNext={outro_next_scene=>onChange({...value,outro_next_scene})}/>
      <SourcePicker label="Name graphic" kind="items" value={value.name_graphic} scenes={scenes} onChange={name_graphic=>onChange({...value,name_graphic})}/>
    </div>
    <label>Launchpad board<select value={value.board_id??''} onChange={event=>onChange({...value,board_id:event.currentTarget.value||null})}>
      <option value="">None</option>
      {value.board_id&&!boards.some(board=>board.id===value.board_id)&&<option value={value.board_id}>Saved board ({value.board_id})</option>}
      {boards.map(board=><option key={board.id} value={board.id}>{board.name}</option>)}
    </select></label>
    {boardsError&&<small role="status">{boardsError}</small>}
    <label className="cue-check"><input type="checkbox" checked={value.switch_scenes} onChange={event=>onChange({...value,switch_scenes:event.currentTarget.checked})}/> Preselect automatic scene changes for new shows</label>
    <label>Recording checklist <small>One item per line</small><textarea rows={4} maxLength={1410} value={value.checklist.join('\n')} placeholder={'Check guest audio\nMake a short OBS recording\nListen to the alert sound'} onChange={event=>onChange({...value,checklist:event.currentTarget.value.split('\n')})}/></label>
    <section className="cue-show-polls" aria-label="Saved polls">
      <div className="cue-inline-head"><h3>Saved polls</h3><button type="button" className="button small" disabled={value.polls.length>=8} onClick={()=>onChange({...value,polls:[...value.polls,{...initialQuickPoll,choices:[...initialQuickPoll.choices]}]})}>Add poll</button></div>
      {value.polls.map((poll,index)=><details key={index} open>
        <summary>{poll.title||`Poll ${index+1}`}</summary>
        <QuickPollFields value={poll} onChange={next=>onChange({...value,polls:value.polls.map((item,slot)=>slot===index?next:item)})}/>
        <button type="button" className="text-button" onClick={()=>onChange({...value,polls:value.polls.filter((_,slot)=>slot!==index)})}>Remove poll</button>
      </details>)}
    </section>
  </details>;
}

export function CueShowReadiness({plan,available=true}:{plan:CuePlan;available?:boolean}){
  const heading=useId();
  const [result,setResult]=useState<Readiness|null>(null);
  const [done,setDone]=useState<number[]>([]);
  const [problem,setProblem]=useState('');
  const [checking,setChecking]=useState(false);
  const checklist=plan.setup?.checklist??[];
  async function check(){
    if(!plan.id||checking)return;
    setChecking(true);setProblem('');
    try{setResult(await api<Readiness>(`${endpoint}/plans/${encodeURIComponent(plan.id)}/readiness`,{signal:AbortSignal.timeout(10000),cache:'no-store'}));}
    catch(error){setResult(null);setProblem(problemText(error));}
    finally{setChecking(false);}
  }
  return <section className="cue-panel cue-show-readiness" aria-labelledby={heading}>
    <div className="cue-inline-head"><h2 id={heading}><ClipboardCheck size={17} aria-hidden="true"/> Show setup</h2>
      <button className="button small" type="button" disabled={!available||checking} onClick={()=>void check()}>{checking?'Checking setup…':'Check setup'}</button></div>
    {checklist.length>0&&<fieldset><legend>Before you go live</legend>{checklist.map((item,index)=><label key={item} className="cue-check"><input type="checkbox" checked={done.includes(index)} onChange={event=>{const checked=event.currentTarget.checked;setDone(previous=>checked?[...previous,index]:previous.filter(value=>value!==index));}}/>{item}</label>)}</fieldset>}
    {problem&&<p className="cue-error" role="alert">{problem}</p>}
    {result&&<div role="status">{result.messages.length>0?<ul>{result.messages.map(item=><li key={item}>{item}</li>)}</ul>:<p><CheckCircle2 size={16} aria-hidden="true"/> {result.connected?'Saved scenes and sources are available in OBS.':'No saved OBS resources need checking.'}</p>}</div>}
    <div className="cue-row"><a className="text-button" href={appUrl('live','/sandbox/?tab=rehearsal')}>Rehearse in Greenroom</a>
      {plan.setup?.board_id&&<a className="button small" href={appUrl('live',`/launchpad/board/?board=${encodeURIComponent(plan.setup.board_id)}`)} target="_blank" rel="noopener">Open saved Launchpad board <ArrowUpRight size={15} aria-hidden="true"/></a>}
    </div>
  </section>;
}

export function CueShowControls({setup,busy,onAction}:{setup:ShowSetup;busy:boolean;onAction:(action:ShowAction,pollIndex?:number)=>Promise<void>}){
  const [confirmation,setConfirmation]=useState<number|null>(null);
  if(!setup.intro&&!setup.outro&&!setup.name_graphic&&!setup.polls.length&&!setup.board_id)return null;
  return <details className="cue-details cue-show-controls-extra"><summary>Saved show controls</summary>
    <div className="cue-row">
      {setup.intro&&<button className="button small" type="button" disabled={busy} title={setup.intro.scene} onClick={()=>void onAction('intro')}><Film size={15} aria-hidden="true"/> Play intro</button>}
      {setup.outro&&<button className="button small" type="button" disabled={busy} title={setup.outro.scene} onClick={()=>void onAction('outro')}><Film size={15} aria-hidden="true"/> Play outro</button>}
      {setup.name_graphic&&<><button className="button small" type="button" disabled={busy} onClick={()=>void onAction('show_graphic')}>Show name graphic</button><button className="button small" type="button" disabled={busy} onClick={()=>void onAction('hide_graphic')}>Hide graphic</button></>}
      {setup.board_id&&<a className="button small" href={appUrl('live',`/launchpad/board/?board=${encodeURIComponent(setup.board_id)}`)} target="_blank" rel="noopener">Open Launchpad <ArrowUpRight size={15} aria-hidden="true"/></a>}
    </div>
    {setup.polls.length>0&&<ul className="cue-saved-polls">{setup.polls.map((poll,index)=><li key={index}>
      <div><strong>{poll.title}</strong><small>{pollDestinationLabel(poll)}</small></div>
      {confirmation===index?<div className="cue-row"><button className="button small" type="button" onClick={()=>setConfirmation(null)}>Cancel</button><button className="button primary small" type="button" disabled={busy} onClick={async()=>{setConfirmation(null);await onAction('poll',index);}}>Start poll</button></div>:<button className="button small" type="button" disabled={busy} onClick={()=>setConfirmation(index)}><Vote size={15} aria-hidden="true"/> Use poll</button>}
    </li>)}</ul>}
  </details>;
}
