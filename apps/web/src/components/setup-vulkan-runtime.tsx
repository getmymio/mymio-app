'use client';

import {useCallback,useEffect,useRef,useState} from 'react';
import Link from '@/components/app-link';
import {AI_DEVICES_PATH,VULKAN_AI_JOB,type OptionalVulkan} from '@/lib/ai-hardware';
import {api,type Job} from '@/lib/api';

type Props={online:boolean;busy:boolean;job:Job|null;prepare:()=>void;onClose:()=>void};

export function SetupVulkanRuntime({online,busy,job,prepare,onClose}:Props){
  const [runtime,setRuntime]=useState<OptionalVulkan|null>(null);
  const [checking,setChecking]=useState(false),[error,setError]=useState('');
  const request=useRef<AbortController|null>(null);
  const installedJob=job?.status==='complete'&&(job.kind===VULKAN_AI_JOB||job.kind==='chat:runtime')?job.id:null;

  const readStatus=useCallback(async(checkDevice=false)=>{
    request.current?.abort();
    const controller=new AbortController();request.current=controller;
    const deadline=AbortSignal.timeout(checkDevice?20_000:8_000);
    const signal=AbortSignal.any([controller.signal,deadline]);
    setChecking(true);setError('');
    try{
      const status=checkDevice?(await api<{optional_vulkan?:OptionalVulkan}>(AI_DEVICES_PATH,{signal})).optional_vulkan
        :await api<OptionalVulkan>(`${AI_DEVICES_PATH}/vulkan`,{signal});
      if(!status)throw new Error('Vulkan setup status is unavailable. You can continue using CPU.');
      if(!controller.signal.aborted)setRuntime(status);
    }catch(error){
      if(!controller.signal.aborted)setError(deadline.aborted?'The Vulkan check timed out. Try again or continue using CPU.':error instanceof Error?error.message:'Vulkan setup status is unavailable. You can continue using CPU.');
    }finally{
      if(request.current===controller){request.current=null;setChecking(false);}
    }
  },[]);

  useEffect(()=>{
    if(!online){setRuntime(null);setChecking(false);return;}
    void readStatus();
    return()=>{request.current?.abort();request.current=null;};
  },[online,installedJob,readStatus]);

  const download=runtime?.size_bytes?` · about ${Math.round(runtime.size_bytes/1e6)} MB`:'';
  const previousFailure=runtime?.job?.status==='failed'&&runtime.job.id!==job?.id?runtime.job.message:null;

  return <details className="setup-vulkan-runtime" aria-label="Vulkan AI setup">
    <summary>Graphics acceleration for local AI</summary>
    <div className="setup-vulkan-content" aria-busy={checking}>
      <p>Optional for persona replies, moderation and other local AI tasks. Vulkan needs the regular local AI engine, Windows x64, and a compatible AMD, Intel or NVIDIA graphics driver. CPU is available without this download.</p>
      {checking&&<p role="status">Checking Vulkan setup…</p>}
      {!checking&&runtime&&<p role="status">{runtime.message}</p>}
      {!checking&&!runtime&&!error&&!online&&<p role="status">Start Mymio to check Vulkan setup.</p>}
      {error&&<p role="alert">{error}</p>}
      {previousFailure&&<p>{previousFailure}</p>}
      {runtime?.installable&&!runtime.installed&&!runtime.available&&<button type="button" className="button" disabled={!online||busy||checking||Boolean(error)} onClick={prepare}>Prepare Vulkan AI runtime{download}</button>}
      {runtime?.installed&&<button type="button" className="button" disabled={!online||busy||checking} onClick={()=>void readStatus(true)}>Check Vulkan device</button>}
      {error&&!runtime?.installed&&<button type="button" className="button" disabled={!online||checking} onClick={()=>void readStatus()}>Retry Vulkan status</button>}
      {(runtime?.installed||runtime?.available)&&<Link href="/settings/#model-memory" onClick={onClose}>Open AI processor settings</Link>}
      {runtime?.source_url&&<a href={runtime.source_url} target="_blank" rel="noreferrer">Vulkan runtime source</a>}
    </div>
  </details>;
}
