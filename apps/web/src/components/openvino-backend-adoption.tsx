'use client';

import {useCallback,useEffect,useRef,useState} from 'react';
import {Check,LoaderCircle,RefreshCw} from 'lucide-react';
import {api} from '@/lib/api';
import {checkedSpeechBackendStatus,openvinoRuntime,type SpeechBackendStatus} from '@/lib/speech-backends';

const ENDPOINT='/api/settings/speech-backend';
export function OpenVinoBackendAdoption({trialId,profileName}:{trialId:string;profileName:string}){
  const [snapshot,setSnapshot]=useState<SpeechBackendStatus|null>(null),[working,setWorking]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[verify,setVerify]=useState(false);
  const mounted=useRef(false),request=useRef<AbortController|null>(null),revision=useRef(0),workingRef=useRef(working);
  workingRef.current=working;
  const check=useCallback(async()=>{
    if(workingRef.current&&workingRef.current!=='check')return;
    const token=++revision.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    const timer=setTimeout(()=>controller.abort(),12000);workingRef.current='check';setWorking('check');setError('');
    try{const value=checkedSpeechBackendStatus(await api<unknown>(ENDPOINT,{signal:controller.signal}));if(mounted.current&&token===revision.current&&!controller.signal.aborted){setSnapshot(value);setVerify(false);}}
    catch(reason){if(mounted.current&&token===revision.current)setError(reason instanceof Error?reason.message:'Backend readiness could not be checked.');}
    finally{clearTimeout(timer);if(mounted.current&&token===revision.current){workingRef.current='';setWorking('');}}
  },[]);
  useEffect(()=>{mounted.current=true;void check();return()=>{mounted.current=false;revision.current++;request.current?.abort();};},[check,trialId]);
  const optimized=snapshot?openvinoRuntime(snapshot):null;
  const prepared=Boolean(optimized?.variants.some(row=>row.source_trial_id===trialId&&row.state==='ready'));
  const canPrepare=Boolean(snapshot?.runtimes?.openvino&&!prepared&&!working&&!verify);
  async function prepare(){
    if(!canPrepare||workingRef.current)return;
    const token=++revision.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    const timer=setTimeout(()=>controller.abort(),180000);workingRef.current='prepare';setWorking('prepare');setError('');setNotice('');
    try{
      const value=checkedSpeechBackendStatus(await api<unknown>(`${ENDPOINT}/openvino/provision`,{method:'POST',body:JSON.stringify({trial_id:trialId}),signal:controller.signal}));
      if(!mounted.current||token!==revision.current)return;
      setSnapshot(value);setVerify(false);setNotice('Optimized model prepared. Your saved speech backend has not changed.');
      window.dispatchEvent(new Event('mymio-speech-backend-status'));
    }catch(reason){if(mounted.current&&token===revision.current){setVerify(true);setError(`${reason instanceof Error?reason.message:'This optimized model could not be prepared.'} Check backend readiness before retrying.`);}}
    finally{clearTimeout(timer);if(mounted.current&&token===revision.current){workingRef.current='';setWorking('');}}
  }
  return <section className="openvino-promotion" aria-label="Use completed OpenVINO model"><h3>Next: use this optimized model</h3><p>Listen to both {profileName} recordings above. Making this result available reuses the completed local files; it does not install tools or switch your speech backend.</p>
    {error&&<p className="notice" role="alert">{error}</p>}
    {prepared?<><p role="status"><Check size={15}/>This optimized model is ready in Speech backend.</p><a className="button primary" href="#speech-backend">Choose OpenVINO in Speech backend</a><p className="muted">Select the prepared model there if needed, then save OpenVINO to activate it. The PyTorch default changes only when you save a backend choice.</p></>:<button type="button" className="button primary" disabled={!canPrepare} onClick={()=>void prepare()}>{working==='prepare'?<LoaderCircle size={15} className="spin"/>:<Check size={15}/>}Make available as speech backend</button>}
    {notice&&<p role="status">{notice}</p>}
    <button type="button" className="button small" disabled={Boolean(working)} onClick={()=>void check()}><RefreshCw size={14}/>{working==='check'?'Checking backend readiness…':'Check backend readiness'}</button>
    {!snapshot?.runtimes?.openvino&&snapshot&&<p className="muted">{optimized?.message}</p>}
  </section>;
}
