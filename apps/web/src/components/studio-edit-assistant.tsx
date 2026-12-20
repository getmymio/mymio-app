'use client';
import {useWorkField,oneOf} from '@/lib/studio-progress';

import {useEffect, useRef, useState} from 'react';
import {ListPlus, LoaderCircle} from 'lucide-react';
import {api} from '@/lib/api';
import {clock} from '@/lib/script';
import Link from './app-link';

type Cue={start:number;end:number;text:string};
type Passage={start:number;end:number;title:string};
type Suggestion={ranges:Passage[];model:string|null;considered:number;available:number;wording_match?:boolean;match?:'exact_quote'};

export function StudioEditAssistant({cues,language,onApply,workKey}:{workKey:string;cues:Cue[];language?:string;onApply:(ranges:Passage[])=>boolean}){
  const [brief,setBrief]=useWorkField(workKey+'brief',''),[target,setTarget]=useWorkField(workKey+'length',30);
  const [busy,setBusy]=useState(false),[problem,setProblem]=useState(''),[needsModel,setNeedsModel]=useState(false);
  const [result,setResult]=useState<Suggestion|null>(null),[applied,setApplied]=useState(false);
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>{setResult(null);setProblem('');setBusy(false);setApplied(false);setNeedsModel(false);
    return ()=>{controller.current?.abort();controller.current=null;};
  },[cues,language]);
  function stop(){
    controller.current?.abort();controller.current=null;setBusy(false);
  }
  function clear(){setResult(null);setApplied(false);setNeedsModel(false);setProblem('');}
  async function suggest(){
    if(busy||!cues.length||brief.trim().length<3)return;
    const request=new AbortController();controller.current=request;setBusy(true);clear();
    try{
      const value=await api<Suggestion>('/api/studio/video/edit-brief',{method:'POST',signal:request.signal,
        body:JSON.stringify({brief:brief.trim(),target,cues:cues.map(({start,end,text})=>({start,end,text})),language:language||'auto'})});
      if(controller.current===request)setResult(value);
    }catch(error){
      if(controller.current!==request||request.signal.aborted)return;
      setProblem(error instanceof Error?error.message:'The edit suggestion could not be prepared.');
      setNeedsModel((error as {status?:number})?.status===409);
    }finally{if(controller.current===request){controller.current=null;setBusy(false);}}
  }
  return <details className="studio-brief"><summary>Describe a highlight with AI</summary>
    <form onSubmit={event=>{event.preventDefault();void suggest();}}>
      <label>What should the clip show?<textarea value={brief} maxLength={400} disabled={busy}
        placeholder={'Find where I said “one round left”.'} onChange={event=>{setBrief(event.target.value);clear();}}/></label>
      <label>Clip length limit<select value={target} disabled={busy} onChange={event=>{setTarget(Number(event.target.value));clear();}}>
        {[15,30,60].map(value=><option key={value} value={value}>{value} seconds</option>)}</select></label>
      <div className="studio-brief-actions"><button type="submit" className="button primary" disabled={busy||!cues.length||brief.trim().length<3}>{busy?<LoaderCircle size={15} className="spin"/>:<ListPlus size={15}/>}Suggest a cut</button>
        {busy&&<><span role="status">Looking for the matching passage…</span><button type="button" className="text-button" onClick={stop}>Stop</button></>}</div>
      {problem&&<p role="alert">{problem} {needsModel&&<Link className="text-button" href="/streamer/?tab=chat">Open Chat persona</Link>}</p>}
    </form>
    {result&&<div className="studio-brief-results" aria-live="polite">
      {result.model&&<small>{result.model} · Reviewed {result.considered} of {result.available} passages</small>}
      {result.match==='exact_quote'&&<p>Found the exact phrase in the transcript.</p>}
      {result.wording_match&&<p>The model picked an unrelated line. This passage matches the wording in your brief.</p>}
      {result.ranges.length?<><ol>{result.ranges.map(r=><li key={r.start}><strong>{clock(r.start)}–{clock(r.end)}</strong> {r.title}</li>)}</ol>
        <button className="button" disabled={applied} onClick={()=>setApplied(onApply(result.ranges))}>{applied?'Added to your edit':'Add suggested passages to edit'}</button></>
        :<p>No matching passage fit this brief and length. Try a phrase you remember or choose a transcript passage.</p>}
    </div>}
  </details>;
}
