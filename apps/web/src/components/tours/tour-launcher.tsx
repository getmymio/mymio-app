'use client';

import {useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react';
import {CirclePlay} from 'lucide-react';
import type {Tour,TourContext,WorkspaceMenu} from '@/lib/tours/types';
import {automaticGuidesEnabled,hasSeenGuide,markGuideSeen,useAutomaticGuides} from '@/lib/tours/preferences';
import {dialogGuideId,guideNavigationControl,screenIdentity,watchTourScreen} from '@/lib/tours/screen-identity';
import {menuEvent,takeGuideMenu} from '@/lib/tours/menu-entry';
import {useInterfaceMode} from '../interface-mode';
import './tour-launcher.css';

type PlayerModule = typeof import('./tour-player');
type Props = {view:TourContext['view'];voiceTab?:TourContext['voiceTab'];dialogId?:string;allowAutomatic?:boolean;onOpenChange?:(open:boolean)=>void};
type Session = {player:PlayerModule;tour:Tour;screenKey:string|null};

function availableForGuide({root,dialogId}:TourContext){
  if(document.hidden)return false;
  const modal='dialog[open], [role="dialog"][aria-modal="true"]:not([hidden])';
  if(dialogId){
    if(!(root instanceof HTMLElement)||!root.matches(modal)||document.activeElement?.closest(modal)!==root)return false;
  }else if(document.querySelector(modal))return false;
  if(document.activeElement?.matches('input:not([type=button]):not([type=submit]),textarea,select:not(#sandbox-test-kind):not([data-guide-navigation]),[contenteditable="true"]'))return false;
  if(root.querySelector('.record-button.is-recording,.voice-recording-state,.greenroom-recording,[data-cue-cards-running="true"]'))return false;
  return !Array.from(root.querySelectorAll<HTMLMediaElement>('audio,video')).some(media=>!media.paused&&!media.ended);
}

// The animation bundle is loaded only when a guide is about to be shown.
export function TourLauncher({view,voiceTab='library',dialogId,allowAutomatic=false,onOpenChange}:Props){
  const {advanced,ready}=useInterfaceMode();
  const automatic=useAutomaticGuides();
  const [session,setSession]=useState<Session|null>(null);
  const [loading,setLoading]=useState(false),[error,setError]=useState(false);
  const [registered,setRegistered]=useState(!dialogId);
  const [menuEntry,setMenuEntry]=useState<WorkspaceMenu>();
  const revision=useRef(0),busy=useRef(false),failedScreen=useRef<string|null>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  const host=useRef<HTMLDivElement>(null);
  const canAuto=useRef(false);
  const activeScreens=useRef(new Set<string>());
  const canInterrupt=useCallback((ctx:TourContext,key:string)=>!activeScreens.current.has(key)&&availableForGuide(ctx),[]);
  useEffect(()=>{
    canAuto.current=allowAutomatic&&ready&&automatic;
    return()=>{canAuto.current=false;};
  },[allowAutomatic,ready,automatic]);
  useEffect(()=>()=>{revision.current++;busy.current=false;onOpenChange?.(false);},[onOpenChange]);

  const close=useCallback(()=>{
    revision.current++;busy.current=false;setLoading(false);setSession(null);onOpenChange?.(false);
  },[onOpenChange]);
  useEffect(()=>{
    if(!session&&!loading)return;
    window.addEventListener('popstate',close);
    window.addEventListener('hashchange',close);
    return()=>{window.removeEventListener('popstate',close);window.removeEventListener('hashchange',close);};
  },[session,loading,close]);
  const context=useCallback(():TourContext=>({
    view,voiceTab,advanced,dialogId,menuEntry,url:new URL(window.location.href),
    root:(dialogId?host.current?.closest('dialog,[role="dialog"]'):host.current?.closest('main'))??document.querySelector('main')??document
  }),[view,voiceTab,advanced,dialogId,menuEntry]);
  useEffect(()=>{
    if(!allowAutomatic||!automatic)return;
    const root=context().root;
    if(!(root instanceof HTMLElement))return;
    function working(event:Event){
      const target=event.target;
      if(!(target instanceof Element)||target.closest(guideNavigationControl))return;
      if(target.closest('dialog,[role="dialog"]')!==(dialogId?root:null))return;
      if(event.type!=='drop'&&!target.closest('button,a,summary,input,textarea,select,[contenteditable="true"]'))return;
      const key=screenIdentity(context());
      if(key)activeScreens.current.add(key);
    }
    // Preserve an active task through focus changes and while the guide bundle loads.
    const events=['pointerdown','click','input','change','drop'] as const;
    for(const event of events)root.addEventListener(event,working,true);
    return()=>{for(const event of events)root.removeEventListener(event,working,true);};
  },[allowAutomatic,automatic,context,dialogId]);
  useLayoutEffect(()=>{
    if(!dialogId)return;
    setRegistered(Boolean(dialogGuideId(context())));
  });
  useEffect(()=>{
    if(dialogId)return;
    const root=host.current?.closest('main');
    function arrive(){const item=takeGuideMenu(view);if(item)setMenuEntry(item);}
    function enterSection(event:Event){
      if(event instanceof KeyboardEvent&&!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','Enter',' '].includes(event.key))return;
      if(event.target instanceof Element&&event.target.closest(guideNavigationControl))setMenuEntry(undefined);
    }
    function leaveMenu(){setMenuEntry(undefined);}
    arrive();
    window.addEventListener(menuEvent,arrive);
    window.addEventListener('hashchange',leaveMenu);
    window.addEventListener('popstate',leaveMenu);
    root?.addEventListener('click',enterSection,true);root?.addEventListener('change',enterSection,true);root?.addEventListener('keydown',enterSection,true);
    return()=>{
      window.removeEventListener(menuEvent,arrive);
      window.removeEventListener('hashchange',leaveMenu);
      window.removeEventListener('popstate',leaveMenu);
      root?.removeEventListener('click',enterSection,true);root?.removeEventListener('change',enterSection,true);root?.removeEventListener('keydown',enterSection,true);
    };
  },[view,dialogId]);
  const open=useCallback(async(expectedKey?:string)=>{
    if(busy.current)return;
    busy.current=true;
    const version=++revision.current;
    setError(false);setLoading(true);onOpenChange?.(true);
    let opened=false;
    try {
      const player=await import('./tour-player');
      if(version!==revision.current)return;
      const current=context();
      const key=screenIdentity(current);
      if(expectedKey&&(!canAuto.current||expectedKey!==key||!canInterrupt(current,expectedKey)||!automaticGuidesEnabled()||hasSeenGuide(expectedKey)))return;
      const tour=await player.resolveTour(current);
      if(version!==revision.current)return;
      if(expectedKey){
        const latest=context();
        if(!canAuto.current||expectedKey!==screenIdentity(latest)||!canInterrupt(latest,expectedKey)||!automaticGuidesEnabled()||hasSeenGuide(expectedKey))return;
      }
      if(expectedKey&&document.activeElement===document.body)trigger.current?.focus({preventScroll:true});
      setSession({player,tour,screenKey:key});
      opened=true;
    }catch{
      if(version===revision.current){failedScreen.current=expectedKey??null;setError(true);}
    }finally{
      if(version===revision.current){
        setLoading(false);
        if(!opened){busy.current=false;onOpenChange?.(false);}
      }
    }
  },[canInterrupt,context,onOpenChange]);

  useEffect(()=>{
    if(!allowAutomatic||!ready||!automatic||!registered||session||loading)return;
    const root=context().root;
    if(!(root instanceof HTMLElement))return;
    let timer:ReturnType<typeof setTimeout>|undefined;
    let scheduled:string|null=null;
    function consider(){
      const ctx=context(),key=screenIdentity(ctx);
      if(!key||busy.current||failedScreen.current===key||hasSeenGuide(key)||!canInterrupt(ctx,key)){
        clearTimeout(timer);scheduled=null;return;
      }
      if(scheduled===key)return;
      clearTimeout(timer);scheduled=key;
      // Briefly settle the actual selected tab after hydration or navigation.
      timer=setTimeout(()=>{
        scheduled=null;
        const latest=context();
        if(key===screenIdentity(latest)&&automaticGuidesEnabled()&&!hasSeenGuide(key)&&canInterrupt(latest,key))void open(key);
      },400);
    }
    const unwatch=watchTourScreen(root,context,consider);
    const events=['visibilitychange','focusin','focusout','close','toggle','play','pause','ended'] as const;
    for(const event of events)document.addEventListener(event,consider,true);
    consider();
    return()=>{
      clearTimeout(timer);unwatch();
      for(const event of events)document.removeEventListener(event,consider,true);
    };
  },[allowAutomatic,ready,automatic,registered,session,loading,canInterrupt,context,open]);

  const shown=useCallback(()=>{if(session?.screenKey)markGuideSeen(session.screenKey);},[session]);
  const Player=session?.player.TourPlayer;
  return <div ref={host} className="screen-guide-launcher" hidden={!registered}>
    <button className="button" ref={trigger} type="button" onClick={()=>void open()} aria-label="Show me how" aria-haspopup="dialog" aria-busy={loading} title="Watch a walkthrough of this screen">
      <CirclePlay size={18} aria-hidden="true"/><span>{loading?'Opening…':'Show me how'}</span>
    </button>
    {error&&<small role="alert">The guide could not open. Choose Show me how to retry.</small>}
    {Player&&session&&<Player tour={session.tour} onClose={close} onShown={shown}/>}
  </div>;
}
