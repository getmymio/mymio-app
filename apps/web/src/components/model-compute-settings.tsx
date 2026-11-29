'use client';

import {useCallback,useEffect,useRef,useState} from 'react';
import {Download,LoaderCircle,RefreshCw,Square} from 'lucide-react';
import {api,type Job} from '@/lib/api';
import {AI_DEVICES_PATH,VULKAN_AI_INSTALL_PATH,type OptionalVulkan} from '@/lib/ai-hardware';

export type AiDevice='auto'|'cpu'|'cuda'|'vulkan'|'hip'|'sycl'|'metal';
export type CaptionDevice='cpu'|'auto';
type AiGpu=Exclude<AiDevice,'auto'|'cpu'>;
export const aiDeviceNames:Record<AiDevice,string>={auto:'Automatic',cpu:'CPU',cuda:'NVIDIA CUDA',vulkan:'Vulkan',hip:'AMD ROCm / HIP',sycl:'Intel SYCL',metal:'Apple Metal'};
const gpuChoices:AiGpu[]=['cuda','vulkan','hip','sycl','metal'];
export type AudioComputeStatus={device:'cpu';effective_cpu_threads:number;requested_cpu_threads:number;caption_message?:string;models:{id:string;name:string;runtime:string}[];message:string;gpu_message:string};
type AiHardwareStatus={runtime_available:boolean;message:string|null;cpu_name:string|null;effective_device:AiDevice|null;gpu_backends:{id:AiGpu;available:boolean;reason:string|null;devices:{name:string;description:string}[]}[];optional_vulkan?:OptionalVulkan};
const jobRunning=(job:Job|null):job is Job=>Boolean(job&&['queued','running','cancelling'].includes(job.status));
type Action='check'|'prepare'|'cancel';

type Props={device:AiDevice;layers:number;threads:number;logicalCpus:number;audioThreads:number;captionDevice:CaptionDevice;audio?:AudioComputeStatus;
  enabled:boolean;change:(patch:{ai_device?:AiDevice;ai_gpu_layers?:number;ai_cpu_threads?:number;audio_cpu_threads?:number;caption_device?:CaptionDevice})=>void};

export function ModelComputeSettings({device,layers,threads,logicalCpus,audioThreads,captionDevice,audio,enabled,change}:Props){
  const [hardware,setHardware]=useState<AiHardwareStatus|null>(null),[action,setAction]=useState<Action|null>(null),[error,setError]=useState('');
  const [job,setJob]=useState<Job|null>(null),[stoppingJob,setStoppingJob]=useState(''),[needsCheck,setNeedsCheck]=useState(false);
  const [pollError,setPollError]=useState('');
  const request=useRef<AbortController|null>(null);
  const refreshedJob=useRef<string|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);

  const run=useCallback(async(mode:Action,jobId?:string)=>{
    if(request.current||!enabled)return;
    const controller=new AbortController();request.current=controller;
    const deadline=AbortSignal.timeout(20_000);
    const signal=AbortSignal.any([controller.signal,deadline]);
    setError('');setAction(mode);
    try{
      if(mode==='check'){
        const value=await api<AiHardwareStatus>(AI_DEVICES_PATH,{signal});
        if(controller.signal.aborted)return;
        const latest=value.optional_vulkan?.job??null;
        if(latest?.status==='complete')refreshedJob.current=latest.id;
        setHardware(value);setJob(latest);setNeedsCheck(false);setPollError('');
      }else{
        const path=mode==='prepare'?VULKAN_AI_INSTALL_PATH:`/api/chat/jobs/${encodeURIComponent(jobId!)}/cancel`;
        const value=await api<Job>(path,{method:'POST',signal});
        if(controller.signal.aborted)return;
        setJob(value);setPollError('');setStoppingJob(mode==='cancel'?value.id:'');
      }
    }catch(failure){
      if(controller.signal.aborted)return;
      if(mode==='prepare')setNeedsCheck(true);
      setError(deadline.aborted?(mode==='check'?'The AI device check timed out. Check again or use CPU.':'Heart did not confirm the request. Check AI devices to see the saved preparation status.'):
        failure instanceof Error?failure.message:'The Vulkan AI request did not finish. Check AI devices and try again.');
    }finally{
      if(request.current===controller){request.current=null;if(!controller.signal.aborted)setAction(null);}
    }
  },[enabled]);

  const activeId=jobRunning(job)?job.id:null;
  useEffect(()=>{
    if(!activeId||!enabled||action)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function poll(){
      try{
        const value=await api<Job>(`/api/jobs/${encodeURIComponent(activeId!)}`,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10_000)])});
        if(controller.signal.aborted)return;
        setJob(value);setPollError('');
        if(jobRunning(value))timer=setTimeout(poll,1000);
      }catch(failure){
        if(controller.signal.aborted)return;
        if((failure as {status?:number})?.status===404){
          setPollError('This preparation status is no longer available. Check AI devices for the current state.');
          setJob(null);setNeedsCheck(true);return;
        }
        setPollError('Preparation status could not be read. Mymio will check again.');
        timer=setTimeout(poll,2500);
      }
    }
    timer=setTimeout(poll,500);
    return()=>{clearTimeout(timer);controller.abort();};
  },[activeId,enabled,action]);

  useEffect(()=>{
    if(!enabled||action||job?.status!=='complete'||refreshedJob.current===job.id)return;
    refreshedJob.current=job.id;
    void run('check');
  },[enabled,action,job,run]);

  const vulkan=hardware?.optional_vulkan;
  const stopping=job?.status==='cancelling'||Boolean(activeId&&stoppingJob===activeId)||action==='cancel';
  const size=vulkan?.size_bytes?` · about ${Math.ceil(vulkan.size_bytes/1024**2)} MB`:'';

  return <>
    <details data-advanced className="model-memory-advanced">
      <summary>AI processor and threads</summary>
      <div className="model-memory-fields">
        <label>AI processor<select aria-label="AI processor" disabled={!enabled} value={device} onChange={event=>change({ai_device:event.target.value as AiDevice})}>
          <option value="auto">Automatic</option><option value="cpu">CPU only</option>
          {gpuChoices.map(id=>{const ready=hardware?.gpu_backends.find(row=>row.id===id)?.available;return <option key={id} value={id} disabled={!ready}>{aiDeviceNames[id]}{ready?'':hardware?' · unavailable':' · check hardware'}</option>;})}
        </select><small>Applies to local persona replies, moderation, text repair, speaking styles and voice settings advice. Automatic respects CPU only in Processor settings.</small></label>
        <label>AI CPU threads<input aria-label="AI CPU threads" disabled={!enabled} type="number" min={0} max={64} step={1} required value={threads} onChange={event=>change({ai_cpu_threads:Number(event.target.value)})}/><small>0 chooses the thread budget automatically. This computer reports {logicalCpus} logical CPU threads. The runtime caps the setting to the available threads.</small></label>
        <label>AI GPU layers<input aria-label="AI GPU layers" disabled={!enabled||device==='cpu'} type="number" min={-1} max={128} step={1} required value={layers} onChange={event=>change({ai_gpu_layers:Number(event.target.value)})}/><small>-1 puts all supported layers on the GPU. Use fewer layers if graphics memory is limited, or 0 for CPU only. A CPU fallback keeps these tasks available.</small></label>
      </div>
      <button type="button" className="button small" disabled={!enabled||Boolean(action)} onClick={()=>void run('check')}>{action==='check'?<LoaderCircle size={15} className="spin"/>:<RefreshCw size={15}/>}Check AI devices</button>
      {error&&<p className="notice" role="alert">{error}</p>}
      {hardware&&<div aria-label="AI hardware check" role="region"><p role="status">{hardware.message??(hardware.effective_device?`Saved settings will use ${aiDeviceNames[hardware.effective_device]}.`:'The AI runtime could not be verified.')}</p><dl className="settings-list">
        {hardware.cpu_name&&<div><dt>CPU</dt><dd>{hardware.cpu_name}</dd></div>}
        {hardware.gpu_backends.map(row=><div key={row.id}><dt>{aiDeviceNames[row.id]}</dt><dd>{row.available?row.devices.map(item=>item.description||item.name).join(', ')||'Available':row.reason}</dd></div>)}
      </dl></div>}
      {vulkan&&<section aria-label="Optional Vulkan AI runtime">
        <p role="status">{action==='prepare'?'Starting Vulkan AI preparation…':activeId&&job?job.message:vulkan.message}</p>
        {job&&activeId&&<>
          <progress max={100} value={job.progress??undefined} aria-label="Vulkan AI preparation progress"/>
          <button type="button" className="button small" disabled={!enabled||Boolean(action)||stopping} onClick={()=>void run('cancel',activeId)}><Square size={14}/>{stopping?'Stopping preparation…':'Cancel preparation'}</button>
        </>}
        {pollError&&<p className="notice" role="alert">{pollError}</p>}
        {job?.status==='failed'&&<p className="notice" role="alert">{job.message}</p>}
        {job?.status==='cancelled'&&<p role="status">{job.message}</p>}
        {vulkan.supported&&vulkan.installable&&!vulkan.available&&!activeId&&
          <button type="button" className="button small" disabled={!enabled||Boolean(action)||needsCheck} onClick={()=>void run('prepare')}><Download size={15}/>{vulkan.installed?'Retry Vulkan AI preparation':'Prepare Vulkan AI runtime'}{size}</button>}
        {vulkan.available&&<p className="muted">Choose Vulkan above and save to use it for AI.</p>}
        {vulkan.source_url&&<p className="muted"><a href={vulkan.source_url} target="_blank" rel="noreferrer">Vulkan AI runtime source</a></p>}
      </section>}
      <p className="muted">Setup can install a CPU runtime for local AI. GPU acceleration needs a compatible GGUF build and graphics driver. Vulkan speech uses a separate runtime. If your GPU is unavailable, choose CPU or a lighter model. <a href="https://github.com/abetlen/llama-cpp-python#installation-configuration" target="_blank" rel="noreferrer">GGUF hardware build options</a></p>
    </details>
    <details data-advanced className="model-memory-advanced">
      <summary>Recording analysis and word timing</summary>
      <label>Audio analysis CPU threads<input aria-label="Audio analysis CPU threads" disabled={!enabled} type="number" min={0} max={8} step={1} required value={audioThreads} onChange={event=>change({audio_cpu_threads:Number(event.target.value)})}/><small>0 uses the automatic budget. An explicit limit also caps CPU workers used for media import.</small></label>
      <label>Whisper Tiny caption processor<select aria-label="Whisper Tiny caption processor" disabled={!enabled} value={captionDevice} onChange={event=>change({caption_device:event.target.value as CaptionDevice})}>
        <option value="cpu">CPU · leaves graphics memory for speech</option><option value="auto">Try a compatible GPU, then CPU</option>
      </select><small>Applies to Whisper Tiny word timing. Media import and the Whisper Base caption engine use their own CPU workers.</small></label>
      {audio&&<>
        <p>{audio.message}</p>{audio.caption_message&&<p>{audio.caption_message}</p>}<p className="muted">{audio.gpu_message}</p>
        <details><summary>Models and runtimes</summary><dl className="settings-list">{audio.models.map(model=><div key={model.id}><dt>{model.name}</dt><dd>{model.runtime}</dd></div>)}</dl></details>
      </>}
    </details>
  </>;
}
