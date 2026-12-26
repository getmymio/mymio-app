'use client';
import {useEffect,useRef,useState,type MouseEvent,type ReactNode} from 'react';
import Link from '@/components/app-link';
import {NavigationOverflow} from './navigation-overflow';
import {ProcessingSettings} from './processing-settings';
import {ModelMemorySettings} from './model-memory-settings';
import {SpeechBackendSettings} from './speech-backend-settings';
import {OpenVinoTrialSettings} from './openvino-trial-settings';
import {SpeechExpressionSettings} from './speech-expression-settings';
import {ObservabilitySettings} from './observability-settings';
import {ExtensionsSettings} from './extensions-settings';
import {GuidePreferenceSwitch} from './tours/tour-preference-switch';
import {ThemeChoices} from './workspace-theme';
import './settings-workflow.css';
import {AdvancedViewNotice,useInterfaceMode} from './interface-mode';

const sections=[
  {id:'workspace-status',label:'Status & setup',description:'Check the local engine and find installation or repair help.'},
  {id:'appearance',label:'Appearance',description:'Live and Studio share this look in your browser. OBS graphics stay the same.'},
  {id:'processing',label:'Performance',description:'Choose your processor, then balance response time and memory use.'},
  {id:'voice-expression',label:'Speech defaults',description:'Set shared speaking-style preferences. Each voice keeps its own recordings and generation settings.'},
  {id:'local-data',label:'Data & privacy',description:'Understand what stays in your local workspace and what is stored in this browser.'},
  {id:'observability-settings',label:'Logs & progress',description:'Choose the optional live log drawer and local history preferences.'},
] as const;
type SectionId=typeof sections[number]['id']|'extensions';
type Destination={section:SectionId;fragment:string};
const aliases:Record<string,SectionId>={'setup-help':'workspace-status','screen-guides':'workspace-status','model-memory':'processing','speech-backend':'processing','runtime-experiments':'processing','expression-private-preview':'voice-expression','word-timing':'voice-expression'};
const performancePanels=[
  {id:'processing',label:'Processor',advanced:false},
  {id:'model-memory',label:'Memory',advanced:false},
  {id:'speech-backend',label:'Speech backend',advanced:true},
  {id:'runtime-experiments',label:'Experiments',advanced:true},
] as const;
type PerformancePanel=typeof performancePanels[number]['id'];

function destination(fragment:string):Destination{
  if(fragment==='extensions')return{section:'extensions',fragment};
  const direct=sections.find(section=>section.id===fragment)?.id;
  const owner=document.getElementById(fragment)?.closest<HTMLElement>('[data-settings-section]')?.dataset.settingsSection;
  const alias=Object.prototype.hasOwnProperty.call(aliases,fragment)?aliases[fragment]:undefined;
  const section=direct??alias??sections.find(section=>section.id===owner)?.id??'workspace-status';
  return{section,fragment};
}

export function SettingsSections({connection,data,setup}:{connection:ReactNode;data:ReactNode;setup:ReactNode}){
  const {advanced,setMode}=useInterfaceMode();
  const [location,setLocation]=useState<Destination>({section:'workspace-status',fragment:''});
  const [visited,setVisited]=useState<Set<SectionId>>(()=>new Set(['workspace-status']));
  const [visitedPerformance,setVisitedPerformance]=useState<Set<PerformancePanel>>(()=>new Set());
  const performance=performancePanels.find(panel=>panel.id===location.fragment)?.id??'processing';
  useEffect(()=>{
    setVisited(previous=>previous.has(location.section)?previous:new Set([...previous,location.section]));
    if(location.section==='processing')setVisitedPerformance(previous=>previous.has(performance)?previous:new Set([...previous,performance]));
  },[location.section,performance]);
  const focusAfterNavigation=useRef<string|null>(null);
  useEffect(()=>{
    const followHash=()=>{
      let fragment='';
      try{fragment=decodeURIComponent(window.location.hash.slice(1));}catch{}
      focusAfterNavigation.current=fragment||null;
      setLocation(destination(fragment));
    };
    followHash();
    window.addEventListener('hashchange',followHash);
    window.addEventListener('popstate',followHash);
    return()=>{window.removeEventListener('hashchange',followHash);window.removeEventListener('popstate',followHash);};
  },[]);
  useEffect(()=>{
    // A card can grow after the first frame when its saved settings arrive.
    // Settle a nested bookmark while that layout loads, until the user takes
    // control. Ordinary category changes still move/focus only once.
    const wrapper=document.querySelector<HTMLElement>(`[data-settings-section="${location.section}"]`);
    const anchor=location.fragment!==location.section?document.getElementById(location.fragment):null;
    const target=anchor?.getClientRects().length?anchor:wrapper;
    if(!target||!wrapper)return;
    const settling=Boolean(location.fragment&&target!==wrapper&&typeof ResizeObserver!=='undefined');
    let focusPending=focusAfterNavigation.current===location.fragment;
    if(focusPending)focusAfterNavigation.current=null;
    let frame=0,stopped=false,timer:ReturnType<typeof setTimeout>|undefined,observer:ResizeObserver|undefined;
    const events=['wheel','touchstart','pointerdown','keydown','resize'] as const;
    const stop=()=>{
      stopped=true;focusPending=false;cancelAnimationFrame(frame);observer?.disconnect();if(timer)clearTimeout(timer);
      for(const event of events)window.removeEventListener(event,stop,true);
    };
    const move=()=>{
      if(stopped)return;
      if(location.fragment||focusPending)target.scrollIntoView({block:'start'});
      if(focusPending){
        const heading=target.matches('h2,h3')?target:target.querySelector<HTMLElement>('h2,h3')??wrapper.querySelector<HTMLElement>('h2');
        if(heading){heading.tabIndex=-1;heading.focus({preventScroll:true});}
        focusPending=false;
      }
      if(!settling)stop();
    };
    const schedule=()=>{
      if(stopped||frame)return;
      frame=requestAnimationFrame(()=>{frame=0;move();});
    };
    if(settling){
      observer=new ResizeObserver(schedule);observer.observe(wrapper);
      // Individual cards can change in opposite directions without changing
      // the total category height, while the bookmark's position still moves.
      for(const child of wrapper.children)if(child instanceof HTMLElement)observer.observe(child);
      for(const event of events)window.addEventListener(event,stop,{capture:true,passive:true});
      timer=setTimeout(stop,12000);
    }
    schedule();
    return stop;
  },[location]);
  function navigate(event:MouseEvent<HTMLAnchorElement>,fragment:string){
    if(event.button!==0||event.metaKey||event.ctrlKey||event.altKey||event.shiftKey)return;
    event.preventDefault();
    if(window.location.hash!==`#${fragment}`)window.history.pushState(null,'',`#${fragment}`);
    focusAfterNavigation.current=fragment;setLocation(destination(fragment));
  }
  const content:Record<Exclude<SectionId,'extensions'>,ReactNode>={
    'workspace-status':<>{connection}<section id="screen-guides" className="panel">
      <div className="panel-header"><h2>Screen guides</h2></div>
      <div className="panel-content"><GuidePreferenceSwitch/></div>
    </section><details className="settings-more-controls" open={location.fragment==='setup-help'||undefined}><summary>Setup help</summary>{setup}</details></>,
    appearance:<ThemeChoices/>,
    processing:<>
      <nav className="settings-card-links" aria-label="Performance controls">{performancePanels.filter(panel=>advanced||!panel.advanced||panel.id===performance).map(panel=><a key={panel.id} href={`#${panel.id}`} aria-current={performance===panel.id?'location':undefined} onClick={event=>navigate(event,panel.id)}>{panel.label}</a>)}</nav>
      {!advanced&&performancePanels.find(panel=>panel.id===performance)?.advanced&&<div className="settings-advanced-destination"><p>These controls are available in Advanced view.</p><button className="button small" onClick={()=>setMode('advanced')}>Show advanced controls</button></div>}
      {performancePanels.map(panel=><div key={panel.id} data-performance-panel={panel.id} hidden={performance!==panel.id}>{(visitedPerformance.has(panel.id)||location.section==='processing'&&performance===panel.id)&&(panel.id==='processing'?<ProcessingSettings/>:panel.id==='model-memory'?<ModelMemorySettings/>:panel.id==='speech-backend'?<SpeechBackendSettings/>:<OpenVinoTrialSettings/>)}</div>)}
    </>,
    'voice-expression':<><SpeechExpressionSettings compact/><details className="settings-more-controls" open={location.fragment==='word-timing'||undefined}><summary>Word timing</summary><aside id="word-timing" className="settings-word-timing"><p>Optional audio-based word timing.</p><Link data-advanced className="button small" href="/models/#word-timing">Manage the word timing model</Link><AdvancedViewNotice title="Word timing is an Advanced tool"/></aside></details></>,
    'local-data':<>{data}<p data-advanced>To keep or expire generated streaming audio, open <Link href="/streamer/?tab=queue#alert-queue-settings">Live audio and queue settings</Link>.</p></>,
    'observability-settings':<ObservabilitySettings/>,
  };
  return <div className="settings-workspace">
    <nav id="settings-sections" className="settings-navigation" aria-label="Settings sections">{sections.map(section=><a key={section.id} href={`#${section.id}`} onClick={event=>navigate(event,section.id)} aria-current={location.section===section.id?'location':undefined}>{section.label}</a>)}</nav><NavigationOverflow target="settings-sections" label="settings sections"/>
    {sections.map(section=><div className="settings-section" data-settings-section={section.id} key={section.id} hidden={location.section!==section.id}>{(visited.has(section.id)||location.section===section.id)&&<><header className="settings-category-heading"><h2 id={`settings-category-${section.id}`} tabIndex={-1}>{section.label}</h2><p>{section.description}</p></header>{content[section.id]}</>}</div>)}
    {location.section==='extensions'&&<div id="extensions" className="settings-section" data-settings-section="extensions">
      <header className="settings-category-heading"><h2 tabIndex={-1}>Add-ons</h2></header>
      <ExtensionsSettings/>
    </div>}
  </div>;
}
