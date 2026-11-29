'use client';

import {api,type Job} from '@/lib/api';
import {busyJob,type YouTubeDownloader} from '@/lib/voice-import';
import {useEffect,useEffectEvent,useState} from 'react';

export function YouTubeDownloaderTools({downloader,disabled,onChanged}:{
  downloader:YouTubeDownloader;
  disabled:boolean;
  onChanged:()=>void;
}){
  const [job,setJob]=useState<Job|null>(null),[working,setWorking]=useState(false),[error,setError]=useState('');
  const active=busyJob(job);
  const refresh=useEffectEvent(onChanged);
  const jobId=job?.id;
  useEffect(()=>{
    if(!jobId||!active)return;
    let timer:ReturnType<typeof setTimeout>|undefined,controller:AbortController|undefined,stopped=false;
    async function check(){
      controller=new AbortController();
      const timeout=setTimeout(()=>controller?.abort(),8000);
      try{
        const result=await api<Job>(`/api/jobs/${encodeURIComponent(jobId!)}`,{signal:controller.signal});
        if(stopped)return;
        setError('');
        setJob(result);
        if(busyJob(result))timer=setTimeout(()=>void check(),1300);
        else refresh();
      }catch{
        if(!stopped){
          setError('Progress could not refresh. Mymio will check again shortly.');
          timer=setTimeout(()=>void check(),2500);
        }
      }finally{clearTimeout(timeout);}
    }
    timer=setTimeout(()=>void check(),700);
    return ()=>{stopped=true;clearTimeout(timer);controller?.abort();};
  },[active,jobId]);

  async function change(action:'update'|'restore'|'stop'){
    setWorking(true);
    setError('');
    try{
      const options={method:'POST',signal:AbortSignal.timeout(20000)};
      if(action==='restore'){
        await api<YouTubeDownloader>('/api/voice-import/runtime/downloader/restore',options);
        setJob(null);
        onChanged();
      }else{
        const route=action==='stop'?`/api/voice-import/runtime/install/${encodeURIComponent(jobId!)}/cancel`:'/api/voice-import/runtime/downloader';
        const result=await api<Job>(route,options);
        setJob(result);
        if(!busyJob(result))onChanged();
      }
    }catch(failure){
      setError(failure instanceof Error?failure.message:'The downloader could not be changed.');
    }finally{setWorking(false);}
  }

  const updated=downloader.version===downloader.available_version;
  return <details className="voice-import-range">
    <summary>YouTube troubleshooting</summary>
    <p>YouTube downloader {downloader.version}. Updating only replaces the tool that reads YouTube links.</p>
    <div className="voice-extraction-actions">
      {!updated&&<button type="button" className="button small" disabled={working||disabled||active} onClick={()=>void change('update')}>
        {downloader.update_installed?'Use verified update':'Update YouTube downloader'}
      </button>}
      {updated&&<button type="button" className="button small" disabled={working||disabled||active} onClick={()=>void change('restore')}>Use bundled downloader</button>}
      {active&&<button type="button" className="button small" disabled={working||job?.status==='cancelling'} onClick={()=>void change('stop')}>Stop update</button>}
    </div>
    {job&&<p role={job.status==='failed'?'alert':'status'}>{job.message}</p>}
    {error&&<p role="alert">{error}</p>}
  </details>;
}
