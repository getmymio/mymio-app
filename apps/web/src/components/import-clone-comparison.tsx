'use client';

import {useEffect,useRef,useState} from 'react';
import {api,mediaUrl,type Synthesis} from '@/lib/api';
import {importPreviewPrompt,importTime,type ImportCandidate} from '@/lib/voice-import';

type Props={importId:string;language:string|null;first:ImportCandidate;second:ImportCandidate;disabled:boolean;saved:ReadonlySet<string>;onReview:(id:string)=>void};
type Measurement={status:'unavailable';message:string}|{
  status:'complete';
  recognition:{text:string;expected_word_count:number;substitutions:number;deletions:number;insertions:number;exact_normalized_match:boolean};
  speaker:{available:boolean;cosine_similarity:number|null};
  signal:{longest_internal_silence_seconds:number};
  flags:Array<{code:string;reason:string}>;
};
type Comparison=Synthesis & {measurement?:Measurement};

function ComparisonEvidence({value}:{value:Measurement}){
  if(value.status==='unavailable')return <p role="status">{value.message}</p>;
  const words=value.recognition;
  const differences=words.deletions+words.substitutions+words.insertions;
  return <div className="voice-comparison-evidence">
    <strong>{words.exact_normalized_match?'Recognizer heard the expected words':`${differences} word ${differences===1?'difference':'differences'} in the automatic transcript`}</strong>
    <p>{words.text||'The recognizer returned no words.'}</p>
    {value.speaker.available&&value.speaker.cosine_similarity!==null&&
      <p>Acoustic similarity to this reference {value.speaker.cosine_similarity.toFixed(2)}</p>}
    {value.signal.longest_internal_silence_seconds>=.25&&
      <p>Longest pause within the sentence {value.signal.longest_internal_silence_seconds.toFixed(2)} s</p>}
    {value.flags.some(item=>item.code!=='recognition_mismatch')&&<ul>
      {value.flags.filter(item=>item.code!=='recognition_mismatch').map(item=><li key={item.code+item.reason}>{item.reason}</li>)}
    </ul>}
  </div>;
}

export function ImportCloneComparison({importId,language,first,second,disabled,saved,onReview}:Props){
  const [sentence,setSentence]=useState(()=>importPreviewPrompt('',language));
  const [measure,setMeasure]=useState(false);
  const [results,setResults]=useState<Comparison[]>([]),[stage,setStage]=useState<number|null>(null),[error,setError]=useState('');
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);

  async function compare(){
    const controller=new AbortController();
    active.current=controller;
    setResults([]);
    setError('');
    try{
      for(const [index,candidate] of [first,second].entries()){
        setStage(index+1);
        const result=await api<Comparison>(`/api/voice-import/imports/${encodeURIComponent(importId)}/preview`,{
          method:'POST',signal:controller.signal,
          body:JSON.stringify({candidate_id:candidate.id,text:sentence.trim(),quality:'quick',seed:672031,...(measure?{measure:true}:{})}),
        });
        if(controller.signal.aborted)return;
        if(!result.audio_url)throw new Error('The speech engine returned no playable sample.');
        setResults(previous=>[...previous,result]);
      }
    }catch(failure){
      if(!controller.signal.aborted)setError(failure instanceof Error?failure.message:'The comparison could not finish.');
    }finally{
      if(active.current===controller){active.current=null;setStage(null);}
    }
  }

  return <details className="voice-extraction-evidence voice-clone-audition">
    <summary>Compare the two leading recordings</summary>
    <p>Both takes speak the same sentence with matching quick-test settings. Listen for clear words and which take sounds most like the speaker.</p>
    <label>Comparison sentence
      <textarea rows={2} maxLength={500} value={sentence} disabled={stage!==null||disabled} onChange={event=>{setSentence(event.target.value);setResults([]);}}/>
    </label>
    <label className="clone-listened">
      <input type="checkbox" checked={measure} disabled={stage!==null||disabled} onChange={event=>setMeasure(event.target.checked)}/>
      Include local checks for missed words, pauses and acoustic similarity
    </label>
    <div className="voice-extraction-actions">
      <button className="button small" type="button" disabled={disabled||stage!==null||!sentence.trim()} onClick={()=>void compare()}>Generate both private tests</button>
      {stage!==null&&<button className="button small" type="button" onClick={()=>{active.current?.abort();setError('Comparison stopped.');}}>Stop comparison</button>}
    </div>
    {stage!==null&&<p role="status">{measure?'Generating and checking':'Generating'} take {stage} of 2…</p>}
    {error&&<p role="alert">{error}</p>}
    {results.map((result,index)=><div key={result.id}>
      <label>
        Take {index+1} · source at {importTime(index===0?first.source_start:second.source_start)}
        <audio controls preload="none" src={mediaUrl(result.audio_url)}/>
      </label>
      {result.measurement&&<ComparisonEvidence value={result.measurement}/>}
      {!saved.has(index===0?first.id:second.id)&&<button type="button" className="text-button" disabled={disabled||stage!==null} onClick={()=>onReview(index===0?first.id:second.id)}>
        Review take {index+1}
      </button>}
    </div>)}
    {results.some(result=>result.measurement?.status==='complete')&&<p>Listen to both takes to judge expression and naturalness.</p>}
  </details>;
}
