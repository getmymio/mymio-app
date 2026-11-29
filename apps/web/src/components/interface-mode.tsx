'use client';

import {createContext,useCallback,useContext,useEffect,useMemo,useState,type ReactNode} from 'react';
import {CircleHelp} from 'lucide-react';
import './interface-mode.css';

export type InterfaceMode='simple'|'advanced';
export const INTERFACE_MODE_KEY='mymio-interface-mode';
type InterfaceModeContext={mode:InterfaceMode;advanced:boolean;ready:boolean;setMode:(mode:InterfaceMode)=>void};
const Mode=createContext<InterfaceModeContext>({mode:'simple',advanced:false,ready:false,setMode:()=>{}});
export const useInterfaceMode=()=>useContext(Mode);
function restoreHiddenFocus(previous:Element|null){
  requestAnimationFrame(()=>{
    if(previous instanceof HTMLElement&&!previous.getClientRects().length&&(document.activeElement===previous||document.activeElement===document.body)){
      document.querySelector<HTMLButtonElement>('.interface-mode-switch button[aria-pressed="true"]')?.focus();
    }
  });
}

export function InterfaceModeProvider({children}:{children:ReactNode}){
  const [mode,setCurrentMode]=useState<InterfaceMode>('simple');
  const [ready,setReady]=useState(false);
  useEffect(()=>{
    try{setCurrentMode(localStorage.getItem(INTERFACE_MODE_KEY)==='advanced'?'advanced':'simple');}catch{}
    setReady(true);
    const followStorage=(event:StorageEvent)=>{
      if(event.key===INTERFACE_MODE_KEY||event.key===null){const previous=document.activeElement;setCurrentMode(event.newValue==='advanced'?'advanced':'simple');restoreHiddenFocus(previous);}
    };
    window.addEventListener('storage',followStorage);
    return()=>window.removeEventListener('storage',followStorage);
  },[]);
  useEffect(()=>{
    // A notice or advanced input can disappear when the mode changes. Keep
    // keyboard focus on the persistent view control instead of a hidden node.
    const focused=document.activeElement;
    if(focused instanceof HTMLElement&&!focused.getClientRects().length){
      document.querySelector<HTMLButtonElement>('.interface-mode-switch button[aria-pressed="true"]')?.focus();
    }
  },[mode]);
  const setMode=useCallback((next:InterfaceMode)=>{
    const previous=document.activeElement;
    setCurrentMode(next);
    try{localStorage.setItem(INTERFACE_MODE_KEY,next);}catch{}
    restoreHiddenFocus(previous);
  },[]);
  const value=useMemo(()=>({mode,advanced:mode==='advanced',ready,setMode}),[mode,ready,setMode]);
  return <Mode.Provider value={value}>{children}</Mode.Provider>;
}

export function InterfaceModeSwitch({guide}:{guide?:ReactNode}={}){
  const {mode,ready,setMode}=useInterfaceMode();
  return <div className="interface-view-bar">
    <strong className="interface-view-label">{mode==='simple'?'Simple view':'Advanced view'}</strong>
    {guide}
    <div className="interface-mode-switch" role="group" aria-label="Interface view">
      <button type="button" aria-pressed={mode==='simple'} disabled={!ready} onClick={()=>setMode('simple')}>Simple</button>
      <button type="button" aria-pressed={mode==='advanced'} disabled={!ready} onClick={()=>setMode('advanced')}>Advanced</button>
    </div>
    <details className="interface-view-help" onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();event.currentTarget.open=false;event.currentTarget.querySelector('summary')?.focus();}}} onBlur={event=>{if(!(event.relatedTarget instanceof Node)||!event.currentTarget.contains(event.relatedTarget))event.currentTarget.open=false;}}><summary aria-label="About interface views" title="About interface views"><CircleHelp size={17}/></summary><p>Simple keeps everyday tasks close at hand. Advanced adds detailed configuration. Your saved settings and current drafts are kept when you switch.</p></details>
  </div>;
}

export function AdvancedViewNotice({children,title='More controls in Advanced',className='',onAdvanced}:{children?:ReactNode;title?:string;className?:string;onAdvanced?:()=>void}){
  const {ready,setMode}=useInterfaceMode();
  return <aside data-simple className={`interface-advanced-notice ${className}`} role="note">
    <div><strong>{title}</strong>{children&&<p>{children}</p>}</div>
    <button className="button quiet" type="button" disabled={!ready} onClick={()=>onAdvanced?onAdvanced():setMode('advanced')}>Switch to Advanced</button>
  </aside>;
}
