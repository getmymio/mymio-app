'use client';

import {useLayoutEffect,useRef,type KeyboardEvent,type PointerEvent,type ReactNode} from 'react';
import {ChevronLeft,ChevronRight} from 'lucide-react';

export type LaunchpadSectionId='board'|'queue'|'dashboard'|'controls'|'chat';
type Section={id:LaunchpadSectionId;label:string;content:ReactNode};
type Props={active:LaunchpadSectionId;onChange:(section:LaunchpadSectionId)=>void;sections:readonly Section[]};

function slideOffset(track:HTMLElement,index:number){
  const first=track.children[0] as HTMLElement|undefined;
  const slide=track.children[index] as HTMLElement|undefined;
  return first&&slide?slide.offsetLeft-first.offsetLeft:0;
}

export function LaunchpadSections({active,onChange,sections}:Props){
  const track=useRef<HTMLDivElement>(null);
  const nav=useRef<HTMLElement>(null);
  const latest=useRef({active,onChange,sections});
  const aligning=useRef<LaunchpadSectionId|null>(null);
  const gesture=useRef<{id:number;x:number;y:number;dragged:boolean}|null>(null);
  const suppressClick=useRef(false);
  const current=sections.findIndex(section=>section.id===active);
  const order=sections.map(section=>section.id).join(' ');

  useLayoutEffect(()=>{latest.current={active,onChange,sections};},[active,onChange,sections]);

  function focusDot(id:LaunchpadSectionId){
    nav.current?.querySelector<HTMLButtonElement>('[data-section-dot="'+id+'"]')?.focus({preventScroll:true});
  }

  function select(id:LaunchpadSectionId){
    const focused=document.activeElement?.closest<HTMLElement>('[data-lp-slide]');
    if(focused&&track.current?.contains(focused)&&focused.dataset.lpSlide!==id)focusDot(id);
    if(id!==latest.current.active)latest.current.onChange(id);
  }

  // A direct choice (dots, keyboard or the header Queue shortcut) positions the
  // track. Native swipes publish their destination once the scroll has settled.
  useLayoutEffect(()=>{
    const el=track.current;
    if(!el||current<0)return;
    const left=slideOffset(el,current);
    if(Math.abs(el.scrollLeft-left)<1){aligning.current=null;return;}
    aligning.current=active;
    const reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({left,behavior:reduced?'instant':'smooth'});
  },[active,current,order]);

  useLayoutEffect(()=>{
    const el=track.current;
    if(!el)return;
    let timer:ReturnType<typeof setTimeout>|undefined;
    let width=el.clientWidth;
    function settled(){
      clearTimeout(timer);
      if(!el||!el.clientWidth)return;
      const {sections:pages}=latest.current;
      if(!pages.length)return;
      let nearest=0;
      for(let i=1;i<pages.length;i++){
        if(Math.abs(el.scrollLeft-slideOffset(el,i))<Math.abs(el.scrollLeft-slideOffset(el,nearest)))nearest=i;
      }
      if(aligning.current!==null){
        if(pages[nearest].id===aligning.current&&Math.abs(el.scrollLeft-slideOffset(el,nearest))<=1)aligning.current=null;
        return;
      }
      select(pages[nearest].id);
    }
    function scrolling(){
      clearTimeout(timer);
      timer=setTimeout(settled,180); // Also covers browsers without scrollend.
    }
    const observer=new ResizeObserver(()=>{
      if(el.clientWidth===width)return;
      width=el.clientWidth;
      clearTimeout(timer);
      const {sections:pages,active:id}=latest.current;
      const index=pages.findIndex(section=>section.id===id);
      if(index>=0){aligning.current=null;el.scrollTo({left:slideOffset(el,index),behavior:'instant'});}
    });
    observer.observe(el);
    el.addEventListener('scroll',scrolling,{passive:true});
    el.addEventListener('scrollend',settled);
    return()=>{observer.disconnect();clearTimeout(timer);el.removeEventListener('scroll',scrolling);el.removeEventListener('scrollend',settled);};
  },[]);

  function navigateByKey(event:KeyboardEvent<HTMLElement>){
    if(event.altKey||event.metaKey||event.ctrlKey||event.shiftKey)return;
    if(event.currentTarget===track.current&&event.target!==event.currentTarget)return;
    const index=event.key==='ArrowLeft'?current-1:event.key==='ArrowRight'?current+1:event.key==='Home'?0:event.key==='End'?sections.length-1:null;
    if(index===null)return;
    event.preventDefault();
    if(!sections[index])return;
    focusDot(sections[index].id);
    select(sections[index].id);
  }

  function pointerMoved(event:PointerEvent<HTMLDivElement>){
    const start=gesture.current;
    if(!start||event.pointerId!==start.id)return;
    const dx=Math.abs(event.clientX-start.x),dy=Math.abs(event.clientY-start.y);
    if(Math.max(dx,dy)>10){
      start.dragged=true;
      if(dx>dy)aligning.current=null;
    }
  }

  function goTo(index:number){
    const next=sections[index];
    if(!next)return;
    if((index===0||index===sections.length-1)&&document.activeElement?.matches('.lp-pagination button:not(.lp-page-dot)'))focusDot(next.id);
    select(next.id);
  }

  return <div className="lp-section-view lp-section-pager">
    <nav ref={nav} className="lp-pagination lp-surface-navigation" aria-label="Launchpad sections" onKeyDown={navigateByKey}>
      <button type="button" aria-label="Previous section" title="Previous section" disabled={current<=0} onClick={()=>goTo(current-1)}><ChevronLeft size={20}/></button>
      <div className="lp-page-dots">{sections.map((section,index)=><button key={section.id} type="button" className="lp-page-dot" data-section-dot={section.id}
        aria-label={'Show '+section.label} title={section.label} aria-current={active===section.id?'page':undefined} onClick={()=>goTo(index)}>
        <span className="lp-page-label" aria-hidden="true">{section.label}</span>
      </button>)}</div>
      <button type="button" aria-label="Next section" title="Next section" disabled={current>=sections.length-1} onClick={()=>goTo(current+1)}><ChevronRight size={20}/></button>
    </nav>
    <div ref={track} className="lp-carousel lp-section-slides" role="group" aria-label="Launchpad section pages" tabIndex={0} onKeyDown={navigateByKey}
      onWheelCapture={event=>{if(event.shiftKey||Math.abs(event.deltaX)>Math.abs(event.deltaY))aligning.current=null;}}
      onPointerDownCapture={event=>{
        if(!event.isPrimary||event.button!==0)return;
        gesture.current={id:event.pointerId,x:event.clientX,y:event.clientY,dragged:false};
        suppressClick.current=false;
      }}
      onPointerMoveCapture={pointerMoved}
      onPointerUpCapture={event=>{
        pointerMoved(event);
        if(event.pointerId===gesture.current?.id){suppressClick.current=gesture.current.dragged;gesture.current=null;}
      }}
      onPointerCancelCapture={()=>{aligning.current=null;suppressClick.current=true;gesture.current=null;}}
      onClickCapture={event=>{
        if(event.detail>0&&suppressClick.current){suppressClick.current=false;event.preventDefault();event.stopPropagation();}
      }}>
      {sections.map(section=><div key={section.id} className="lp-slide" data-lp-slide={section.id} data-active={active===section.id}
        role="group" aria-label={section.label} aria-hidden={active!==section.id||undefined} inert={active!==section.id}><div className="lp-slide-content">{section.content}</div></div>)}
    </div>
  </div>;
}
