'use client';

import {useCallback,useEffect,useRef,useState,useSyncExternalStore} from 'react';
import Link from '@/components/app-link';
import {API,api,type Checkpoint,type Health,type Job} from '@/lib/api';
import {VULKAN_AI_INSTALL_PATH,VULKAN_AI_JOB} from '@/lib/ai-hardware';
import {chatFastPriority,chatModelSupports,chatPersonaPriority,type ChatModel,type ChatRuntime} from '@/lib/live-chat';
import {LANGUAGE_PREFERENCE_PATH,type LanguagePreference} from '@/lib/language-preference';
import {requiredImportModelIds,type ImportConfig} from '@/lib/voice-import';
import {ChatDialog} from './chat-dialog';
import {SetupStepIllustration,type SetupArtVariant} from './setup-step-illustration';
import {useHeart} from './heart-context';
import {nextVoiceStep} from '@/lib/setup-next-step';
import {FISH_DRAMA3_CHECKPOINT,isReadyVoiceCheckpoint,preferredVoiceCheckpoint,runnableVoiceCheckpoints,speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import {useJobCompletion} from '@/lib/use-job-completion';
import {SetupRepairLink} from './setup-continuation';
import {SetupVulkanRuntime} from './setup-vulkan-runtime';
import './setup-wizard.css';

const steps=['Welcome','Speech engine','Speech model','AI replies','Video voice import','Speech review adviser','Word timing','Fine-tuning','Ready'];
type SetupAlignment={installed:boolean;enabled?:boolean;runtime_available?:boolean;backend?:string;media_installed?:boolean};
const running=(job:Job|null)=>!!job&&['queued','running'].includes(job.status);
const size=(bytes?:number|null)=>bytes===0?'0 MB':bytes?(bytes>=1e9?`${(bytes/1e9).toFixed(2)} GB`:`${(bytes/1e6).toFixed(1)} MB`):'Size unavailable';
const stepKey=`mymio:setup-step:v1:${API}`;
const legacyDefaultReplyModel='qwen3.5-0.8b-q4';
const isStep=(value:unknown):value is number=>typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<steps.length;

function readSetupProgress(){
  const initial={step:0,extras:false,modelId:'',explicitModel:false,jobId:null as string|null,history:[] as number[]};
  try{
    const saved=JSON.parse(sessionStorage.getItem(stepKey)??'null');
    const index=typeof saved==='number'?saved:saved?.step;
    if(isStep(index)){
      initial.step=index;
      initial.extras=saved?.extras===true||(index>=3&&index<=7);
      if(Array.isArray(saved?.history))initial.history=saved.history.filter(isStep).slice(-32);
    }
    if(typeof saved?.modelId==='string'&&/^[-\w.]{1,100}$/.test(saved.modelId)){
      initial.modelId=saved.modelId;
      initial.explicitModel=saved.explicitModel===true||(saved.explicitModel===undefined&&saved.modelId!==legacyDefaultReplyModel);
    }
    if(typeof saved?.jobId==='string')initial.jobId=saved.jobId;
  }catch{/* Setup also works with unavailable or damaged browser storage. */}
  return initial;
}

const reducedMotion='(prefers-reduced-motion: reduce)';
const setupMotionAllowed=()=>!document.hidden&&!window.matchMedia(reducedMotion).matches;
function subscribeSetupMotion(update:()=>void){
  const media=window.matchMedia(reducedMotion);
  media.addEventListener('change',update);
  document.addEventListener('visibilitychange',update);
  return ()=>{media.removeEventListener('change',update);document.removeEventListener('visibilitychange',update);};
}

function jobStep(kind:string){
  if(kind==='download:omnivoice')return 2;
  if(kind==='voice-import:install')return 4;
  if(kind==='chat:model:ccore-qwen3.5-4b-3d-coder-q4')return 5;
  if(kind==='alignment')return 6;
  if(kind==='chat:runtime'||kind===VULKAN_AI_JOB||kind.startsWith('chat:model:'))return 3;
  return null;
}

function SetupJobStatus({job,progressUnknown}:{job:Job;progressUnknown:boolean}){
  const isRunning=running(job);
  const feature=job.kind==='chat:runtime'?'Local AI engine':job.kind===VULKAN_AI_JOB?'Vulkan AI runtime':steps[jobStep(job.kind)??2];
  const status=isRunning&&progressUnknown?'Waiting for an update':job.status==='queued'?'Waiting to start':isRunning?'Installing':job.status==='failed'?'Installation failed':'Installation stopped';
  const seconds=job.eta_seconds;
  return <div className="setup-wizard-job" role={isRunning?undefined:'alert'}>
    <strong role={isRunning?'status':undefined}>{feature} · {status}</strong>
    {isRunning?<>{!progressUnknown&&<><progress aria-label={`${feature} installation`} max={100} value={job.progress??undefined}/>
      <span>{job.progress==null?'Waiting for a progress update':`${Math.round(job.progress)}% complete`}{seconds!=null&&seconds>0&&` · about ${seconds>=60?`${Math.ceil(seconds/60)} min`:`${Math.ceil(seconds)} sec`} left`}</span></>}
      <small>Keep Yap! running. You can close this guide and reopen Setup to check progress.</small></>
      :<><p>{job.message}</p><small>After resolving the issue, use the install button on this step to try again.</small></>}
  </div>;
}

function SetupLocalAiEngine({chat,checking,disabled,install}:{chat:ChatRuntime|null;checking:boolean;disabled:boolean;install:()=>void}){
  const canInstall=chat&&!chat.runtime_available&&chat.installation_available!==false;
  return <>
    <p role="status">{checking?'Checking the local AI engine…':!chat?'Local AI engine status unavailable.':chat.runtime_available?'Local AI engine installed.':canInstall?'Local AI engine download needed.':'Local AI engine installation is unavailable in this setup.'}</p>
    {chat?.installation_available===false&&!chat.runtime_available&&<p>{chat.message||'Open the installed Mymio app on a supported computer to set up the local AI engine.'}</p>}
    {canInstall&&<><button className="button" disabled={disabled} onClick={install}>Install local AI engine</button>{!!chat.runtime_download_bytes&&<p>Engine download · {size(chat.runtime_download_bytes)}</p>}</>}
  </>;
}

export function SetupWizard({onClose}:{onClose:()=>void}){
  const {profiles,references,resourceError,refreshing,refresh}=useHeart();
  const libraryPending=refreshing&&!profiles.length&&!references.length;
  const [initial]=useState(readSetupProgress);
  const animate=useSyncExternalStore(subscribeSetupMotion,setupMotionAllowed,()=>false);
  const [extras,setExtras]=useState(initial.extras);
  const [step,setStep]=useState(initial.step),[health,setHealth]=useState<Health|null>(null),[checkpoints,setCheckpoints]=useState<Checkpoint[]>([]);
  const [models,setModels]=useState<ChatModel[]>([]),[chat,setChat]=useState<ChatRuntime|null>(null),[media,setMedia]=useState<ImportConfig|null>(null);
  const [languagePreference,setLanguagePreference]=useState<LanguagePreference|null>(null);
  const [adviser,setAdviser]=useState<ChatModel|null>(null),[alignment,setAlignment]=useState<SetupAlignment|null>(null);
  const [modelId,setModelId]=useState(initial.modelId),[job,setJob]=useState<Job|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false);
  const [uncertain,setUncertain]=useState(false);
  const [checkingStatus,setCheckingStatus]=useState(true);
  const completion=useJobCompletion(job?.id,Boolean(health)&&running(job));
  const explicitModel=useRef(initial.explicitModel);
  const languageVersion=useRef(0);
  const trackedJob=useRef(initial.jobId);
  const stepHeading=useRef<HTMLHeadingElement>(null);
  const focusNewStep=useRef(false);
  const stepHistory=useRef(initial.history);
  function visitStep(next:number,back=false){
    if(!back)stepHistory.current.push(step);
    focusNewStep.current=true;
    setStep(next);
  }
  useEffect(()=>{
    if(!focusNewStep.current)return;
    focusNewStep.current=false;
    stepHeading.current?.closest('dialog')?.scrollTo(0,0);
    stepHeading.current?.focus({preventScroll:true});
  },[step]);
  const busyRef=useRef(false),mounted=useRef(true),sequence=useRef(0),statusRequest=useRef<AbortController|null>(null),installRequest=useRef<AbortController|null>(null);
  useEffect(()=>{
    try{
      sessionStorage.setItem(stepKey,JSON.stringify({step,modelId,extras,jobId:trackedJob.current,history:stepHistory.current.slice(-32),explicitModel:explicitModel.current}));
    }catch{/* The current step remains available in this session. */}
  },[step,modelId,extras,job?.id]);
  const optionalStep=extras&&step>=3&&step<=7?step:null;
  const load=useCallback(async()=>{
    const version=++sequence.current;statusRequest.current?.abort();
    const controller=new AbortController();statusRequest.current=controller;
    const current=()=>mounted.current&&version===sequence.current;
    const timeout=setTimeout(()=>controller.abort(),8000);
    setLoading(true);setCheckingStatus(true);setError('');
    // Essentials settle independently: an optional tool must not hold up speech setup.
    const observe=<T,>(promise:Promise<T>,apply:(value:T)=>void)=>promise.then(value=>{if(current())apply(value);return value;});
    const observedLanguage=languageVersion.current;
    const languageRequest=observe(api<LanguagePreference>(LANGUAGE_PREFERENCE_PATH,{signal:controller.signal}),value=>{
      if(observedLanguage===languageVersion.current)setLanguagePreference(value);
    }).catch(()=>null);
    const requests=[
      observe(api<Health>('/api/health',{signal:controller.signal}),setHealth),
      observe(api<Checkpoint[]>('/api/checkpoints',{signal:controller.signal}),setCheckpoints),
      optionalStep===3||optionalStep===5?observe(api<ChatModel[]>('/api/chat/models',{signal:controller.signal}),value=>{setModels(value.filter(model=>!model.audio_settings_adviser&&model.id!=='ccore-qwen3.5-4b-3d-coder-q4'&&model.automatic_selection_allowed!==false));setAdviser(value.find(model=>model.id==='ccore-qwen3.5-4b-3d-coder-q4')??null);}):Promise.resolve(),
      optionalStep===3||optionalStep===5?observe(api<ChatRuntime>('/api/chat/status',{signal:controller.signal}),setChat):Promise.resolve(),
      optionalStep===4?observe(api<ImportConfig>('/api/voice-import/config',{signal:controller.signal}),setMedia):Promise.resolve(),
      observe(api<Job[]>('/api/jobs',{signal:controller.signal}),value=>{
        setUncertain(false);
        const active=value.find(item=>running(item)&&jobStep(item.kind)!==null);
        if(active)trackedJob.current=active.id;
        setJob(previous=>active??value.find(item=>item.id===(trackedJob.current??previous?.id))??previous);
      }),
      optionalStep===6?observe(api<SetupAlignment>('/api/alignment',{signal:controller.signal}),setAlignment):Promise.resolve(),
    ];
    void Promise.allSettled(requests.slice(0,2)).then(()=>{if(current())setLoading(false);});
    try{
      const results=await Promise.allSettled(requests);if(!current())return;
      if(results[1].status==='rejected')setCheckpoints([]);
      if(results[2].status==='rejected'){setModels([]);setAdviser(null);}
      if(results[3].status==='rejected')setChat(null);
      if(results[4].status==='rejected')setMedia(null);
      if(results[6].status==='rejected')setAlignment(null);
      if(results[0].status==='rejected'){setHealth(null);setError('On Windows, choose “Start Yap!” in the launcher. On macOS, open setup.command. When the app is running, choose Retry status here.');}
      else{
        const labels=['speech engine','speech model','AI models','local AI engine','video analysis tools','running downloads','word timing'];
        const missing=results.flatMap((result,index)=>result.status==='rejected'?[labels[index]]:[]);
        if(missing.length)setError(`Could not check ${missing.join(', ')}. You can continue with ready features or skip optional steps. Retry status before installing unchecked components.`);
      }
      if(results[5].status==='rejected')setUncertain(true);
    }finally{
      await languageRequest;
      clearTimeout(timeout);
      if(current()){setLoading(false);setCheckingStatus(false);statusRequest.current=null;}
    }
  },[optionalStep]);
  useEffect(()=>{mounted.current=true;void load();return()=>{mounted.current=false;sequence.current++;statusRequest.current?.abort();installRequest.current?.abort();};},[load]);
  useEffect(()=>{
    if(!job||!running(job)||checkingStatus)return;
    const id=job.id;
    let cancelled=false,timer:ReturnType<typeof setTimeout>,controller:AbortController;
    async function poll(){
      controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),8000);
      try{
        const value=await api<Job>(`/api/jobs/${encodeURIComponent(id)}`,{signal:controller.signal});
        if(cancelled)return;
        setJob(value);
        if(!running(value)){void load();return;}
        timer=setTimeout(poll,1500);
      }catch{
        if(cancelled)return;
        setUncertain(true);
        setError('Could not check download progress. The download may still be running. Retry status to reconnect.');
      }finally{clearTimeout(timeout);}
    }
    timer=setTimeout(poll,completion?0:1500);
    return()=>{cancelled=true;clearTimeout(timer);controller?.abort();};
  },[job?.id,job?.status,checkingStatus,completion,load]);
  const readyModels=runnableVoiceCheckpoints(health,checkpoints);
  const installedSpeech=preferredVoiceCheckpoint(readyModels,languagePreference?.language)??readyModels[0];
  const speech=checkpoints.find(item=>item.id==='omnivoice');
  const modelSpace=speech?.installation_space;
  const needsSpace=Boolean(modelSpace&&modelSpace.remaining_bytes>modelSpace.free_bytes);
  const routing=chat?.model_resolution;
  const setupLanguage=routing?.language??languagePreference?.language??'en';
  const modelLanguages=languagePreference?.languages??[];
  const languageName=(id:string)=>modelLanguages.find(language=>language.id===id)?.name??id.toUpperCase();
  const missingMainLanguage=languagePreference?.configured&&installedSpeech&&!preferredVoiceCheckpoint(readyModels,languagePreference.language)?languageName(languagePreference.language):null;
  const hasLanguageMetadata=(model:ChatModel)=>Boolean(model.language_codes||model.languages?.length);
  const compatibleModels=models.filter(model=>hasLanguageMetadata(model)&&chatModelSupports(model,setupLanguage,modelLanguages));
  const matchingPreference=languagePreference?.language===setupLanguage?languagePreference:null;
  const fastModel=compatibleModels.find(model=>model.id===matchingPreference?.fast_model_id)
    ??compatibleModels.find(model=>chatFastPriority(model,setupLanguage)===2)
    ??compatibleModels.find(model=>chatFastPriority(model,setupLanguage)===1);
  const qualityModel=compatibleModels.find(model=>model.id===matchingPreference?.quality_model_id)
    ??compatibleModels.find(model=>chatPersonaPriority(model,setupLanguage)===2)
    ??compatibleModels.find(model=>chatPersonaPriority(model,setupLanguage)===1);
  const modelChoices=chat?.custom_reply_language?models:models.filter(model=>compatibleModels.includes(model)||!hasLanguageMetadata(model)).sort((a,b)=>{
    const priority=(model:ChatModel)=>model.id===routing?.requested_model_id?2:model.id===fastModel?.id||model.id===qualityModel?.id?1:0;
    return priority(b)-priority(a);
  });
  const selected=modelChoices.find(item=>item.id===modelId);
  const recommendedModel=chat?.custom_reply_language?null:qualityModel?.id??fastModel?.id;
  useEffect(()=>{
    if(optionalStep===3&&!explicitModel.current)setModelId(routing?.requested_model_id??recommendedModel??'');
  },[optionalStep,routing?.requested_model_id,recommendedModel]);
  const assignedName=models.find(item=>item.id===(routing?.selected_model_id??routing?.requested_model_id))?.name;
  const pendingRecommended=chat?.model_selection==='recommended'?models.find(model=>model.id===routing?.requested_model_id&&model.status!=='ready'):undefined;
  const canAssign=Boolean(selected?.status==='ready'&&routing&&(chat?.custom_reply_language||compatibleModels.includes(selected))&&routing.requested_model_id!==selected.id);
  async function saveLanguage(language:string){
    if(!language||busyRef.current)return;
    busyRef.current=true;setBusy(true);setError('');
    const controller=new AbortController();installRequest.current=controller;
    const timeout=setTimeout(()=>controller.abort(),10000);
    try{
      const updated=await api<LanguagePreference>(LANGUAGE_PREFERENCE_PATH,{method:'PUT',signal:controller.signal,body:JSON.stringify({language})});
      if(mounted.current){
        languageVersion.current++;
        setLanguagePreference(updated);
      }
    }catch{if(mounted.current)setError('Mymio could not save your main language. Retry status or choose the language again.');}
    finally{clearTimeout(timeout);busyRef.current=false;if(mounted.current){setBusy(false);installRequest.current=null;}}
  }
  async function assignReplyModel(){
    if(!routing||!canAssign||busyRef.current)return;
    busyRef.current=true;setBusy(true);setError('');
    const controller=new AbortController();installRequest.current=controller;
    const timeout=setTimeout(()=>controller.abort(),10000);
    try{
      const next=await api<ChatRuntime>('/api/chat/settings/reply-model',{method:'PUT',signal:controller.signal,
        body:JSON.stringify({model_id:modelId,language:routing.language})});
      if(mounted.current)setChat(next);
    }catch(failure){if(mounted.current)setError(failure instanceof Error?failure.message:'Could not assign this reply model. Refresh status and retry.');}
    finally{clearTimeout(timeout);busyRef.current=false;if(mounted.current){setBusy(false);installRequest.current=null;}}
  }
  const baseline=media?.runtime.baseline_model_ids??requiredImportModelIds('base');
  const missing=baseline.filter(id=>!media?.runtime.models.some(model=>model.id===id&&model.ready));
  const mediaReady=Boolean(media?.runtime.ready&&missing.length===0);
  const mediaTiming=alignment?.backend==='media-base';
  const canDownloadTiming=Boolean(alignment&&!alignment.installed&&!mediaTiming&&alignment.runtime_available!==false);
  const engineReady=speechRuntimeAvailable(health,checkpoints);
  const fishReady=readyModels.some(model=>model.id===FISH_DRAMA3_CHECKPOINT);
  const essentialReady=step===1?engineReady:step===2?engineReady&&Boolean(installedSpeech):true;
  const busyNow=busy||running(job)||uncertain||checkingStatus;
  const navigationBusy=busy;
  async function start(path:string,body?:unknown){
    if(busyNow||busyRef.current)return;busyRef.current=true;setBusy(true);setError('');
    const controller=new AbortController();installRequest.current=controller;let expired=false;const timeout=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{const next=await api<Job>(path,{method:'POST',signal:controller.signal,...(body?{body:JSON.stringify(body)}:{})});if(!mounted.current)return;trackedJob.current=next.id;setJob(next);if(!running(next))await load();}
    catch(failure){if(!mounted.current)return;const status=(failure as {status?:number})?.status;const unknown=expired||!status||status>=500;setUncertain(unknown);setError(unknown?'The request was not confirmed. It may still be running; check status before retrying.':failure instanceof Error?failure.message:'The installation could not start. Retry when Mymio is available.');}
    finally{clearTimeout(timeout);busyRef.current=false;if(mounted.current){setBusy(false);installRequest.current=null;}}
  }
  function finish(){
    try{localStorage.setItem('mymio:setup-wizard:v1','complete');}catch{/* The tab still remembers dismissal. */}
    try{sessionStorage.removeItem(stepKey);}catch{/* No saved step to clear. */}
    void refresh();onClose();
  }
  const route=extras?[0,1,2,3,4,5,6,7,8]:[0,1,2,8];
  const position=route.indexOf(step);
  const goNext=()=>visitStep(route[position+1]??8);
  const ready=engineReady&&Boolean(installedSpeech);
  const nextVoice=nextVoiceStep(profiles,references,checkpoints,resourceError,readyModels);
  const speechJob=job?.kind==='download:omnivoice'?job:null;
  const downloading=running(speechJob);
  const installed=Boolean(installedSpeech);
  const modelStopped=speechJob?.status==='failed'||speechJob?.status==='cancelled';
  const checkingFiles=Boolean(speechJob?.status==='complete'&&!installed&&checkingStatus);
  const modelBlocked=!checkingStatus&&(!health||!speech||needsSpace||speech.downloadable===false&&!installed||modelStopped&&!installed||uncertain);
  const visibleJob=job&&(running(job)||(['failed','cancelled'].includes(job.status)&&(jobStep(job.kind)===step||job.kind==='chat:runtime'&&step===5)&&!(step===2&&installed)))?job:null;
  function illustrationVariant():SetupArtVariant{
    if(step===0)return ready?'ready':'choose';
    if(checkingStatus)return 'checking';
    if(!health)return 'needs-attention';
    if(job&&running(job)&&(jobStep(job.kind)===step||step===5&&job.kind==='chat:runtime'))return uncertain?'checking':'working';
    switch(step){
      case 1:return engineReady?'ready':'needs-attention';
      case 2:return installed?'ready':modelBlocked?'needs-attention':'choose';
      case 3:
        if(!chat||!selected)return 'needs-attention';
        return chat.runtime_available&&selected.status==='ready'?'ready':'choose';
      case 4:return mediaReady?'ready':media?'choose':'needs-attention';
      case 5:
        if(!chat||!adviser)return 'needs-attention';
        return chat.runtime_available&&adviser.status==='ready'?'ready':'choose';
      case 6:return alignment?.installed&&alignment.enabled!==false&&alignment.runtime_available!==false?'ready':canDownloadTiming?'choose':'needs-attention';
      case 7:return health.training_available?'ready':'needs-attention';
      case 8:
        if(!ready)return 'needs-attention';
        if(libraryPending)return 'checking';
        if(nextVoice.href.startsWith('/sandbox/'))return 'test';
        if(nextVoice.href==='/voices/#your-voice')return 'record';
        if(nextVoice.href==='/voices/#create-voice-profile')return 'profile';
        return nextVoice.href==='/voices/'?'library':'review';
      default:return 'choose';
    }
  }
  return <ChatDialog id="first-setup" title="Set up Yap!" eyebrow="GETTING STARTED" onClose={onClose}>
    <div className="setup-wizard">
      <div className="setup-wizard-step-title">
        <h3 ref={stepHeading} tabIndex={-1}>{step===0?(profiles.length?'Review your speech setup':'Hear your first voice'):step===8&&!ready?'Check speech setup':steps[step]}</h3>
        <span className="setup-wizard-progress" aria-label="Setup progress" aria-live="polite">Step {position+1} of {route.length}</span>
      </div>
      <div className="setup-step-track" aria-hidden="true">
        {route.map((id,index)=><span key={id} data-position={index<position?'past':index===position?'current':'future'}/>)}
      </div>
      {step===0&&languagePreference&&<section className="setup-language" aria-label="Language setup">
        <label>Main language<select value={languagePreference.configured?languagePreference.language:''} disabled={busy} aria-describedby="setup-language-hint" onChange={event=>void saveLanguage(event.target.value)}>
          {!languagePreference.configured&&<option value="" disabled>Choose a language</option>}
          {languagePreference.languages.map(language=><option key={language.id} value={language.id}>{language.name}</option>)}
        </select></label>
        <p id="setup-language-hint">Speech and personas use this language unless you choose another.{!languagePreference.configured&&` Currently using ${languageName(languagePreference.language)}.`}</p>
        {busy?<p role="status">Saving the main language…</p>:(languagePreference.fast_model_name||languagePreference.quality_model_name)&&<p role="status">
          {languagePreference.configured?'Recommended AI':'Suggested AI'} for {languageName(languagePreference.language)}
          {languagePreference.fast_model_name&&<> · <strong>Fast</strong> {languagePreference.fast_model_name}</>}
          {languagePreference.quality_model_name&&<> · <strong>Fuller</strong> {languagePreference.quality_model_name}</>}
        </p>}
      </section>}
      <SetupStepIllustration key={step} step={step} variant={illustrationVariant()} alternateSpeech={Boolean(installedSpeech&&installedSpeech.id!=='omnivoice')} extras={extras} playing={animate}/>
      {checkingStatus&&<p role="status">Checking what is installed on this computer…</p>}{error&&<p role="alert" className="notice error-text">{error} <button className="text-button" onClick={()=>void load()}>Retry status</button></p>}
      {(step===0||step===2)&&missingMainLanguage&&<p className="notice">The installed speech packages do not list {missingMainLanguage}. Choose a model for this language in <Link href="/models/" onClick={onClose}>Models &amp; training</Link>.</p>}
      {step===0&&<>
        {!checkingStatus&&health&&!languagePreference&&<p role="status">Mymio could not check your main language. You can continue with your current language. {!error&&<button className="text-button" onClick={()=>void load()}>Retry status</button>}</p>}

        {ready&&!loading&&!extras?<div className="setup-ready-action">{libraryPending?<p role="status">Checking your voice library…</p>:<><p>Your speech tools are ready. {nextVoice.message}</p><Link className="button primary" href={nextVoice.href} aria-disabled={busy||undefined} onClick={event=>{if(busyRef.current)event.preventDefault();else finish();}}>{nextVoice.label}</Link></>}</div>:!loading&&health&&<p>{ready?'Choose Next to review your speech setup and optional tools.':'Choose Next to check your speech tools. You choose when to start a download.'}</p>}
        <label className="setup-optional-choice">
          <span><input type="checkbox" checked={extras} aria-describedby="setup-extras-hint" onChange={event=>setExtras(event.target.checked)}/> Include optional tools</span>
          <small id="setup-extras-hint">Adds five steps for AI replies, importing voices from video, speech review, word timing and training. You can set these up later.</small>
        </label>
        <p className="setup-addons-link"><Link href="/addons/" onClick={onClose}>Browse Add-ons and their setup guides</Link></p>
      </>}
      {step===1&&<>
        <span className="setup-wizard-tag">Essential for speech</span>
        <p>The speech engine generates audio on this computer. FFmpeg prepares your recordings. Basic voice cloning can run on a CPU.</p>
        {!loading&&<p role="status">{engineReady?'Installed and ready':health?.ffmpeg_available===false?'The audio tools need repair (FFmpeg).':health?'Speech setup needs attention':'Waiting for the Yap! launcher'}</p>}
        {!loading&&fishReady&&!speechRuntimeAvailable(health,checkpoints,'omnivoice')?<p>Fish Audio Drama 3 is ready for local speech.</p>:!loading&&health?.message&&<p>{health.message}</p>}
        {!loading&&!engineReady&&health&&<>
          <p>Save your work first. On Windows, choose <strong>Quit MyMio Core</strong> in the tray menu, then choose <strong>Setup / repair</strong> in the Yap! launcher. On Mac, quit MyMio Core and open <code>setup.command</code>. After setup, choose Retry status if this window is still open.</p>
          <SetupRepairLink fallback="/voices/" label="Open speech setup" focusHelp onContinue={onClose}/>
          {health.ffmpeg_available!==false&&<Link className="button" href="/models/#fish-drama3" onClick={onClose}>Set up Fish Audio Drama 3</Link>}
        </>}
      </>}
      {step===2&&<>
        <span className="setup-wizard-tag">Essential for voice generation</span>
        <p>The speech model uses your reference recording to read new words in that voice. Setup can reuse compatible model files already on this computer.</p>
        {installed?<><p role="status">Already installed. Choose Next to continue.</p>{installedSpeech?.id!=='omnivoice'&&<p>{installedSpeech?.name} is ready for voice generation.</p>}</>:<>
          {checkpoints.some(isReadyVoiceCheckpoint)&&!engineReady&&<p>A speech model is already installed. Its runtime or the audio tools need setup.</p>}
          {speech&&!downloading&&!checkingFiles&&<p>{modelSpace?`${size(modelSpace.remaining_bytes)} to download · ${size(modelSpace.free_bytes)} free on the model drive.`:`Download size · ${size(speech.size_bytes)}`}</p>}
          {needsSpace&&<p>There is too little space for this download. Free some space on the model drive, then check again.</p>}
          {!downloading&&!checkingFiles&&speech?.downloadable!==false&&speech&&(needsSpace
            ?<button type="button" className="button" disabled={checkingStatus||busy} onClick={()=>void load()}>Check free space again</button>
            :<button type="button" className="button primary" disabled={!health||busyNow} onClick={()=>void start('/api/checkpoints/omnivoice/download')}>Download OmniVoice</button>)}
          {!checkingStatus&&health&&(!speech||speech.downloadable===false)&&<><p>Open speech setup to check the local installation, then return to this step.</p><SetupRepairLink fallback="/voices/" label="Open speech setup" focusHelp onContinue={onClose}/></>}
        </>}
        {!fishReady&&<p>For expressive dialogue, <Link href="/models/#fish-drama3" onClick={onClose}>set up Fish Audio Drama 3</Link> on Windows x64.</p>}
      </>}
      {step===3&&<>
        <span className="setup-wizard-tag optional">Optional</span>
        <p>Persona replies use a local AI engine and a reply model. After setup, try a persona privately in the Speech sandbox, or select a persona and turn on <strong>AI companion</strong> in Streamer → Chat persona for live replies.</p>
        <p>The same local AI engine runs text repair and speaking-style suggestions for Fish Audio Drama 3 and OmniVoice. Yap! can reuse compatible models you already have. Check the model used for speaking styles in <Link href="/settings/#voice-expression" onClick={onClose}>Speech defaults</Link>.</p>
        <SetupLocalAiEngine chat={chat} checking={checkingStatus} disabled={!health||busyNow} install={()=>void start('/api/chat/runtime/install')}/>
        {routing&&<p role="status">Replies in {chat?.custom_reply_language??routing.language.toUpperCase()} · {assignedName??'No model selected'}{routing.fallback_used?' (fallback)':routing.requested_model_id&&!routing.selected_model_id?' (download needed)':''}</p>}
        {pendingRecommended&&<p role="status">{pendingRecommended.name} needs a download. {routing?.fallback_used&&assignedName?`${assignedName} ${chat?.runtime_available?'is ready for replies.':'is installed. Set up the local AI engine to use it.'}`:'Choose a model below to continue.'}</p>}
        {!chat?.custom_reply_language&&(fastModel||qualityModel)&&<section className="setup-language" aria-label={`AI recommendations for ${languageName(setupLanguage)}`}>
          <p><strong>AI for {languageName(setupLanguage)}</strong></p>
          {fastModel&&<p><strong>Fast</strong> · {fastModel.name} · {fastModel.status==='ready'?'Installed':fastModel.downloadable===false?'Download unavailable':'Download needed'}<small>{setupLanguage==='pl'?'Quick replies, text repair, speaking style and alert review':setupLanguage==='en'?'Quick replies and text repair':'Quick replies'}</small></p>}
          {qualityModel&&<p><strong>Fuller</strong> · {qualityModel.name} · {qualityModel.status==='ready'?'Installed':qualityModel.downloadable===false?'Download unavailable':'Download needed'}<small>Detailed replies and persona setup</small></p>}
        </section>}
        <label>AI model<select value={modelId} disabled={checkingStatus||busy} onChange={event=>{explicitModel.current=true;setModelId(event.target.value);}}>
          {!selected&&<option value={modelId}>Choose an available model</option>}
          {modelChoices.map(model=><option key={model.id} value={model.id}>{model.name} · {model.status==='ready'?'installed':size(model.size_bytes)}{!chat?.custom_reply_language&&chatPersonaPriority(model,setupLanguage)>0?' · fuller replies':''}</option>)}
        </select></label>
        {selected&&<>
          {!chat?.custom_reply_language&&chatPersonaPriority(selected,setupLanguage)>0&&<p>Recommended for fuller persona replies.</p>}
          {!chat?.custom_reply_language&&selected.id===fastModel?.id&&selected.id!==qualityModel?.id&&<p>Recommended for quick replies in {languageName(setupLanguage)}.</p>}
          <p role="status">{selected.status==='ready'?'Model already installed':selected.downloadable===false?'This model is unavailable for download. Choose another model.':`Download · ${size(selected.size_bytes)} · ${selected.license}`}</p>
          {selected.status!=='ready'&&<button className="button" disabled={!health||busyNow||selected.downloadable===false} onClick={()=>void start(`/api/chat/models/${encodeURIComponent(selected.id)}/download`)}>Download selected model</button>}
          {canAssign&&<button type="button" className="button" disabled={busyNow} onClick={()=>void assignReplyModel()}>{chat?.model_selection==='manual'?'Use as the manual reply model':`Use for ${routing?.language.toUpperCase()} replies`}</button>}
        </>}
        <SetupVulkanRuntime online={Boolean(health)} busy={busyNow} job={job} prepare={()=>void start(VULKAN_AI_INSTALL_PATH)} onClose={onClose}/>
      </>}
      {step===4&&<>
        <span className="setup-wizard-tag optional">Optional</span>
        <p>These tools find speech and suggest clips from YouTube or a local audio or video file. Open My Voices → Add a voice → YouTube / media. To review every clip yourself, turn off <strong>Automatically save voices that pass technical checks</strong>.</p>
        <p role="status">{mediaReady?'Analysis tools are ready':media?'Install the video analysis tools to use this feature.':checkingStatus?'Checking video analysis tools…':'Status unavailable'}</p>
        {!mediaReady&&<button className="button" disabled={!health||!media||busyNow} onClick={()=>void start('/api/voice-import/runtime/install',{model_ids:missing})}>Install video analysis tools</button>}
        <details><summary>Tools and download sizes</summary><p>Analysis runs on the CPU. Setup downloads the local analysis software as needed in addition to these models.</p><ul>{baseline.map(id=>{const model=media?.runtime.models.find(item=>item.id===id);return <li key={id}>{model?.name??id} · {media?(model?.ready?'installed':'not installed'):'status unavailable'}{model?.size_bytes?` · ${size(model.size_bytes)}`:''}</li>;})}</ul></details>
      </>}
      {step===5&&<>
        <span className="setup-wizard-tag optional">Optional</span>
        <p>In My Voices → Review generated audio, save a listening note. For AI advice, turn on the local Qwen option and select <strong>Suggest generation settings</strong>. The review can also suggest settings from measurements and notes on its own.</p>
        <SetupLocalAiEngine chat={chat} checking={checkingStatus} disabled={!health||busyNow} install={()=>void start('/api/chat/runtime/install')}/>
        <p role="status">{adviser?.status==='ready'?'Adviser model already installed':adviser?.downloadable===false?'The adviser model is unavailable for download.':adviser?`Adviser download · ${size(adviser.size_bytes)} · ${adviser.license}`:checkingStatus?'Checking the adviser model…':'Adviser model status unavailable'}</p>
        {adviser&&adviser.status!=='ready'&&<button className="button" disabled={!health||busyNow||adviser.downloadable===false} onClick={()=>void start('/api/chat/models/ccore-qwen3.5-4b-3d-coder-q4/download')}>Download Qwen adviser</button>}
      </>}
      {step===6&&<>
        <span className="setup-wizard-tag optional">Optional</span>
        <p>Audio-based word timing highlights captions as each word is spoken. The overlay can use approximate timing when audio-based timing is off or a recording cannot be matched confidently.</p>
        <p role="status">{checkingStatus?'Checking word timing…':!alignment?'Word timing status unavailable.':alignment.runtime_available===false?(mediaTiming?'The selected Whisper Base model needs the video import tools.':'The word timing runtime needs repair.'):alignment.installed?(alignment.enabled===false?'Word timing is installed and switched off.':'Word timing is installed and enabled.'):mediaTiming?'The selected Whisper Base model needs the video import tools.':alignment.media_installed?'Use your installed Whisper Base model or download Whisper Tiny · about 150 MB.':'Download Whisper Tiny · about 150 MB.'}</p>
        {canDownloadTiming&&<button className="button" disabled={!health||busyNow} onClick={()=>void start('/api/alignment/download')}>Download word timing</button>}
        {alignment&&!mediaTiming&&alignment.runtime_available===false&&<SetupRepairLink fallback="/models/#word-timing" label="Open speech setup" focusHelp onContinue={onClose}/>}
        {alignment&&<Link className="button" href="/models/#word-timing" onClick={onClose}>Open word timing settings</Link>}
      </>}
      {step===7&&<>
        <span className="setup-wizard-tag optional">Optional · Advanced</span>
        <p>Fine-tuning trains a voice adapter from recordings with exact transcripts. It needs a compatible base model, NVIDIA CUDA in use under Settings → Performance, and the installed LoRA training tools. You can clone from a recording without training.</p>
        <p role="status">{checkingStatus?'Checking training support…':health?.training_available?'Fine-tuning runtime is available.':!health?'Training status unavailable.':health.training_message||'Training is unavailable on the current setup.'}</p>
        {health?.training_available?<Link href="/fine-tuning/" className="button" onClick={onClose}>Open fine-tuning setup</Link>:health?.training_message&&(health.device==='cuda'?<SetupRepairLink fallback="/fine-tuning/" label="Open speech setup" focusHelp onContinue={onClose}/>:<Link href="/settings/#processing" className="button" onClick={onClose}>Open performance settings</Link>)}
      </>}
      {step===8&&!loading&&<>{ready&&libraryPending?<p role="status">Checking your voice library…</p>:ready?<><p>{nextVoice.message}</p><Link href={nextVoice.href} className="button primary" onClick={finish}>{nextVoice.label}</Link>{!extras&&<button type="button" className="text-button" onClick={()=>{setExtras(true);visitStep(3);}}>Set up optional tools</button>}</>:health&&<><p>Speech setup still needs attention before you can generate a voice.</p><button type="button" className="button primary" onClick={()=>visitStep(engineReady?2:1)}>Complete speech setup</button></>}</>}
      {visibleJob&&<SetupJobStatus job={visibleJob} progressUnknown={uncertain||!health}/>}
      <div className="setup-wizard-actions">
        {step === 0 && <small className="setup-next-hint">Next · {steps[1]}</small>}
        {position>0&&<button className="button setup-back" disabled={navigationBusy} onClick={()=>visitStep(stepHistory.current.pop()??route[position-1],true)}>Back</button>}
        {step===1&&ready&&<button className="button" disabled={navigationBusy||loading} onClick={()=>visitStep(extras?3:8)}>Skip installed steps</button>}
        {step>=3&&step<7&&<button className="button" disabled={navigationBusy||loading} onClick={()=>visitStep(8)}>Skip remaining optional tools</button>}
        {step<8?<button className={step===0&&ready&&!extras?'button':'button primary'} disabled={loading||navigationBusy||!essentialReady} onClick={goNext} title={essentialReady?'Continue to '+steps[route[position+1]]:'Complete this step to continue'}>Next</button>:<button className="button" disabled={!ready||loading} onClick={finish}>Finish</button>}
      </div>
    </div>
  </ChatDialog>;
}
