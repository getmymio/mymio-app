'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {mediaUrl,type Donation} from './api';

// Keep music outside the voice analyser so a drum beat cannot open an avatar's mouth.
const fadeMs=150;
export function useOverlayBackground(track:Donation['background_sound'],attempt:string|undefined,speaking:boolean,exiting:boolean,muted:boolean,deliveredAt?:string,expiresAt?:string){
  const player=useRef<HTMLAudioElement|null>(null),ramp=useRef(0);
  const [blocked,setBlocked]=useState(false);
  const [endingAttempt,setEndingAttempt]=useState<string|null>(null);
  const start=Date.parse(deliveredAt??''),end=Date.parse(expiresAt??'');
  const closing=Number.isFinite(end)?endingAttempt===attempt||end-Date.now()<=fadeMs:exiting;
  const volume=Math.max(0,Math.min(1,track?.volume??.18));
  const target=muted||closing ? 0 : volume*(speaking&&track?.duck!==false ? .35 : 1);
  const state=useRef({target,muted});state.current={target,muted};
  const address=track?.audio_url,loop=track?.loop!==false,duration=track?.duration??0;
  const muteNow=useCallback((value:boolean)=>{
    if(player.current)player.current.muted=value;
  },[]);
  useEffect(()=>{
    if(!attempt||!address||!volume||!Number.isFinite(end))return;
    const timer=setTimeout(()=>setEndingAttempt(attempt),Math.max(0,end-Date.now()-fadeMs));
    return ()=>clearTimeout(timer);
  },[attempt,address,volume,end]);
  const fade=useCallback((element:HTMLAudioElement,to:number)=>{
    cancelAnimationFrame(ramp.current);
    if(document.hidden||element.volume===to){element.volume=to;return;}
    const from=element.volume,start=performance.now();
    function step(now:number){
      if(player.current!==element)return;
      const progress=Math.min(1,Math.max(0,(now-start)/fadeMs));
      element.volume=Math.max(0,Math.min(1,from+(to-from)*progress));
      if(progress<1)ramp.current=requestAnimationFrame(step);
    }
    ramp.current=requestAnimationFrame(step);
  },[]);
  const resume=useCallback(()=>{
    const element=player.current;
    if(!element||element.ended||state.current.muted)return;
    const elapsed=Number.isFinite(start)?Math.max(0,(Date.now()-start)/1000):0;
    if((!loop&&duration>0&&elapsed>=duration)||(Number.isFinite(end)&&end<=Date.now())){
      setBlocked(false);return;
    }
    if(element.paused&&elapsed>0&&duration>0)element.currentTime=loop?elapsed%duration:elapsed;
    void element.play().then(()=>{
      if(player.current===element){setBlocked(false);fade(element,state.current.target);}
    }).catch((error:unknown)=>{
      if(player.current===element)setBlocked(error instanceof DOMException&&error.name==='NotAllowedError');
    });
  },[fade,start,end,loop,duration]);
  useEffect(()=>{
    setBlocked(false);
    if(!attempt||!volume||state.current.muted||!address||!/^\/api\/live\/background-sounds\/[A-Za-z0-9_-]+\/audio$/.test(address))return;
    if((Number.isFinite(end)&&end<=Date.now())||(!loop&&Number.isFinite(start)&&duration>0&&Date.now()-start>=duration*1000))return;
    const element=new Audio();
    player.current=element;element.preload='none';element.crossOrigin='anonymous';element.volume=0;
    const release=()=>{
      if(player.current!==element)return;
      player.current=null;cancelAnimationFrame(ramp.current);
      element.onended=null;element.onerror=null;
      element.pause();element.removeAttribute('src');element.load();
    };
    element.onended=release;
    element.onerror=()=>{setBlocked(false);release();};
    element.loop=loop;element.src=mediaUrl(address);resume();
    return release;
  },[attempt,address,volume,loop,resume,start,end,duration,muted]);
  useEffect(()=>{
    if(!attempt||!address||!volume)return;
    const adjust=()=>{if(player.current)fade(player.current,target);};
    adjust();document.addEventListener('visibilitychange',adjust);
    return ()=>document.removeEventListener('visibilitychange',adjust);
  },[attempt,address,volume,target,fade]);
  return {blocked:blocked&&!muted,resume,muteNow};
}
