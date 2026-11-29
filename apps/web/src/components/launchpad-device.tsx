'use client';

import {useEffect,useRef,useState,type ReactNode,type RefObject} from 'react';
import {Maximize2,Minimize2,Sun,X} from 'lucide-react';
import {keepDialogTabInside,lockWorkspaceScroll,restoreWorkspaceDialogFocus} from './workspace-dialog-focus';

export function LaunchpadDialog({title,onClose,children,compact=false,initialFocus,closeDisabled=false}:{
  title:string;onClose:()=>void;children:ReactNode;compact?:boolean;initialFocus?:RefObject<HTMLElement|null>;closeDisabled?:boolean;
}){
  const ref=useRef<HTMLDialogElement>(null);
  const closeButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const el=ref.current,returnUrl=window.location.href;
    const unlock=lockWorkspaceScroll();
    el?.showModal();
    return()=>{el?.close();unlock();restoreWorkspaceDialogFocus(previous,returnUrl);};
  },[]);
  useEffect(()=>{
    if(ref.current?.open)(initialFocus?.current??(compact?closeButton.current:null))?.focus({preventScroll:true});
  },[compact,title,initialFocus]);
  return <dialog ref={ref} aria-label={title} className={'launchpad-dialog'+(compact?' lp-compact-dialog':'')} onKeyDown={event=>{
    if(event.key==='Tab'&&event.target instanceof Element&&event.target.closest('dialog')===event.currentTarget&&keepDialogTabInside(event.currentTarget,event.shiftKey))event.preventDefault();
  }} onCancel={event=>{
    if(event.target===event.currentTarget){event.preventDefault();if(!closeDisabled)onClose();}
  }}>
    <header className="lp-dialog-heading"><h2>{title}</h2><button ref={closeButton} type="button" className="lp-icon" onClick={onClose} disabled={closeDisabled} aria-label="Close dialog"><X size={21}/></button></header>
    <div className="lp-dialog-body">{children}</div>
  </dialog>;
}

const preferenceKey='mymio:launchpad:keep-awake:v1';
type AwakeStatus='off'|'requesting'|'on'|'unavailable';
export function useLaunchpadDisplay(fullscreenTarget?:RefObject<HTMLElement|null>){
  const [awake,setAwake]=useState(false),[status,setStatus]=useState<AwakeStatus>('off');
  const [full,setFull]=useState(false),[canFull,setCanFull]=useState(false),[notice,setNotice]=useState('');
  useEffect(()=>{
    try{setAwake(localStorage.getItem(preferenceKey)==='on');}catch{}
    setCanFull(Boolean(document.fullscreenEnabled&&document.documentElement.requestFullscreen));
    const changed=()=>setFull(Boolean(document.fullscreenElement));
    changed();document.addEventListener('fullscreenchange',changed);
    return()=>document.removeEventListener('fullscreenchange',changed);
  },[]);
  useEffect(()=>{
    if(!awake){setStatus('off');return;}
    if(!navigator.wakeLock){setStatus('unavailable');return;}
    let closed=false,pending=false,current:WakeLockSentinel|null=null;
    async function acquire(){
      if(document.visibilityState!=='visible'||closed||pending||current&&!current.released)return;
      pending=true;setStatus('requesting');
      try{
        const lock=await navigator.wakeLock.request('screen');
        if(closed){await lock.release();return;}
        current=lock;setStatus('on');
        lock.addEventListener('release',()=>{if(!closed&&current===lock){current=null;setStatus('unavailable');}},{once:true});
      }catch{if(!closed)setStatus('unavailable');}
      finally{pending=false;}
    }
    void acquire();document.addEventListener('visibilitychange',acquire);
    return()=>{closed=true;document.removeEventListener('visibilitychange',acquire);if(current)void current.release().catch(()=>{});};
  },[awake]);
  function toggleAwake(){
    const value=!awake;setAwake(value);
    try{localStorage.setItem(preferenceKey,value?'on':'off');}catch{}
  }
  async function toggleFullscreen(){
    setNotice('');
    const target=fullscreenTarget?.current??document.documentElement;
    try{
      if(document.fullscreenElement)await document.exitFullscreen();
      else if(target.requestFullscreen)await target.requestFullscreen();
      else setNotice('For a full-screen board, open this page in its own window or add it to your home screen.');
    }catch{setNotice('This browser could not change full-screen mode. Its window menu may offer Full screen.');}
  }
  return {awake,status,full,canFull,notice,toggleAwake,toggleFullscreen};
}
export function LaunchpadDisplayOptions({display,compact=false}:{display:ReturnType<typeof useLaunchpadDisplay>;compact?:boolean}){
  const {awake,status,full,canFull,notice,toggleAwake,toggleFullscreen}=display;
  const awakeDetail=!awake?'Let this device use its usual sleep timer.':status==='on'?'Screen stays awake while this board is visible.':status==='requesting'?'Requesting permission from your browser…':'This browser cannot keep the screen awake right now. You can change the device’s screen timeout.';
  return <section className="lp-display-options" aria-label="This device">
    <div className="lp-setting-row"><div><strong><Sun size={17}/> Keep screen awake</strong>{(!compact||awake)&&<p>{awakeDetail}</p>}</div><button type="button" role="switch" aria-checked={awake} aria-label="Keep screen awake" className="lp-switch" onClick={toggleAwake}><span/></button></div>
    {(!compact||!canFull)&&<div className="lp-setting-row"><div><strong>{full?<Minimize2 size={17}/>:<Maximize2 size={17}/>} Full screen</strong><p>{canFull?'Use the whole display for your board.':'On supported devices, add Launchpad to your home screen to use the full display.'}</p></div>{canFull&&<button className="lp-button" type="button" onClick={()=>void toggleFullscreen()}>{full?'Exit':'Enter'}</button>}</div>}
    {notice&&<p role="status" className="lp-notice">{notice}</p>}
  </section>;
}
