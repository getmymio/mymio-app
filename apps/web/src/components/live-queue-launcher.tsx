'use client';

import {useEffect,useState} from 'react';
import dynamic from 'next/dynamic';
import {ListOrdered} from 'lucide-react';
import {api} from '@/lib/api';
import type {QueueSummary} from '@/lib/live-queue';
import {operationActive,operationPercent,speechWorkPosition} from '@/lib/observability';
import {pollWhileVisible} from '@/lib/visible-polling';
import {useHeart} from './heart-context';
import {useObservability,useOperationStream} from './observability-provider';
import './live-queue-launcher.css';

const SidePanel=dynamic(()=>import('./live-queue').then(module=>module.LiveQueueSidePanel),{ssr:false});
const count=(value:number|undefined)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0?value:0;

function SpeechActivity({open}:{open:boolean}){
  const {operations,connection}=useObservability();
  useOperationStream(open);
  const active=open&&connection==='live'?operations.filter(value=>value.kind==='speech'&&operationActive(value)):[];
  if(!active.length)return null;
  return <section className="live-queue-engine" aria-label="Speech engine activity">
    <h3>Speech engine</h3>
    <ul>{active.slice(0,4).map(value=>{
      const {passage,chunk}=speechWorkPosition(value.details);
      const percent=operationPercent(value);
      const stage=[value.stage,passage,chunk,percent!==null?`${Math.round(percent)}%${chunk?' of chunk':value.details?.scope==='stage'?' of stage':''}`:''].filter(Boolean).join(' · ');
      return <li key={value.id}><strong>{value.label}</strong>{stage&&<small>{stage}</small>}</li>;
    })}</ul>
    {active.length>4&&<p className="muted">{active.length-4} more speech tasks</p>}
  </section>;
}

export function LiveQueueLauncher({open,onOpenChange}:{open:boolean;onOpenChange:(open:boolean)=>void}){
  const online=Boolean(useHeart().health);
  const [pending,setPending]=useState<number|null>(null);

  useEffect(()=>{
    if(!online||open)return;
    let request:AbortController|null=null;
    const stop=pollWhileVisible(async()=>{
      if(request)return;
      const controller=new AbortController();
      request=controller;
      const timer=setTimeout(()=>controller.abort(),6000);
      try{
        const value=await api<QueueSummary>('/api/live/queue?view=summary',{signal:controller.signal});
        if(!controller.signal.aborted)setPending(count(value.counts?.queued)+count(value.counts?.reviewing)+count(value.counts?.held)+(value.active?.delivery_phase==='preparing'?1:0));
      }catch{if(!controller.signal.aborted)setPending(null);}
      finally{clearTimeout(timer);if(request===controller)request=null;}
    },15000);
    return()=>{stop();request?.abort();};
  },[online,open]);

  const badge=online&&pending?pending:null;
  return <button type="button" className="icon-button live-queue-launcher" aria-label={open?'Close generation queue':'Open generation queue'}
      aria-expanded={open} aria-controls={open?'live-queue-side-panel':undefined}
      aria-description={badge?`${badge} alert${badge===1?' needs':'s need'} attention`:undefined} title={badge?`Queue · ${badge} pending`:'Generation queue'}
      onClick={()=>onOpenChange(!open)}>
      <ListOrdered size={16} aria-hidden="true"/><span className="live-queue-launcher-label">Queue</span>
      {badge&&<span className="live-queue-launcher-count" aria-hidden="true">{badge>99?'99+':badge}</span>}
    </button>;
}

export function LiveQueueDock({open,onClose}:{open:boolean;onClose:()=>void}){
  return open?<SidePanel open onClose={onClose} activity={<SpeechActivity open/>}/>:null;
}
