'use client';

import {useEffect,useRef,useState} from 'react';
import type {Job} from '@/lib/api';
import type {PersonaQuestion} from '@/lib/live-chat';
import {pollWhileVisible} from '@/lib/visible-polling';
import {personaAssistanceApi as api,questionnaireProblem,questionnaireRequestId,speakingGuideKey,
  type PersonaAssistanceStatus,type PersonaDraft,type SpeakingGuide,type SpeakingGuideChoice} from '@/lib/persona-questionnaire';

type Receipt={requestId:string;jobId?:string;fingerprint:string};
type Props={draft:PersonaDraft;editorId:string;fingerprint:string;questions:PersonaQuestion[];hasAnswers:boolean;
  online:boolean;disabled:boolean;runtimeInstallable:boolean;saved?:SpeakingGuide;savedMatches:boolean;
  choice:SpeakingGuideChoice|null;onChoose:(choice:SpeakingGuideChoice|null)=>void};
type GuideStatus=PersonaAssistanceStatus&{requested_model_id?:string;requested_model_name?:string;requested_model_downloadable?:boolean;fallback_used?:boolean};
const endpoint='/api/chat/persona-assistance/speaking-guide';
const active=(j:Job|null)=>!!j&&['queued','running','cancelling'].includes(j.status);
const sections={voice:'Voice and tone',perspective:'Point of view',reply_habits:'Reply habits',boundaries:'Boundaries'} as const;

function readReceipt(key:string):Receipt|null{
  try{
    const raw=sessionStorage.getItem(key);
    if(!raw||raw.length>48000)return null;
    const r=JSON.parse(raw);
    return r&&/^[a-f0-9]{32}$/.test(r.requestId)&&typeof r.fingerprint==='string'&&
      (!r.jobId||typeof r.jobId==='string'&&/^[\w-]{1,80}$/.test(r.jobId))?r:null;
  }catch{return null;}
}

function readGuide(job:Job|null):SpeakingGuide|null{
  if(job?.status!=='complete'||job.kind!=='persona:guide')return null;
  const guide=job.result?.guide as Partial<SpeakingGuide>|undefined;
  if(!guide||!Object.keys(sections).every(key=>typeof guide[key as keyof typeof sections]==='string')||
    !Object.keys(sections).some(key=>guide[key as keyof typeof sections]?.trim())||!Array.isArray(guide.question_ids)||
    !guide.question_ids.length||!guide.question_ids.every(id=>typeof id==='string'))return null;
  return guide as SpeakingGuide;
}

export function PersonaSpeakingGuide({draft,editorId,fingerprint,questions,hasAnswers,online,disabled,runtimeInstallable,saved,savedMatches,choice,onChoose}:Props){
  const key=speakingGuideKey(editorId);
  const [open,setOpen]=useState(false),[receipt,setReceipt]=useState<Receipt|null>(()=>readReceipt(key));
  const [checkedStatus,setCheckedStatus]=useState<{language:string;value:GuideStatus}|null>(null),[refresh,setRefresh]=useState(0);
  const language=draft.language;
  const status=checkedStatus?.language===language?checkedStatus.value:null;
  const [job,setJob]=useState<Job|null>(null),[setup,setSetup]=useState<Job|null>(null);
  const [busy,setBusy]=useState(''),[error,setError]=useState('');
  const mounted=useRef(false),working=useRef(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const remember=(r:Receipt|null)=>{
    setReceipt(r);
    try{if(r)sessionStorage.setItem(key,JSON.stringify(r));else sessionStorage.removeItem(key);}catch{/* The open editor retains the request. */}
  };
  useEffect(()=>{
    if(!open||!online)return;
    const request=new AbortController();
    setCheckedStatus(null);
    void api<GuideStatus>(`${endpoint}/status?language=${encodeURIComponent(language)}`,{signal:request.signal})
      .then(value=>{if(!request.signal.aborted)setCheckedStatus({language,value});})
      .catch(failure=>{if(!request.signal.aborted)setError(questionnaireProblem(failure));});
    return()=>request.abort();
  },[open,online,refresh,language]);

  // A returned job can be reopened after leaving the editor. An interrupted
  // POST can only be repeated explicitly, using its original request ID.
  const setupId=active(setup)?setup!.id:undefined;
  const guideId=receipt?.jobId&&(!job||active(job))?receipt.jobId:undefined;
  useEffect(()=>{
    const id=setupId||guideId;
    if(!open||!online||!id)return;
    const request=new AbortController();let reading=false;
    const stop=pollWhileVisible(()=>{
      if(reading)return;reading=true;
      void api<Job>(`/api/jobs/${encodeURIComponent(id)}`,{signal:request.signal}).then(value=>{
        if(request.signal.aborted)return;
        setError('');
        if(setupId)setSetup(value);else setJob(value);
        if(!active(value))setRefresh(n=>n+1);
      }).catch(failure=>{
        if(request.signal.aborted)return;
        if([404,410].includes(failure?.status)){
          if(setupId)setSetup(null);else remember(null);
          setError('This task has expired. You can check the model and start a new task.');
        }else setError(questionnaireProblem(failure));
      }).finally(()=>{reading=false;});
    },1200);
    return()=>{stop();request.abort();};
  },[open,online,setupId,guideId]);

  const fresh=receipt?.fingerprint===fingerprint,guide=readGuide(job);
  const selected=choice?.fingerprint===fingerprint?choice:null;
  const usingResult=Boolean(selected?.jobId&&selected.jobId===job?.id);
  const removing=selected?.jobId===null;
  const locked=disabled||!!busy||active(job)||active(setup)||Boolean(guideId&&!job);
  async function findTask(){
    if(!receipt||working.current)return;
    working.current=true;setBusy('lookup');setError('');
    try{
      const jobs=await api<Job[]>('/api/jobs');
      if(!mounted.current)return;
      const found=jobs.find(item=>item.kind==='persona:guide'&&item.request_id===receipt.requestId);
      if(found){remember({...receipt,jobId:found.id});setJob(found);}
      else setError(fresh?'No task is recorded yet. Retry speaking guide to reuse the same request.':'No task was found for the earlier questionnaire.');
    }catch(failure){if(mounted.current)setError(questionnaireProblem(failure));}
    finally{working.current=false;if(mounted.current)setBusy('');}
  }
  async function act(action:'generate'|'setup'|'stop',path:string){
    if(working.current)return;
    working.current=true;setBusy(action);setError('');
    try{
      let body:string|undefined;
      if(action==='generate'){
        const attempt=fresh&&receipt&&!receipt.jobId?receipt:{fingerprint,requestId:questionnaireRequestId()};
        remember(attempt);setJob(null);
        body=JSON.stringify({...draft,name:draft.name.trim(),request_id:attempt.requestId});
        const next=await api<Job>(path,{method:'POST',body});
        if(mounted.current){remember({...attempt,jobId:next.id});setJob(next);}
      }else{
        const next=await api<Job>(path,{method:'POST'});
        if(mounted.current){
          if(action==='stop')setJob(next);else setSetup(next);
          if(!active(next))setRefresh(n=>n+1);
        }
      }
    }catch(failure){if(mounted.current){
      const code=(failure as {status?:number})?.status;
      if(action==='generate'&&code&&code<500)remember(null);
      setError(questionnaireProblem(failure));
    }}finally{working.current=false;if(mounted.current)setBusy('');}
  }
  const displayed=guide??(savedMatches&&!removing?saved:undefined);
  const download=status?.fallback_used&&status.requested_model_downloadable&&status.requested_model_id&&status.requested_model_name
    ?{id:status.requested_model_id,name:status.requested_model_name}
    :status&&!status.model_ready&&status.downloadable?{id:status.model_id,name:status.model_name}:null;
  return <details className="live-persona-character persona-speaking-guide" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>{saved||selected?.jobId?'Speaking guide':'Create speaking guide'}</summary>
    <div className="persona-speaking-guide-body">
      <p>The local model turns your answers into a guide for how this persona replies. You can save the questionnaire on its own.</p>
      {saved&&!savedMatches&&<p role="status">Saving these edited answers will retire the previous guide.</p>}
      {removing&&<p role="status">The saved guide will be removed when you save the persona.</p>}
      {selected?.jobId&&<p role="status">Guide selected. Save AI persona to use it in replies.</p>}
      {((guide&&!fresh)||(choice?.jobId&&!selected))&&<p className="notice" role="status">The questionnaire has changed. Generate a new guide for these answers.</p>}
      {displayed&&<section aria-label={guide?'Review speaking guide':'Saved speaking guide'}>
        <h3>{guide?'Review speaking guide':'Saved speaking guide'}</h3>
        <dl>{(Object.keys(sections) as (keyof typeof sections)[]).filter(k=>displayed[k]).map(k=><div key={k}><dt>{sections[k]}</dt><dd>{displayed[k]}</dd></div>)}</dl>
        <details><summary>Answers used ({displayed.question_ids.length})</summary><ul>{displayed.question_ids.map(id=><li key={id}>
          <strong>{questions.find(q=>q.id===id)?.text??id}</strong>
          {(guide?fresh:savedMatches)&&<p lang={draft.answer_languages[id]||draft.language}>{draft.answers[id]}</p>}
        </li>)}</ul></details>
        {guide&&fresh&&!usingResult&&<button type="button" className="button primary" disabled={!online||disabled} onClick={()=>{if(job)onChoose({fingerprint,jobId:job.id});}}>Use this guide</button>}
      </section>}
      {(saved&&savedMatches||selected?.jobId)&&<button type="button" className="text-button" disabled={disabled} onClick={()=>onChoose(selected?null:{fingerprint,jobId:null})}>{removing?'Keep saved guide':selected?.jobId?'Undo guide selection':'Remove saved guide'}</button>}
      {error&&<p className="notice error-text" role="alert">{error}</p>}
      {(job||setup)&&<div role="status">{[setup,job].filter((j):j is Job=>!!j).map(j=><div key={j.id}>{j.message}{active(j)&&<progress max={100} value={j.progress??undefined} aria-label={j.kind==='persona:guide'?'Speaking guide progress':'Model setup progress'}/>}</div>)}</div>}
      {receipt&&!receipt.jobId&&!busy&&<button type="button" className="text-button" disabled={!online||disabled} onClick={()=>void findTask()}>Check guide task status</button>}
      {job?.status==='complete'&&!guide&&<p role="alert">The model returned an unreadable guide. Generate again to review a new one.</p>}
      {!status&&!error&&<small role="status">{online?'Checking the local model…':'Reconnect to Mymio to create a guide.'}</small>}
      {status&&<><small>{status.model_name} · {status.model_ready?'Downloaded':`Download needed${status.size_bytes?` (${(status.size_bytes/1e9).toFixed(1)} GB)`:''}`}</small>
        {status.fallback_used&&status.requested_model_name&&<small>{status.requested_model_name} is recommended for this persona language. The installed model can create a guide now.</small>}
        {status.message&&(!status.model_ready||!status.runtime_available||status.busy)&&<small>{status.message}</small>}
        {!status.runtime_available&&runtimeInstallable&&<button type="button" className="button" disabled={!online||locked} onClick={()=>void act('setup','/api/chat/runtime/install')}>Install local chat engine</button>}
        {download&&<button type="button" className="button" disabled={!online||locked} onClick={()=>void act('setup',`/api/chat/models/${encodeURIComponent(download.id)}/download`)}>Download {download.name}</button>}
      </>}
      {!hasAnswers&&<small>Add a name and at least one answer to create a guide.</small>}
      <div className="persona-questionnaire-actions">
        {active(job)?<button type="button" className="button" disabled={!!busy||!online||job?.status==='cancelling'} onClick={()=>void act('stop',`/api/chat/persona-assistance/jobs/${encodeURIComponent(job!.id)}/cancel`)}>Stop guide generation</button>:
          <button type="button" className="button" disabled={!online||locked||!hasAnswers||!status?.model_ready||!status.runtime_available||status.busy} onClick={()=>void act('generate',endpoint)}>{busy==='generate'?'Starting guide…':!job&&fresh&&receipt?'Retry speaking guide':guide?'Generate new guide':'Generate speaking guide'}</button>}
        {(!status||status.busy||!status.model_ready||!status.runtime_available||error)&&<button type="button" className="text-button" disabled={locked||!online} onClick={()=>{setError('');setRefresh(n=>n+1);}}>Check guide model</button>}
      </div>
    </div>
  </details>;
}
