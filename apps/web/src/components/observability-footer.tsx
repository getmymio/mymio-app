'use client';
import {useEffect,useRef,useState} from 'react';
import {ChevronDown,ChevronUp,Terminal} from 'lucide-react';
import Link from './app-link';
import {useLogStream,useObservability} from './observability-provider';
import {LogRows,OperationCards} from './observability-ui';
import {operationActive,operationPercent,speechWorkPosition} from '@/lib/observability';
import './observability.css';

export function ObservabilityFooter(){
  const {events,operations,connection,gap,reconnect,drawerOpen:open,setDrawerOpen}=useObservability();
  const drawer=useRef<HTMLElement>(null),toggle=useRef<HTMLButtonElement>(null);
  const [height,setHeight]=useState(52);
  useLogStream(open);
  useEffect(()=>{
    const element=drawer.current;if(!element)return;
    const navigation=document.querySelector('.mobile-primary-navigation');
    const measure=()=>{const size=Math.ceil(element.getBoundingClientRect().height);setHeight(size);document.documentElement.style.setProperty('--log-drawer-height',`${size}px`);document.documentElement.style.setProperty('--log-navigation-height',`${Math.ceil(navigation?.getBoundingClientRect().height??0)}px`);};
    measure();const observer=new ResizeObserver(measure);observer.observe(element);if(navigation)observer.observe(navigation);
    return()=>{observer.disconnect();document.documentElement.style.removeProperty('--log-drawer-height');document.documentElement.style.removeProperty('--log-navigation-height');};
  },[]);
  useEffect(()=>{
    if(!open)return;
    // Reserve the actual drawer height and reveal a focused form control when
    // expanding it changes the usable viewport. No focus trap is needed.
    const focused=document.activeElement;
    if(focused instanceof HTMLElement&&focused.classList.contains('observability-top-toggle')){toggle.current?.focus({preventScroll:true});return;}
    if(focused instanceof HTMLElement&&!drawer.current?.contains(focused)&&focused.matches('input,textarea,select,button')){
      const frame=requestAnimationFrame(()=>focused.scrollIntoView({block:'nearest',behavior:'instant'}));return()=>cancelAnimationFrame(frame);
    }
  },[open,height]);
  const collapse=()=>{setDrawerOpen(false);requestAnimationFrame(()=>toggle.current?.focus({preventScroll:true}));};
  const active=operations.filter(operationActive);
  const current=active.find(value=>value.status==='running')??active[0];
  const percent=current&&connection==='live'?operationPercent(current):null;
  const connectionText=connection==='offline'?'Heart offline':connection==='reconnecting'?'Reconnecting…':connection==='stopped'?'Connection stopped':'Checking activity…';
  const stage=current&&current.stage!==current.label?current.stage:'';
  const {passage,chunk}=speechWorkPosition(current?.details);
  const activity=current?[current.label,stage,passage,chunk].filter(Boolean).join(' · '):'';
  const summary=activity&&connection!=='live'?`Last seen · ${activity}`:activity||(connection==='live'?'No active operations':connectionText);
  const metadata=[current?.status==='queued'?'Queued':null,
    percent!==null?`${Math.round(percent)}%${chunk?' of chunk':current?.details?.scope==='stage'?' of stage':''}`:null,
    active.length>1?`+${active.length-1} more`:null].filter(Boolean).join(' · ');
  return <><div className="observability-drawer-space" style={{height}} aria-hidden="true"/>
  <aside ref={drawer} className={`observability-footer${open?' is-open':''}`} aria-label="Live log viewer" onKeyDown={event=>{if(event.key==='Escape'&&open){event.preventDefault();event.stopPropagation();collapse();}}}>
    <button ref={toggle} className="observability-drawer-toggle" aria-label={open?'Collapse live log drawer':'Expand live log drawer'} aria-describedby="live-log-activity" aria-expanded={open} aria-controls="live-log-drawer" onClick={()=>setDrawerOpen(!open)}>
      <Terminal size={16} aria-hidden="true"/><strong>Live log</strong><span className="observability-drawer-context" id="live-log-activity" title={summary}>
        <span className="observability-current-action">{summary}</span>{metadata&&<span className="observability-current-meta">{metadata}</span>}
      </span>{open?<ChevronDown size={18} aria-hidden="true"/>:<ChevronUp size={18} aria-hidden="true"/>}
    </button>
    <span className="observability-activity-announcement" role="status">{summary}</span>
    <div id="live-log-drawer" className="observability-footer-body" hidden={!open}>{open&&<><OperationCards operations={operations} compact/>
      <div className="observability-actions"><p className="observability-help" role="status">{connection==='live'?'Showing recent session messages.':connection==='offline'?'Heart is offline. Messages already loaded are kept.':connection==='stopped'?'The live connection stopped. Choose Reconnect live logs to retry.':'Waiting for the live connection. Previously loaded messages are kept.'}</p><button className="text-button" onClick={reconnect} disabled={connection==='offline'}>Reconnect live logs</button><Link className="text-button" href="/observability/">Search history & progress</Link></div>
      {gap&&<p className="notice" role="status">{gap}</p>}
      <div className="observability-footer-log" tabIndex={0} aria-label="Scrollable live log"><LogRows events={events.slice(-50).reverse()} operations={operations} compact/>{!events.length&&<p className="observability-empty">No log entries received yet.</p>}</div>
    </>}</div>
  </aside></>;
}
