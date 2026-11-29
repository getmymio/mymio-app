'use client';

import {useCallback,useEffect,useRef,useState} from 'react';
import {Models,Training} from './tools';
import {SetupContinuation} from './setup-continuation';
import './voice-model-workspace.css';

type Section='models'|'training';

/** Both legacy routes remain valid, including model and training deep links. */
export function VoiceModelWorkspace({initialSection}:{initialSection:Section}){
  const [section,setSection]=useState<Section>(initialSection);
  const [visited,setVisited]=useState<Set<Section>>(()=>new Set([initialSection]));
  const [trainingBusy,setTrainingBusy]=useState(false);
  const busyRef=useRef(false);
  const onTrainingBusyChange=useCallback((busy:boolean)=>{busyRef.current=busy;setTrainingBusy(busy);},[]);
  useEffect(()=>{
    const path=window.location.pathname;
    const read=()=>{
      const url=new URL(window.location.href);
      if(url.pathname!==path)return;
      const requested=url.searchParams.get('tab');
      const next=requested==='models'||requested==='training'?requested:initialSection;
      if(next!=='training'&&busyRef.current){
        // Keep the live microphone or upload controls on screen through same-page Back/Forward.
        url.searchParams.set('tab','training');url.hash='';
        window.history.replaceState(window.history.state,'',`${url.pathname}${url.search}`);
        return;
      }
      setSection(next);setVisited(previous=>previous.has(next)?previous:new Set([...previous,next]));
    };
    read();window.addEventListener('popstate',read);window.addEventListener('hashchange',read);
    return()=>{window.removeEventListener('popstate',read);window.removeEventListener('hashchange',read);};
  },[initialSection]);
  function navigate(next:Section,focus=false){
    if(next!==section){
      if(section==='training'&&trainingBusy)return;
      setSection(next);setVisited(previous=>previous.has(next)?previous:new Set([...previous,next]));
      const url=new URL(window.location.href);url.searchParams.set('tab',next);url.hash='';
      window.history.pushState(null,'',`${url.pathname}${url.search}`);
    }
    if(focus)requestAnimationFrame(()=>document.getElementById(`voice-model-tab-${next}`)?.focus());
  }
  return <div className="voice-model-workspace" onClickCapture={event=>{
    if(event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
    const link=(event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
    if(!link||link.target==='_blank'||link.hasAttribute('download'))return;
    const destination=new URL(link.href),current=new URL(window.location.href);
    if(destination.origin!==current.origin||destination.pathname!==current.pathname)return;
    const requested=destination.searchParams.get('tab');
    const next=requested==='models'||requested==='training'?requested:initialSection;
    if(next===section)return;
    event.preventDefault();
    if(section==='training'&&trainingBusy)return;
    setSection(next);setVisited(previous=>previous.has(next)?previous:new Set([...previous,next]));
    window.history.pushState(null,'',`${destination.pathname}${destination.search}${destination.hash}`);
  }}>
    <SetupContinuation returnOnly/>
    <nav className="voice-model-tabs" role="tablist" aria-label="Voice model tools">
      {([{id:'models',label:'Speech models'},{id:'training',label:'Fine-tuning'}] as const).map(item=><button type="button" role="tab" key={item.id} id={`voice-model-tab-${item.id}`} aria-selected={section===item.id} aria-controls={`voice-model-panel-${item.id}`} tabIndex={section===item.id?0:-1} disabled={section==='training'&&trainingBusy&&item.id==='models'} aria-describedby={section==='training'&&trainingBusy?'voice-model-training-lock':undefined} onClick={()=>navigate(item.id)} onKeyDown={event=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(event.key)){event.preventDefault();navigate(event.key==='Home'?'models':event.key==='End'?'training':section==='models'?'training':'models',true);}}}>{item.label}</button>)}
    </nav>
    {section==='training'&&trainingBusy&&<p id="voice-model-training-lock" className="notice" role="status">Finish the current Fine-tuning action before switching to Speech models.</p>}
    <div role="tabpanel" id="voice-model-panel-models" aria-labelledby="voice-model-tab-models" hidden={section!=='models'}>{visited.has('models')&&<Models/>}</div>
    <div role="tabpanel" id="voice-model-panel-training" aria-labelledby="voice-model-tab-training" hidden={section!=='training'}>{visited.has('training')&&<Training onTabBusyChange={onTrainingBusyChange}/>}</div>
  </div>;
}
