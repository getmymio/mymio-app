'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {AudioLines,Check,Download,LoaderCircle} from 'lucide-react';
import {API,api,type Job} from '@/lib/api';
import type {ImportConfig,ImportRuntime} from '@/lib/voice-import';
import {validStudioId} from '@/lib/studio-video';
import {ChatDialog} from './chat-dialog';

const models=['whisper-base','whisper-small','whisper-tiny'];
const available=(runtime:ImportRuntime)=>models.map(id=>runtime.models.find(m=>m.id===id&&m.ready)).find(Boolean);
const toolsReady=(runtime:ImportRuntime)=>(runtime.python_ready??runtime.ready)&&(runtime.packages_ready??runtime.ready);
const ready=(runtime:ImportRuntime)=>toolsReady(runtime)&&!!available(runtime);
const message=(error:unknown)=>error instanceof Error?error.message:'Studio could not check the speech tools. Try again.';
const pending=(job:Job)=>job.status==='queued'||job.status==='running';

export function StudioSpeechSetup({needed,onReady,voiceCommand=false,liveCaptions=false}:{needed:boolean;onReady:()=>void;voiceCommand?:boolean;liveCaptions?:boolean}){
  const key=(voiceCommand?'mymio:voice-command-setup:v1:':'mymio:studio-speech-setup:v1:')+API;
  const defaultModel=voiceCommand?'whisper-tiny':'whisper-base';
  const setupTitle=liveCaptions?'Set up live captions':voiceCommand?'Set up voice commands':'Set up speech analysis';
  const readyTitle=liveCaptions?'Live captions are ready':voiceCommand?'Voice commands are ready':'Speech analysis is ready';
  const readyMessage=liveCaptions?'Speech tools are ready. Choose Arm microphone in Live when you want to start.':
    voiceCommand?'Speech tools are ready. Choose Arm voice command to begin listening.':'Speech tools are ready. Choose Analyze speech when you want to transcribe.';
  const [open,setOpen]=useState(false),[runtime,setRuntime]=useState<ImportRuntime|null>(null);
  const [checking,setChecking]=useState(false),[starting,setStarting]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [jobId,setJobId]=useState<string|null>(null),[job,setJob]=useState<Job|null>(null),[stopping,setStopping]=useState(false);
  const [attempt,setAttempt]=useState(0),[recovered,setRecovered]=useState(false);
  const onReadyRef=useRef(onReady);onReadyRef.current=onReady;
  const setupPanel=useRef<HTMLElement>(null);
  useEffect(()=>{if(needed){setRecovered(false);setNotice('');setupPanel.current?.scrollIntoView({block:'nearest'});}},[needed]);
  const saveJob=(id:string|null)=>{setJobId(id);try{if(id)localStorage.setItem(key,id);else localStorage.removeItem(key);}catch{}};
  useEffect(()=>{try{const id=localStorage.getItem(key);if(validStudioId(id))setJobId(id);}catch{}},[key]);
  const fetchRuntime=useCallback(async(signal:AbortSignal)=>{
    const config=await api<ImportConfig>('/api/voice-import/config',{signal});
    if(!config.runtime||!Array.isArray(config.runtime.models))throw new Error('The shared media tools could not report which models are installed.');
    return config.runtime;
  },[]);
  useEffect(()=>{
    if(!open||jobId)return;
    const ctl=new AbortController();setChecking(true);setError('');
    void fetchRuntime(ctl.signal).then(r=>{if(!ctl.signal.aborted){setRuntime(r);if(ready(r)){setRecovered(true);onReadyRef.current();}}})
      .catch(e=>{if(!ctl.signal.aborted)setError(message(e));}).finally(()=>{if(!ctl.signal.aborted)setChecking(false);});
    return()=>ctl.abort();
  },[open,jobId,attempt,fetchRuntime]);
  useEffect(()=>{
    if(!jobId)return;
    const id=jobId,ctl=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function poll(){
      try{
        const task=await api<Job>('/api/jobs/'+id,{signal:ctl.signal});if(ctl.signal.aborted)return;
        setJob(task);setError('');
        if(pending(task)){timer=setTimeout(poll,1300);return;}
        if(task.status==='complete'||task.status==='completed'){
          const actual=await fetchRuntime(ctl.signal);if(ctl.signal.aborted)return;
          setRuntime(actual);
          if(ready(actual)){setRecovered(true);setNotice(readyMessage);onReadyRef.current();}
          else setNotice('The shared setup finished. Review the remaining speech tools before retrying.');
        }else setNotice(task.message||'Setup stopped before the tools were ready. You can retry here.');
        saveJob(null);
      }catch(e){
        if(ctl.signal.aborted)return;
        if((e as {status?:number})?.status===404){saveJob(null);setNotice('That setup is no longer in task history. Check the installed tools before retrying.');}
        else{setError('Setup status is temporarily unavailable. Studio will check again automatically.');timer=setTimeout(poll,3000);}
      }
    }
    void poll();return()=>{ctl.abort();clearTimeout(timer);};
  },[jobId,fetchRuntime,readyMessage,key]);
  async function install(){
    if(!runtime||jobId||starting||ready(runtime))return;
    setStarting(true);setError('');setNotice('');
    try{
      const modelIds=available(runtime)?[]:[defaultModel];
      const task=await api<Job>('/api/voice-import/runtime/install',{method:'POST',body:JSON.stringify({model_ids:modelIds})});
      if(!validStudioId(task.id))throw new Error('Setup started without a valid task receipt. Check the installed tools before retrying.');
      setJob(task);saveJob(task.id);setOpen(false);
    }catch(e){setError(message(e));}finally{setStarting(false);}
  }
  async function cancel(){
    if(!jobId||stopping)return;
    setStopping(true);
    try{await api('/api/voice-import/runtime/install/'+jobId+'/cancel',{method:'POST'});}
    catch(e){setError(message(e));}finally{setStopping(false);}
  }
  const hadModel=runtime?available(runtime):undefined;
  const chosen=hadModel??runtime?.models.find(m=>m.id===defaultModel);
  const bytes=chosen?.size_bytes??chosen?.bytes;
  if(!needed&&!jobId&&!notice&&!open&&!recovered)return null;
  return <>
    <aside className="sve-speech-setup" ref={setupPanel} aria-label="Speech recognition setup">
      {jobId?<><LoaderCircle size={17} className="spin"/><div><strong>{voiceCommand?'Setting up voice commands':'Setting up speech analysis'}</strong><p role="status">{error||job?.message||'Checking download progress…'}</p>{typeof job?.progress==='number'&&<div className="sve-job-progress"><progress aria-label="Speech setup progress" max={100} value={job.progress}/><span>{Math.round(job.progress)}%</span></div>}</div><button className="button" disabled={stopping} onClick={()=>void cancel()}>{stopping?'Stopping…':'Stop shared setup'}</button></>:
      <>{recovered?<Check size={17}/>:<AudioLines size={17}/>}<div><strong>{recovered?readyTitle:'Local speech recognition'}</strong><p role="status">{notice||(recovered?readyMessage:voiceCommand?'Install the local recognizer to hear the capture command.':'Install the local speech tools to find highlights and generate captions. Manual cuts and exports are available.')}</p></div>{recovered?<button className="button" onClick={()=>{setRecovered(false);setNotice('');}}>Done</button>:<button className="button" onClick={()=>{setOpen(true);setRuntime(null);}}><Download size={15}/>{setupTitle}</button>}</>}
    </aside>
    <ChatDialog id={voiceCommand?'studio-voice-command-setup':'studio-speech-setup'} title={setupTitle} eyebrow={liveCaptions?'LIVE':'STUDIO'} size="compact" open={open} onClose={()=>{if(!starting)setOpen(false);}}>
      {checking?<p role="status">Checking local tools and models…</p>:runtime&&<>
        <p>{liveCaptions?'Mymio transcribes on this computer using the same CPU tools as media import.':voiceCommand?'Mymio listens for the command on this computer using the same CPU tools as media import.':'Studio transcribes speech on this computer. Setup uses the same CPU tools as media import.'}</p>
        <ul className="sve-setup-list"><li><strong>Shared CPU media tools</strong><span>{toolsReady(runtime)?'Installed':'Download media libraries and their dependencies'}</span></li>
          <li><strong>{chosen?.name??(voiceCommand?'Multilingual Whisper Tiny':'Multilingual Whisper Base')}</strong><span>{hadModel?'Installed':typeof bytes==='number'?Math.ceil(bytes/1024**2)+' MiB of model files':'Model download required'}</span></li></ul>
        {!toolsReady(runtime)&&<details><summary>Libraries included in the shared runtime</summary><p>faster-whisper, ONNX Runtime, sherpa-onnx, yt-dlp, NumPy, SciPy, SoundFile and the Hugging Face client. Package sizes vary by system.</p></details>}
        {runtime.installing&&<p>A shared media setup is already running. Let it finish, then check again.</p>}
      </>}
      {error&&<p role="alert" className="sve-warning">{error}</p>}
      <div className="sve-actions sve-setup-actions">
        {runtime&&ready(runtime)?<button className="button primary" onClick={()=>setOpen(false)}>{voiceCommand?'Back to voice command':'Back to editor'}</button>:
        <>{runtime&&chosen&&!checking&&!runtime.installing&&<button className="button primary" disabled={starting} onClick={()=>void install()}><Download size={15}/>{starting?'Starting…':'Install speech tools'}</button>}
          {(!runtime||runtime.installing||!chosen)&&!checking&&<button className="button" onClick={()=>setAttempt(n=>n+1)}>Check again</button>}
          <button className="button" disabled={starting} onClick={()=>setOpen(false)}>{voiceCommand?'Back':'Keep editing'}</button></>}
      </div>
    </ChatDialog>
  </>;
}
