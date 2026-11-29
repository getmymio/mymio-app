'use client';

import {useEffect,useRef,useState} from 'react';
import {api,mediaUrl,type Synthesis} from '@/lib/api';
import {importPreviewPrompt} from '@/lib/voice-import';

type Audition = Synthesis & {clone_preview_id:string};
type Props = {
  importId:string;
  profileId:string;
  reviewToken:string;
  language:string|null;
  disabled:boolean;
  onConfirmed:(id:string|null)=>void;
};

export function SavedCloneAudition({importId,profileId,reviewToken,language,disabled,onConfirmed}:Props){
  const [sentence,setSentence]=useState(()=>importPreviewPrompt('',language));
  const [audio,setAudio]=useState<Audition|null>(null);
  const [played,setPlayed]=useState(false),[confirmed,setConfirmed]=useState(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const current=useRef<AbortController|null>(null);
  useEffect(()=>()=>current.current?.abort(),[]);

  function clearResult(){
    setAudio(null);
    setPlayed(false);
    setConfirmed(false);
    onConfirmed(null);
  }

  async function generate(){
    const controller=new AbortController();
    current.current=controller;
    clearResult();
    setBusy(true);
    setError('');
    try{
      const result=await api<Audition>(`/api/voice-import/imports/${encodeURIComponent(importId)}/saved-voice-preview`,{
        method:'POST',signal:controller.signal,
        body:JSON.stringify({profile_id:profileId,review_token:reviewToken,text:sentence.trim()}),
      });
      if(!result.audio_url||!result.clone_preview_id)throw new Error('The speech engine did not return a playable audition.');
      if(!controller.signal.aborted)setAudio(result);
    }catch(failure){
      if(!controller.signal.aborted)setError(failure instanceof Error?failure.message:'The audition could not be generated.');
    }finally{
      if(current.current===controller){current.current=null;setBusy(false);}
    }
  }

  return <details className="voice-extraction-evidence voice-clone-audition">
    <summary>Audition generated speech</summary>
    <p>Generate a private sentence with this voice’s saved settings. Listen for natural delivery, clear words and a consistent voice.</p>
    <label>Audition sentence
      <textarea rows={2} maxLength={300} value={sentence} disabled={disabled||busy} onChange={event=>{setSentence(event.target.value);clearResult();}}/>
    </label>
    <div className="voice-extraction-actions">
      <button type="button" className="button small" disabled={disabled||busy||!sentence.trim()} onClick={()=>void generate()}>{busy?'Generating audition…':'Generate private audition'}</button>
      {busy&&<button type="button" className="button small" onClick={()=>{current.current?.abort();setError('Audition stopped.');}}>Stop audition</button>}
    </div>
    {busy&&<p role="status">Waiting for the speech engine. The live alert queue is unaffected.</p>}
    {error&&<p role="alert">{error}</p>}
    {audio&&<>
      <audio aria-label="Generated clone audition" src={mediaUrl(audio.audio_url)} controls preload="none" onEnded={()=>setPlayed(true)}/>
      <label className="clone-listened">
        <input type="checkbox" disabled={!played||disabled} checked={confirmed} onChange={event=>{setConfirmed(event.target.checked);onConfirmed(event.target.checked?audio.clone_preview_id:null);}}/>
        I listened to the generated speech and am happy with this voice.
      </label>
      {!played&&<p>Play the audition through to enable this check.</p>}
    </>}
  </details>;
}
