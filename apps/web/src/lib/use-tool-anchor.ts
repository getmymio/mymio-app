'use client';

import {useEffect,useRef,useState} from 'react';
import {useInterfaceMode} from '@/components/interface-mode';

/** Settle a requested tool after hydration and asynchronous catalog layout. */
export function useToolAnchor(identifiers:readonly string[]){
  const {ready,setMode}=useInterfaceMode();
  const [requested,setRequested]=useState<string|null>(null);
  const followRequest=useRef<(()=>void)|null>(null);
  const focusRequested=useRef(false);
  const key=identifiers.join('|');
  useEffect(()=>{
    if(!ready)return;
    const allowed=key.split('|');let stopIntent=()=>{};
    const follow=()=>{
      stopIntent();let fragment='';
      try{fragment=decodeURIComponent(window.location.hash.slice(1));}catch{}
      setRequested(allowed.includes(fragment)?fragment:null);
      if(!allowed.includes(fragment))return;
      const container=document.querySelector('main');if(!container)return;
      let stopped=false,frame=0,focusPending=focusRequested.current;focusRequested.current=false;
      const events=['wheel','touchstart','pointerdown','keydown','resize'] as const;
      const observer=typeof ResizeObserver==='undefined'?null:new ResizeObserver(()=>schedule());
      const stop=()=>{stopped=true;focusPending=false;observer?.disconnect();cancelAnimationFrame(frame);clearTimeout(timer);for(const event of events)window.removeEventListener(event,stop,true);};
      const schedule=()=>{
        if(stopped||frame)return;
        frame=requestAnimationFrame(()=>{
          frame=0;const target=document.getElementById(fragment);
          if(stopped||!target?.getClientRects().length)return;
          target.scrollIntoView({block:'start'});
          if(focusPending){const heading=target.querySelector<HTMLElement>('h2,h3');if(heading){heading.tabIndex=-1;heading.focus({preventScroll:true});}focusPending=false;}
        });
      };
      const timer=setTimeout(stop,12000);
      observer?.observe(container);
      for(const event of events)window.addEventListener(event,stop,{capture:true,passive:true});
      stopIntent=stop;schedule();
    };
    followRequest.current=follow;
    follow();window.addEventListener('hashchange',follow);window.addEventListener('popstate',follow);
    return()=>{followRequest.current=null;stopIntent();window.removeEventListener('hashchange',follow);window.removeEventListener('popstate',follow);};
  },[key,ready]);
  const reveal=()=>{
    setMode('advanced');
    focusRequested.current=true;
    // A generic view change must respect a user who already left the anchor.
    // Only this explicit "open the requested tool" action renews that intent.
    requestAnimationFrame(()=>followRequest.current?.());
  };
  return {requested,reveal};
}
