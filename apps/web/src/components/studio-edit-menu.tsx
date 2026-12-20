'use client';

import {Fragment,useLayoutEffect,useRef,type KeyboardEvent,type MouseEvent} from 'react';
import {createPortal} from 'react-dom';
import type {LucideIcon} from 'lucide-react';
import './studio-edit-menu.css';

export type StudioMenuAnchor={trigger:HTMLElement;point?:{x:number;y:number};toggleTrigger?:boolean};
export type StudioMenuItem={
  label:string;
  onSelect:()=>void;
  icon?:LucideIcon;
  shortcut?:string;
  disabled?:boolean;
  danger?:boolean;
  separatorBefore?:boolean;
  restoreFocus?:boolean;
};

export function studioMenuPointer(event:MouseEvent<HTMLElement>):StudioMenuAnchor{
  event.preventDefault();
  event.stopPropagation();
  return {trigger:event.currentTarget,point:event.clientX||event.clientY?{x:event.clientX,y:event.clientY}:undefined};
}

export function studioMenuKeyboard(event:KeyboardEvent<HTMLElement>):StudioMenuAnchor|null{
  if(event.key!=='ContextMenu'&&!(event.shiftKey&&event.key==='F10'))return null;
  event.preventDefault();
  event.stopPropagation();
  return {trigger:event.currentTarget};
}

function enabledItems(menu:HTMLElement){
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));
}

const inset=8;

export function StudioEditMenu({id,label,anchor,items,onDismiss}:{
  id:string;label:string;anchor:StudioMenuAnchor;items:StudioMenuItem[];onDismiss:()=>void;
}){
  const surface=useRef<HTMLDivElement>(null),dismiss=useRef(onDismiss);
  useLayoutEffect(()=>{dismiss.current=onDismiss;},[onDismiss]);

  useLayoutEffect(()=>{
    const menu=surface.current;
    if(!menu)return;
    const {trigger,point,toggleTrigger}=anchor;
    function place(){
      if(!menu)return;
      const viewport=window.visualViewport;
      const left=(viewport?.offsetLeft??0)+inset,top=(viewport?.offsetTop??0)+inset;
      const right=left+(viewport?.width??window.innerWidth)-2*inset;
      const bottom=top+(viewport?.height??window.innerHeight)-2*inset;
      menu.style.maxHeight=`${bottom-top}px`;
      menu.style.maxWidth=`${right-left}px`;
      const bounds=trigger.getBoundingClientRect(),size=menu.getBoundingClientRect();
      const y=point?.y??(bounds.bottom+size.height<=bottom||bounds.top-size.height<top?bounds.bottom:bounds.top-size.height);
      menu.style.left=`${Math.max(left,Math.min(point?.x??bounds.left,right-size.width))}px`;
      menu.style.top=`${Math.max(top,Math.min(y,bottom-size.height))}px`;
    }
    const inside=(event:Event)=>event.target instanceof Node&&menu.contains(event.target);
    const onOutside=(event:Event)=>{
      if(inside(event))return;
      if(toggleTrigger&&(event.type==='pointerdown'||event.type==='focusin')&&event.target instanceof Node&&trigger.contains(event.target))return;
      dismiss.current();
    };
    const removed=new MutationObserver(()=>{if(!trigger.isConnected||trigger.closest('[hidden]'))dismiss.current();});
    const resized=new ResizeObserver(place);
    place();
    (enabledItems(menu)[0]??menu).focus({preventScroll:true});
    window.addEventListener('pointerdown',onOutside,true);
    window.addEventListener('focusin',onOutside);
    window.addEventListener('scroll',onOutside,true);
    window.addEventListener('resize',place);
    window.visualViewport?.addEventListener('resize',place);
    window.visualViewport?.addEventListener('scroll',place);
    removed.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden']});
    resized.observe(menu);
    return()=>{
      window.removeEventListener('pointerdown',onOutside,true);
      window.removeEventListener('focusin',onOutside);
      window.removeEventListener('scroll',onOutside,true);
      window.removeEventListener('resize',place);
      window.visualViewport?.removeEventListener('resize',place);
      window.visualViewport?.removeEventListener('scroll',place);
      removed.disconnect();resized.disconnect();
    };
  },[anchor]);

  function close(restore:boolean){
    if(restore&&anchor.trigger.isConnected)anchor.trigger.focus({preventScroll:true});
    onDismiss();
  }
  function handleKeys(event:KeyboardEvent<HTMLDivElement>){
    if(event.key==='Escape'||event.key==='Tab'){
      if(event.key==='Escape')event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
    event.preventDefault();event.stopPropagation();
    const buttons=enabledItems(event.currentTarget);
    if(!buttons.length)return;
    const active=buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next=event.key==='Home'?0:event.key==='End'||active<0&&event.key==='ArrowUp'?buttons.length-1:
      (active+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length;
    buttons[next]?.focus();
  }

  const portal=anchor.trigger.closest('dialog[open], .workspace')??document.body;
  return createPortal(<div id={id} ref={surface} role="menu" aria-label={label} tabIndex={-1} className="sve-edit-menu" onKeyDown={handleKeys}>
    {items.map(({label:action,onSelect,icon:Icon,shortcut,disabled,danger,separatorBefore,restoreFocus})=><Fragment key={action}>
      {separatorBefore&&<hr role="separator"/>}
      <button type="button" role="menuitem" tabIndex={-1} disabled={disabled} data-danger={danger||undefined} onClick={()=>{
        close(restoreFocus!==false);
        onSelect();
      }}>
        {Icon&&<Icon size={15} aria-hidden="true"/>}<span>{action}</span>{shortcut&&<kbd aria-hidden="true">{shortcut}</kbd>}
      </button>
    </Fragment>)}
  </div>,portal);
}
