'use client';

import {useEffect, useRef, useState} from 'react';
import {mediaUrl} from '@/lib/api';

const reasons:Record<string,string> = {
  already_clear: 'The strongest speech is already loud enough for this adjustment.',
  no_headroom: 'The loudest peaks leave too little room to raise this recording safely.',
  too_faint: 'The speech is too faint for a useful boost. Try a closer, clearer take.',
  no_speech: 'There was too little sustained sound to compare. Check that the words are clearly audible.',
};

export function ReferenceLevelAudition({file, endpoint='/api/references/loudness-audition', original, originalLabel='New reference recording preview', onPlay, disabled, selected, onSelect}:{
  file?:File; endpoint?:string; original:string; originalLabel?:string; onPlay?:(audio:HTMLAudioElement)=>void;
  disabled:boolean; selected:boolean; onSelect:(selected:boolean)=>void;
}){
  const [busy,setBusy]=useState(false), [message,setMessage]=useState(''), [error,setError]=useState('');
  const [alternative,setAlternative]=useState<{url:string;gain:number}|null>(null);
  const controller=useRef<AbortController|null>(null);
  const alternativeUrl=useRef(''), originalPlayer=useRef<HTMLAudioElement>(null), louderPlayer=useRef<HTMLAudioElement>(null);
  useEffect(()=>{
    setAlternative(null);setMessage('');setError('');setBusy(false);
    return ()=>{
      controller.current?.abort();
      if(alternativeUrl.current)URL.revokeObjectURL(alternativeUrl.current);
      alternativeUrl.current='';
    };
  },[file,endpoint,original]);

  async function compare(){
    const request=new AbortController();
    controller.current=request;
    setBusy(true);setError('');setMessage('');
    try{
      const body=file?new FormData():undefined;
      if(file)body?.append('file',file);
      const response=await fetch(mediaUrl(endpoint),{method:'POST',body,signal:request.signal});
      if(!response.ok){
        const issue=await response.json().catch(()=>null);
        throw new Error(typeof issue?.detail==='string'?issue.detail:'The level check failed. Try again or save the recording at its original level.');
      }
      if(response.headers.get('Content-Type')?.includes('application/json')){
        const {reason}=await response.json();
        if(!request.signal.aborted){
          if(selected)onSelect(false);
          setMessage(reasons[reason]??'Keep this recording level.');
        }
        return;
      }
      const gain=Number(response.headers.get('X-Mymio-Gain-Db'));
      const wav=await response.blob();
      if(request.signal.aborted)return;
      if(!wav.size||gain<1||gain>6||!Number.isFinite(gain))throw new Error('The louder preview was incomplete. Try comparing again.');
      alternativeUrl.current=URL.createObjectURL(wav);
      setAlternative({url:alternativeUrl.current,gain});
    }catch(e){
      if(!request.signal.aborted)setError(e instanceof TypeError?'Connect to Heart to compare recording levels.':e instanceof Error?e.message:'The recording level could not be checked.');
    }finally{if(!request.signal.aborted)setBusy(false);}
  }
  return <div className="reference-level-audition">
    {alternative&&<small>Current recording level</small>}
    <audio className="pending-reference-player" controls preload="none" src={original||undefined} ref={originalPlayer} onPlay={event=>{louderPlayer.current?.pause();onPlay?.(event.currentTarget);}} aria-label={originalLabel}/>
    {alternative?<><small>Louder recording · +{alternative.gain.toFixed(1)} dB</small>
      <audio className="pending-reference-player" controls preload="none" ref={louderPlayer} src={alternative.url} onPlay={event=>{originalPlayer.current?.pause();onPlay?.(event.currentTarget);}} aria-label="Louder reference recording preview"/></>:
      !message&&<><small>If the voice sounds quiet, check how much louder it can safely go.</small>
        <button className="button small" type="button" disabled={busy||disabled} onClick={()=>void compare()}>{busy?'Checking recording level…':'Compare recording levels'}</button></>}
    {(alternative||selected)&&<label className="check-label"><input type="checkbox" checked={selected} disabled={disabled} onChange={event=>onSelect(event.target.checked)}/>Use the louder recording for this voice</label>}
    {(alternative||selected)&&<small>Your original WAV is also kept when you save.</small>}
    {message&&<p role="status">{message}</p>}{error&&<p role="alert" className="notice">{error}</p>}
  </div>;
}
