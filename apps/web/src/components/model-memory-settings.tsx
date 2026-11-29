'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {Check,HardDrive,LoaderCircle,RefreshCw,Save} from 'lucide-react';
import {api} from '@/lib/api';
import {memoryBytes,memoryGiB} from '@/lib/speech-backends';
import {useHeart} from './workspace';
import './model-memory-settings.css';
import {useInterfaceMode,AdvancedViewNotice} from './interface-mode';
import {aiDeviceNames,ModelComputeSettings,type AiDevice,type AudioComputeStatus,type CaptionDevice} from './model-compute-settings';

export type ResidencyMode='auto'|'hot'|'cold';
export type SpeechCpuMode='auto'|'compatible'|'int8';
export type ModelMemoryPreferences={speech_mode:ResidencyMode;ai_mode:ResidencyMode;idle_minutes:number;ai_cpu_threads:number;speech_cpu_mode?:SpeechCpuMode;speech_cpu_threads?:number;ai_device?:AiDevice;ai_gpu_layers?:number;audio_cpu_threads?:number;caption_device?:CaptionDevice};
export type ModelMemoryStatus={settings:ModelMemoryPreferences;speech:{loaded:boolean;busy:boolean;checkpoint_id?:string|null;mode?:string;device?:string;alignment_loaded?:boolean;cpu_optimization?:{requested_mode?:SpeechCpuMode;mode:'fp32'|'bf16'|'int8'|'pending'|'inactive';message?:string|null}};ai:{model_loaded:boolean;busy:boolean;model_id:string|null;model_name?:string|null;worker_running:boolean;cpu_threads?:number;effective_cpu_threads?:number;loaded_cpu_threads?:number|null;last_hardware?:{device:AiDevice;loaded_gpu_layers:number|null;message:string|null}|null;[key:string]:unknown};audio?:AudioComputeStatus;host_memory?:{available_bytes:number|null;speech_auto_release_below_bytes:number};busy:boolean;cpu_count:number};
const choices:Array<{id:ResidencyMode;name:string;description:string}>=[
  {id:'hot',name:'Hot — keep loaded',description:'Keeps the model loaded after use for quicker repeated requests.'},
  {id:'auto',name:'Automatic — release after idle time',description:'Reuses the model, then releases it after the selected idle timeout.'},
  {id:'cold',name:'Cold — release after use',description:'Frees model memory after each request. The next request takes longer while the model loads.'},
];
const message=(error:unknown)=>error instanceof Error?error.message:'Model memory settings could not be updated.';
const equal=(left:ModelMemoryPreferences|null,right:ModelMemoryPreferences|null)=>JSON.stringify(left)===JSON.stringify(right);
const changedPreferences=(saved:ModelMemoryPreferences|null,draft:ModelMemoryPreferences|null):Partial<ModelMemoryPreferences>=>saved&&draft
  ?Object.fromEntries(Object.entries(draft).filter(([field,value])=>saved[field as keyof ModelMemoryPreferences]!==value)):{};
const inRange=(value:number,min:number,max:number)=>Number.isInteger(value)&&value>=min&&value<=max;
const normalizeStatus=(value:ModelMemoryStatus):ModelMemoryStatus=>{
  const threads=value.settings.speech_cpu_threads??0;
  const mode=value.settings.speech_cpu_mode;
  const aiDevice=value.settings.ai_device??'auto',layers=value.settings.ai_gpu_layers??-1,audioThreads=value.settings.audio_cpu_threads??0;
  // This card owns residency/CPU preferences. The separate backend card owns
  // speech_backend; omitting it prevents a stale draft from undoing its save.
  return {...value,settings:{speech_mode:value.settings.speech_mode,ai_mode:value.settings.ai_mode,
    idle_minutes:value.settings.idle_minutes,ai_cpu_threads:value.settings.ai_cpu_threads,
    speech_cpu_mode:mode==='compatible'||mode==='int8'?mode:'auto',speech_cpu_threads:inRange(threads,0,64)?threads:0,
    ai_device:Object.hasOwn(aiDeviceNames,aiDevice)?aiDevice:'auto',ai_gpu_layers:inRange(layers,-1,128)?layers:-1,audio_cpu_threads:inRange(audioThreads,0,8)?audioThreads:0,
    caption_device:value.settings.caption_device==='auto'?'auto':'cpu'}};
};
const cpuModeLabels={fp32:'Full precision',bf16:'Accelerated precision',int8:'Experimental INT8',pending:'Not loaded yet',inactive:'Not in use'};

export function ModelMemorySettings(){
  const {advanced}=useInterfaceMode();
  const heading=useRef<HTMLHeadingElement>(null);
  const {health,checkpoints}=useHeart(),online=Boolean(health);
  const [snapshot,setSnapshot]=useState<ModelMemoryStatus|null>(null),[draft,setDraft]=useState<ModelMemoryPreferences|null>(null);
  const [loading,setLoading]=useState(false),[working,setWorking]=useState<'save'|'release'|''>(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[verify,setVerify]=useState(false);
  const mounted=useRef(false),request=useRef<AbortController|null>(null),revision=useRef(0),snapshotRef=useRef(snapshot),draftRef=useRef(draft);
  snapshotRef.current=snapshot;draftRef.current=draft;
  const load=useCallback(async(recover=false)=>{
    const token=++revision.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    const changes=changedPreferences(snapshotRef.current?.settings??null,draftRef.current),preserve=Object.keys(changes).length>0;
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},10000);setLoading(true);setError('');setNotice('');
    try{
      const value=normalizeStatus(await api<ModelMemoryStatus>('/api/settings/model-memory',{signal:controller.signal}));
      if(!mounted.current||token!==revision.current||controller.signal.aborted)return;
      const next={...value.settings,...changes};
      setSnapshot(value);setDraft(next);setVerify(false);
      if(recover)setNotice(`Saved memory settings checked. ${preserve&&!equal(value.settings,next)?'Your unsaved choices are kept.':'The confirmed settings are shown.'}`);
    }catch(failure){if(mounted.current&&token===revision.current&&(!controller.signal.aborted||expired))setError(expired?'Heart did not respond. Refresh model memory to check its current state; your draft is kept.':message(failure));}
    finally{clearTimeout(timer);controller.abort();if(token===revision.current){request.current=null;if(mounted.current)setLoading(false);}}
  },[]);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;revision.current++;request.current?.abort();};},[]);
  useEffect(()=>{if(online)void load();},[online,load]);
  const dirty=Boolean(snapshot&&draft&&!equal(snapshot.settings,draft)),locked=loading||Boolean(working);
  const busy=Boolean(snapshot?.busy||snapshot?.speech.busy||snapshot?.ai.busy);
  const invalid=draft&&[
    [inRange(draft.idle_minutes,1,60),'Set an automatic idle timeout from 1 to 60 minutes. Select Automatic for either model to edit it.'],
    [inRange(draft.ai_cpu_threads,0,64),'Set AI CPU threads from 0 to 64.'],
    [inRange(draft.speech_cpu_threads??0,0,64),'Set speech CPU threads from 0 to 64.'],
    [inRange(draft.ai_gpu_layers??-1,-1,128),'Set AI GPU layers from -1 to 128.'],
    [inRange(draft.audio_cpu_threads??0,0,8),'Set audio analysis CPU threads from 0 to 8.'],
  ].find(([valid])=>!valid)?.[1];
  const automatic=Boolean(draft&&(draft.speech_mode==='auto'||draft.ai_mode==='auto'));
  function update(patch:Partial<ModelMemoryPreferences>){setDraft(value=>value?{...value,...patch}:value);setNotice('');}
  async function commit(kind:'save'|'release',event?:FormEvent){
    event?.preventDefault();if(!online||!snapshot||!draft||locked||busy||verify||kind==='save'&&(!dirty||invalid))return;
    const changes=changedPreferences(snapshot.settings,draft),token=++revision.current,controller=new AbortController();request.current?.abort();request.current=controller;setWorking(kind);setError('');setNotice('');let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},20000);
    try{
      const value=normalizeStatus(await api<ModelMemoryStatus>(`/api/settings/model-memory${kind==='release'?'/release':''}`,{method:kind==='save'?'PUT':'POST',signal:controller.signal,...(kind==='save'?{body:JSON.stringify(changes)}:{})}));
      if(!mounted.current||token!==revision.current||controller.signal.aborted)return;
      setSnapshot(value);setDraft(kind==='save'?value.settings:{...value.settings,...changes});setVerify(false);
      setNotice(kind==='save'?'Model memory preferences saved.':'Idle model memory released. Downloaded models and saved preferences are kept.');
    }catch(failure){if(mounted.current&&token===revision.current&&(!controller.signal.aborted||expired)){setVerify(expired);setError(expired?'Heart did not confirm this action. Refresh model memory before trying again; your draft and last confirmed model state are kept.':`${message(failure)} Your draft and last confirmed model state are kept.`);}}
    finally{clearTimeout(timer);controller.abort();if(token===revision.current){request.current=null;if(mounted.current)setWorking('');}}
  }
  const speechName=snapshot?.speech.checkpoint_id?(checkpoints.find(item=>item.id===snapshot.speech.checkpoint_id)?.name??snapshot.speech.checkpoint_id):'Speech model';
  const aiName=snapshot?.ai.model_name??snapshot?.ai.model_id??'Chat / delivery model';
  const aiHardware=snapshot?.ai.last_hardware;
  const loadedThreads=snapshot?.ai.model_loaded?snapshot.ai.loaded_cpu_threads:null,nextThreads=snapshot?.ai.effective_cpu_threads;
  const cpuOptimization=snapshot?.speech.cpu_optimization;
  const speechDevice=snapshot?.speech.device&&snapshot.speech.device!=='not loaded'?snapshot.speech.device:health?.device;
  const cpuSpeech=Boolean(speechDevice?.startsWith('cpu'));
  const precision=draft?.speech_cpu_mode??snapshot?.settings.speech_cpu_mode??'auto';
  const available=snapshot?.host_memory?.available_bytes,releaseBelow=snapshot?.host_memory?.speech_auto_release_below_bytes;
  const lowMemory=memoryBytes(available)&&memoryBytes(releaseBelow)&&available<releaseBelow;
  return <section id="model-memory" className="panel model-memory-settings" aria-label="Model memory and speed" aria-busy={locked}>
    <div className="panel-header"><h2 ref={heading} tabIndex={-1}><HardDrive size={18}/>Model memory and speed</h2><button className="icon-button" aria-label="Refresh model memory" disabled={!online||locked} onClick={()=>void load()}><RefreshCw size={16} className={loading?'spin':undefined}/></button></div>
    <div className="panel-content">
      <p>Choose how long speech and AI models stay in memory. Hot can make repeated use quicker; the first request still loads the model, and memory mode does not change its quality.</p>
      {!online&&<p className="notice" role="status">Connect Heart to load or save model memory preferences. Downloaded models stay on this computer.</p>}{loading&&!snapshot&&<p className="muted" role="status"><LoaderCircle size={15} className="spin"/>Loading model memory...</p>}
      {error&&<div className="notice error-text" role="alert"><p>{error}</p>{!snapshot&&<button type="button" className="button spaced" disabled={!online||locked} onClick={()=>void load()}><RefreshCw size={14}/>Retry model memory</button>}</div>}
      {snapshot&&<>
        {memoryBytes(available)&&<p className={lowMemory?'notice':'muted'} role="status">System RAM at last check · <strong>{memoryGiB(available)} available</strong>.
          {lowMemory&&<> Cold releases speech memory after each use. {busy?'Wait for current work to finish before freeing idle models.':`Choose ${advanced?'Release model memory':'Free up memory'} to unload idle models now.`}</>}
        </p>}
        <div data-advanced className="model-memory-status-grid" aria-label="Loaded model state">
          <div><span>Speech model</span><strong>{snapshot.speech.loaded?speechName:'No speech model loaded'}</strong><small>{snapshot.speech.busy?'Speech is running.':snapshot.speech.loaded?'Model weights are currently in memory.':'Loads when speech is next generated.'}</small>{snapshot.speech.alignment_loaded&&<small>Word timing model is also in memory.</small>}</div>
          <div><span>Chat and delivery AI</span><strong>{snapshot.ai.model_loaded?aiName:'No AI model loaded'}</strong><small>{snapshot.ai.busy?'AI is running.':snapshot.ai.model_loaded?'Model weights are currently in memory.':snapshot.ai.worker_running?'The runtime is idle without loaded model weights.':'Loads when local AI is next used.'}</small>{aiHardware&&<small>{snapshot.ai.model_loaded?'Loaded on':'Last ran on'} {aiDeviceNames[aiHardware.device]??aiHardware.device}{aiHardware.loaded_gpu_layers!==null&&aiHardware.loaded_gpu_layers>0?` · up to ${aiHardware.loaded_gpu_layers} GPU layers`:''}</small>}{aiHardware?.message&&<small>{aiHardware.message}</small>}{typeof loadedThreads==='number'&&loadedThreads>0&&<small>Current AI CPU threads: {loadedThreads}</small>}{typeof nextThreads==='number'&&nextThreads>0&&nextThreads!==loadedThreads&&<small>AI CPU threads (next load): {nextThreads}</small>}</div>
        </div>
        <form onSubmit={event=>void commit('save',event)}><fieldset disabled={!online||locked}>
          <div className="model-memory-fields">
            <label>Speech model memory<select aria-label="Speech model memory" value={draft?.speech_mode??snapshot.settings.speech_mode} onChange={event=>update({speech_mode:event.target.value as ResidencyMode})}>{choices.map(choice=><option key={choice.id} value={choice.id}>{choice.name}</option>)}</select><small>{choices.find(choice=>choice.id===draft?.speech_mode)?.description}{draft?.speech_mode==='auto'&&memoryBytes(releaseBelow)&&<> Mymio can release idle speech earlier when available system RAM falls below {memoryGiB(releaseBelow)}.</>}</small></label>
            <label>AI model memory<select aria-label="AI model memory" value={draft?.ai_mode??snapshot.settings.ai_mode} onChange={event=>update({ai_mode:event.target.value as ResidencyMode})}>{choices.map(choice=><option key={choice.id} value={choice.id}>{choice.name}</option>)}</select><small>{choices.find(choice=>choice.id===draft?.ai_mode)?.description}</small></label>
            {automatic&&<label data-advanced>Automatic idle timeout (minutes)<input aria-label="Automatic model idle timeout" disabled={!advanced} type="number" min={1} max={60} step={1} required value={draft?.idle_minutes??snapshot.settings.idle_minutes} onChange={event=>update({idle_minutes:Number(event.target.value)})}/><small>Shared timeout for models set to Automatic. Hot and Cold ignore this timeout.</small></label>}
          </div>
          <details data-advanced className="model-memory-advanced"><summary>Advanced speech CPU options</summary><p className="muted">OmniVoice uses full precision with native SDPA attention on CPU by default. Recommended mode skips unused padding when supported; Compatibility keeps the original processing layout. Experimental INT8 can reduce CPU generation time and memory use, with a possible change to pronunciation or voice matching.</p><label>Speech CPU precision<select aria-label="Speech CPU precision" aria-describedby="speech-cpu-precision-help" disabled={!advanced||!cpuSpeech} value={precision} onChange={event=>update({speech_cpu_mode:event.target.value as SpeechCpuMode})}><option value="auto">Full precision — recommended</option><option value="int8">Faster INT8 — experimental</option><option value="compatible">Full precision — compatibility</option></select><small id="speech-cpu-precision-help">Applies only to CPU speech. Saved changes apply to the next speech request. Switching between full-precision options keeps a loaded full-precision model. Switching to or from INT8 reloads the model for that request. Downloaded models stay on disk. Compare a private preview before using INT8 live.</small></label>{!cpuSpeech&&<p className="notice" role="status">Speech CPU precision is unavailable while speech uses {speechDevice&&speechDevice!=='not loaded'?speechDevice.toUpperCase():'an unavailable processor'}. Choose CPU in Processing device to use this option; your saved CPU preference is kept.</p>}{precision==='int8'&&<p className="notice" role="status">Experimental INT8 changes the model’s calculations. Listen for missing words, pronunciation and voice similarity before choosing it for your stream.</p>}<label>Speech CPU threads<input aria-label="Speech CPU threads" disabled={!advanced} type="number" min={0} max={64} step={1} required value={draft?.speech_cpu_threads??snapshot.settings.speech_cpu_threads??0} onChange={event=>update({speech_cpu_threads:Number(event.target.value)})}/><small>0 keeps Automatic. This computer reports {snapshot.cpu_count} logical CPU threads; larger choices are limited to the available hardware. Compare a private preview before choosing a limit. More threads can be slower and leave less CPU for streaming. This keeps your speech quality controls and precision choice.</small></label>{cpuSpeech&&cpuOptimization&&<p className="muted" role="status">Current CPU processing: {cpuModeLabels[cpuOptimization.mode]??'Status unavailable'}.{cpuOptimization.message&&<> {cpuOptimization.message}</>}</p>}</details>
          {draft&&<ModelComputeSettings device={draft.ai_device??'auto'} layers={draft.ai_gpu_layers??-1} threads={draft.ai_cpu_threads} logicalCpus={snapshot.cpu_count} audioThreads={draft.audio_cpu_threads??0} captionDevice={draft.caption_device??'cpu'} audio={snapshot.audio} enabled={advanced&&online&&!locked} change={update}/>}
          {invalid&&<p className="notice error-text" role="alert">{invalid}</p>}{busy&&<p className="notice" role="status">A model or training job is running. Wait for it to finish, then check saved memory settings before saving or releasing it. Your draft can stay here.</p>}{verify&&<p className="notice" role="status">The last action could not be confirmed. Use Check saved memory settings below to check its result. Your draft is kept.</p>}
          <div className="model-memory-controls"><button type="submit" className="button primary" disabled={!dirty||Boolean(invalid)||busy||verify}>{working==='save'?<LoaderCircle size={14} className="spin"/>:<Save size={14}/>}Save model memory</button>{dirty&&<button type="button" className="text-button" onClick={()=>{setDraft(snapshot.settings);setError('');setNotice('Model memory draft discarded.');}}>Discard memory draft</button>}<span className="muted" role="status">{dirty?<>{notice&&<>{notice} </>}Unsaved model memory changes</>:notice||<><Check size={13}/>Saved memory preferences loaded</>}</span></div>
        </fieldset></form>
        <div className="model-memory-controls"><button type="button" className="button" disabled={!online||locked||busy||verify} onClick={()=>void commit('release')}>{working==='release'?<LoaderCircle size={14} className="spin"/>:<HardDrive size={14}/>}<span data-simple>Free up memory</span><span data-advanced>Release model memory</span></button>{(verify||error||busy)&&<button type="button" className="button" disabled={!online||locked} onClick={()=>{heading.current?.focus({preventScroll:true});void load(true);}}>Check saved memory settings</button>}<button type="button" className="text-button" data-advanced disabled={!online||locked} onClick={()=>void load()}>Refresh loaded models</button></div>
      </>}
      <AdvancedViewNotice title="Fine-tune memory use">Advanced view includes idle timers, speech CPU precision, thread limits and loaded-model details. Changing views keeps your current preferences and unsaved draft.</AdvancedViewNotice>
      <p data-advanced className="model-memory-guidance muted">Chat and delivery analysis share one loaded AI model. Switching models may load a different model even in Hot mode. Cold releases model weights after use; Mymio, Python and the operating system still use memory. Downloaded files stay on disk.</p>
    </div>
  </section>;
}
