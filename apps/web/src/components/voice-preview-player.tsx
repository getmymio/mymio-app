'use client';

import {useEffect,useRef,useState} from 'react';
import {Download,LoaderCircle,Pause,Play,Square} from 'lucide-react';
import {heartOrigin,mediaUrl,type Synthesis} from '@/lib/api';

export function localPreviewAudio(value:string|undefined){
  if(!value)return null;
  try{const heart=new URL(heartOrigin()),url=new URL(mediaUrl(value),heart);return url.origin===heart.origin&&url.pathname.startsWith('/api/')&&!url.username&&!url.password&&!url.hash?url.href:null;}catch{return null;}
}

function playbackProblem(error:MediaError|null,cause?:unknown){
  if(cause instanceof DOMException&&cause.name==='NotAllowedError')return 'Your browser blocked playback of the generated WAV. Choose Play preview again to allow it.';
  if(error?.code===MediaError.MEDIA_ERR_NETWORK)return 'A connection problem interrupted playback of the generated WAV. Choose Play preview to try the same file again.';
  if(error?.code===MediaError.MEDIA_ERR_DECODE)return 'Your browser could not read the generated WAV. Download the file and try opening it in your audio player.';
  if(error?.code===MediaError.MEDIA_ERR_ABORTED)return 'Playback of the generated WAV was interrupted. Choose Play preview to try again.';
  return 'Your browser could not open the generated WAV. Choose Play preview to try again or download the file.';
}

/** A private voice audition. Loading an audio URL never starts playback. */
export function VoicePreviewPlayer({audio,previewKey,disabled=false}:{audio:Synthesis|null;previewKey:string;disabled?:boolean}){
  const player=useRef<HTMLAudioElement>(null),epoch=useRef(0),openingTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const [playing,setPlaying]=useState(false),[opening,setOpening]=useState(false),[time,setTime]=useState(0),[error,setError]=useState('');
  const address=localPreviewAudio(audio?.audio_url),duration=audio&&Number.isFinite(audio.duration)?Math.max(0,audio.duration):0;
  useEffect(()=>{
    const element=player.current;epoch.current++;clearTimeout(openingTimer.current);element?.pause();if(element)element.currentTime=0;setPlaying(false);setOpening(false);setTime(0);setError('');
    return()=>{epoch.current++;clearTimeout(openingTimer.current);element?.pause();};
  },[previewKey,address,disabled]);
  function failPlayback(element:HTMLAudioElement,message:string){
    epoch.current++;
    clearTimeout(openingTimer.current);
    element.pause();
    setPlaying(false);setOpening(false);setError(message);
  }
  async function play(){
    const element=player.current;if(!element||!address||disabled||opening)return;
    if(!element.paused){element.pause();return;}
    const token=++epoch.current;setOpening(true);setError('');
    clearTimeout(openingTimer.current);
    openingTimer.current=setTimeout(()=>{if(token===epoch.current)failPlayback(element,'Audio did not start in time. Your speech was generated. Choose Play preview to try the same WAV again.');},12000);
    try{
      if(element.error)element.load();
      if(element.ended)element.currentTime=0;
      await element.play();
      if(token===epoch.current)setPlaying(true);
    }
    catch(failure){if(token===epoch.current)failPlayback(element,playbackProblem(element.error,failure));}
    finally{if(token===epoch.current){clearTimeout(openingTimer.current);setOpening(false);}}
  }
  function stop(){epoch.current++;clearTimeout(openingTimer.current);const element=player.current;element?.pause();if(element)element.currentTime=0;setTime(0);setPlaying(false);setOpening(false);}
  return <div className="voice-preview-player" aria-label="Private voice playback">
    {audio&&address?<>
      <audio ref={player} src={address} preload="none" onTimeUpdate={event=>setTime(event.currentTarget.currentTime)} onPause={()=>setPlaying(false)} onEnded={()=>setPlaying(false)} onError={event=>failPlayback(event.currentTarget,playbackProblem(event.currentTarget.error))}/>
      <div className="voice-preview-play-actions"><button type="button" className="button primary" disabled={disabled||opening} onClick={()=>void play()}>{opening?<LoaderCircle size={16} className="spin"/>:playing?<Pause size={16}/>:<Play size={16}/>} {opening?'Opening preview…':playing?'Pause preview':'Play preview'}</button><button type="button" className="button" disabled={disabled||!playing&&!time&&!opening} onClick={stop}><Square size={14}/>Stop</button><span>{time.toFixed(1)} / {duration.toFixed(1)} s</span>{error&&<a className="button quiet" href={address} download target="_blank" rel="noreferrer"><Download size={16}/>Download WAV</a>}</div>
      <progress max={Math.max(duration,1)} value={Math.min(time,Math.max(duration,1))} aria-label="Voice preview playback progress"/>
      {!error&&!opening&&!playing&&<p>Audio is ready. Choose Play preview when you want to listen.</p>}
    </>:audio?<p className="notice error-text" role="alert">Speech was generated. Mymio received an invalid audio address. Generate another preview.</p>:<p>Your generated voice appears here. Nothing plays automatically.</p>}
    {error&&<p className="notice error-text" role="alert">{error}</p>}
  </div>;
}
