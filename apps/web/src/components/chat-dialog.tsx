'use client';

import {useEffect,useRef,type ReactNode} from 'react';
import {X} from 'lucide-react';
import {DialogTourLauncher} from './tours/dialog-tour-launcher';
import {keepDialogTabInside,lockWorkspaceScroll,restoreWorkspaceDialogFocus} from './workspace-dialog-focus';
import './chat-dialog.css';

/** Native modal semantics keep background controls inert and preserve focus. */
export function ChatDialog({id,title,description,eyebrow='MYMIO LIVE',closeLabel='Close dialog',open=true,onClose,children,english=false,size}:{id:string;title:string;description?:string;eyebrow?:string;closeLabel?:string;open?:boolean;onClose:()=>void;children:ReactNode;english?:boolean;size?:'compact'}){
  const dialog=useRef<HTMLDialogElement>(null);
  const focusFrame=useRef(0);
  useEffect(()=>{
    if(!open){dialog.current?.close();return;}
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const element=dialog.current,returnUrl=window.location.href;
    const unlock=lockWorkspaceScroll();
    element?.showModal();
    element?.querySelector<HTMLElement>('[data-dialog-heading]')?.focus({preventScroll:true});
    const header=element?.querySelector<HTMLElement>('header');
    const sync=()=>{if(element&&header)element.style.scrollPaddingTop=`${header.getBoundingClientRect().height+12}px`;};
    const resize=new ResizeObserver(sync);if(header)resize.observe(header);sync();
    return()=>{cancelAnimationFrame(focusFrame.current);resize.disconnect();element?.close();unlock();restoreWorkspaceDialogFocus(previous,returnUrl);};
  },[open]);
  return <dialog ref={dialog} className="modal live-chat-dialog" data-dialog-size={size} lang={english?'en':undefined} translate={english?'no':undefined} aria-labelledby={`${id}-title`} aria-describedby={description?`${id}-description`:undefined} onFocusCapture={()=>{
    cancelAnimationFrame(focusFrame.current);
    focusFrame.current=requestAnimationFrame(()=>{
      const element=dialog.current,active=document.activeElement,header=element?.querySelector('header');
      if(!element?.open||!header||!(active instanceof HTMLElement)||active.closest('dialog')!==element||header.contains(active))return;
      const top=header.getBoundingClientRect().bottom+8,field=active.getBoundingClientRect();
      if(field.top<top)element.scrollTop+=field.top-top;
    });
  }} onCancel={event=>{
    // File inputs also dispatch a bubbling cancel when a chooser is dismissed.
    if(event.target!==event.currentTarget)return;
    event.preventDefault();event.stopPropagation();onClose();
  }} onKeyDown={event=>{
    if(event.target instanceof Element&&event.target.closest('dialog')!==event.currentTarget)return;
    if(event.key==='Tab'&&keepDialogTabInside(event.currentTarget,event.shiftKey))event.preventDefault();
  }}>
    <header className="live-chat-dialog-heading">
      <div><span className="eyebrow">{eyebrow}</span><h2 id={`${id}-title`} tabIndex={-1} data-dialog-heading>{title}</h2>{description&&<p id={`${id}-description`}>{description}</p>}</div>
      <div className="live-chat-dialog-tools">{open&&<DialogTourLauncher dialogId={id}/>}<button type="button" className="icon-button" aria-label={closeLabel} onClick={onClose}><X size={18}/></button></div>
    </header>
    <div className="live-chat-dialog-content">{children}</div>
  </dialog>;
}
