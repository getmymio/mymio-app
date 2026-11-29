'use client';

import {useEffect,useState} from 'react';
import {ChevronLeft,ChevronRight} from 'lucide-react';

/** Keep every destination discoverable when a tab bar needs horizontal scrolling. */
export function NavigationOverflow({target,label}:{target:string;label:string}){
  const [edges,setEdges]=useState({left:false,right:false});
  useEffect(()=>{
    const nav=document.getElementById(target);if(!nav)return;
    let frame=0;
    const measure=()=>{frame=0;setEdges({left:nav.scrollLeft>2,right:nav.scrollWidth-nav.clientWidth-nav.scrollLeft>2});};
    const selected=()=>{
      cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>{
        const active=nav.querySelector<HTMLElement>('[aria-selected="true"],[aria-current="location"]');
        if(active&&nav.scrollWidth>nav.clientWidth){const rect=active.getBoundingClientRect(),bounds=nav.getBoundingClientRect();if(rect.left<bounds.left||rect.right>bounds.right)nav.scrollLeft+=rect.left<bounds.left?rect.left-bounds.left:rect.right-bounds.right;}
        measure();
      });
    };
    const resize=new ResizeObserver(selected);resize.observe(nav);
    const changes=new MutationObserver(selected);changes.observe(nav,{subtree:true,attributes:true,attributeFilter:['aria-selected','aria-current']});
    nav.addEventListener('scroll',measure,{passive:true});selected();
    return()=>{cancelAnimationFrame(frame);resize.disconnect();changes.disconnect();nav.removeEventListener('scroll',measure);};
  },[target]);
  const move=(direction:number)=>{const nav=document.getElementById(target);nav?.scrollBy({left:direction*Math.max(160,nav.clientWidth*.75),behavior:'auto'});};
  if(!edges.left&&!edges.right)return null;
  return <div className="navigation-overflow" role="group" aria-label={`${label} scroll controls`}><button type="button" className="text-button" disabled={!edges.left} aria-label={`Show previous ${label}`} onClick={()=>move(-1)}><ChevronLeft size={15}/>Previous</button><span>More sections</span><button type="button" className="text-button" disabled={!edges.right} aria-label={`Show more ${label}`} onClick={()=>move(1)}>More<ChevronRight size={15}/></button></div>;
}
