'use client';

import {useEffect, useState} from 'react';
import {api, mediaUrl, type Reference} from '@/lib/api';
import {PROMPT_LANGUAGES} from './voice-style-guide';

export function RecordingLanguage({value,onChange}:{value:string;onChange:(value:string)=>void}){
  return <label>Recording language<select value={value} onChange={event=>onChange(event.target.value)}>
    <option value="">Unspecified</option>
    {value&&!PROMPT_LANGUAGES.some(item=>item.id===value)&&<option value={value}>{value}</option>}
    {PROMPT_LANGUAGES.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}
  </select></label>;
}

export function listeningMessage(recording:Reference){
  const check=recording.speaker_check;
  if(check?.speech_activity?.status==='no_speech')return 'No speech detected. Choose a spoken recording.';
  if(check?.status==='multiple_speakers')return 'More than one voice detected. Choose a single speaker.';
  if(recording.listening_confirmed)return '';
  if(recording.package_import)return 'Needs listening. Confirm the restored recording and words on this computer.';
  if(check?.status==='unavailable'||!check)return 'Needs listening. Automatic speaker checking is unavailable for this take.';
  if(check.status==='uncertain'||check.speech_activity?.status==='uncertain')return 'Needs listening. Check that you hear one uninterrupted speaker.';
  return '';
}

type Pair = {reference_id:string;status:'needs_listening'|'consistent'|'unmeasured';binding?:string};

export function CompareVoiceTakes({primary, takes, recordings, confirmations, onChange, disabled}:{
  primary:string;takes:string[];recordings:Reference[];confirmations:string[];
  onChange:(value:string[])=>void;disabled:boolean;
}){
  const [pairs,setPairs]=useState<Pair[]>([]),[error,setError]=useState(''),[revision,retry]=useState(0);
  const anchor=recordings.find(r=>r.id===primary);
  const members=JSON.stringify(takes.filter(id=>id!==primary));
  const evidence=JSON.stringify(recordings.filter(r=>r.id===primary||takes.includes(r.id)).map(r=>[r.id,r.speaker_check?.can_compare]));
  useEffect(()=>{
    const ids:string[]=JSON.parse(members);
    setError('');setPairs([]);
    if(!primary||!ids.length)return;
    const controller=new AbortController();
    api<Pair[]>('/api/references/compare-takes',{method:'POST',body:JSON.stringify({primary_id:primary,take_ids:ids}),signal:controller.signal})
      .then(rows=>{if(!controller.signal.aborted)setPairs(rows);})
      .catch(failure=>{if(!controller.signal.aborted)setError(failure instanceof Error?failure.message:'The takes could not be compared.');});
    return ()=>controller.abort();
  },[primary,members,evidence,revision]);
  const flagged=pairs.filter(row=>row.status==='needs_listening'&&row.binding);
  if(error)return <p role="status">Speaker comparison unavailable. <button type="button" className="text-button" onClick={()=>retry(n=>n+1)}>Try again</button></p>;
  if(!flagged.length)return pairs.some(row=>row.status==='unmeasured')?<small>Some takes have no comparison yet. Listen to them or run the speaker check in Recordings.</small>:null;
  return <fieldset disabled={disabled}><legend>Compare these voices</legend>
    <p>Their sound differs from Everyday. A whisper, shout or language change can also cause this. Listen and confirm who is speaking.</p>
    {anchor&&<label>Everyday · {anchor.name}<audio controls preload="none" src={mediaUrl(anchor.url)}/></label>}
    {flagged.map(row=>{
      const take=recordings.find(r=>r.id===row.reference_id),binding=row.binding!;
      return take&&<div key={binding}><label>{take.name}<audio controls preload="none" src={mediaUrl(take.url)}/></label>
        <label><input type="checkbox" checked={confirmations.includes(binding)} onChange={e=>onChange(e.target.checked?[...confirmations.filter(value=>flagged.some(pair=>pair.binding===value)),binding]:confirmations.filter(value=>value!==binding))}/> I heard the same person in {take.name} and Everyday</label></div>;
    })}
  </fieldset>;
}
