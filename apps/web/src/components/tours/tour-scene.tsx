'use client';

import {useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject} from 'react';
import {
  ArrowRight, AudioLines, CircleDot, ListChecks, PanelTop, Pencil, Signal, Captions, Check, Clapperboard, Database, FileAudio,
  Folder, Headphones, Image, Layers, Link2, ListOrdered, MessageCircle, Mic, Monitor,
  MousePointer2, Play, ScanLine, Search, SlidersHorizontal, Type, Workflow, type LucideIcon,
} from 'lucide-react';
import type {TourStep} from '@/lib/tours/types';
import {getScreenDemo} from './screen-demos';
import type {ScreenDemo} from './screen-demo-types';
import {ProcessArt} from './tour-process-art';
import {AudioArt} from './tour-audio-art';
import {TimelineArt} from './tour-timeline-art';
import {renderCreationWorkspaceArt} from './creation-workspace-art';
import {renderStudioWorkspaceArt} from './studio-workspace-art';
import {renderToolsWorkspaceArt} from './tools-workspace-art';
import type {WorkspaceArtPhase} from './workspace-art-phase';
import './tour-scene.css';
import './tour-direction.css';
import './workspace-art.css';

type Visual = TourStep['visual'];
const icons: Record<Visual, readonly [LucideIcon, LucideIcon]> = {
  capture: [Mic, FileAudio], wave: [FileAudio, AudioLines], edit: [Type, Captions],
  route: [MessageCircle, Workflow], queue: [MessageCircle, ListOrdered], design: [Layers, Image],
  connect: [Link2, Monitor], inspect: [Search, ScanLine], timeline: [Clapperboard, Layers],
  storage: [Folder, Database], play: [Play, Headphones], settings: [SlidersHorizontal, SlidersHorizontal],
};

// The overlay preview uses original vector artwork and has no external assets.
function IllustratedAlert({demo}:{demo:ScreenDemo}) {
  const fields=demo.fields;
  const field=(name:string)=>fields.find(entry=>entry.label===name)?.value??'';
  const topic=[demo.surface,demo.action,demo.result,...fields.flatMap(entry=>[entry.label,entry.value])].join(' ');
  const positioned=Boolean(field('Vertical position')||field('Horizontal position'));
  const layout=positioned?'position':/lower third|frequency spectrum/i.test(topic)?'lower':/stars\.gif|background image/i.test(topic)?'stars':
    /caption style|kinetic reveal|typewriter/i.test(topic)?'text':/amount badge/i.test(topic)?'amount':
    /message above head/i.test(topic)?'stack':/shiba/i.test(topic)?'shiba':/avatar|mouth-(?:open|closed)/i.test(topic)?'head':'card';
  const coordinate=(name:string,defaultValue:number)=>{
    const value=parseFloat(field(name));
    return (Number.isFinite(value)?Math.max(0,Math.min(value,98)):defaultValue)+'%';
  };
  const position=positioned?{'--tour-position-x':coordinate('Horizontal position',4),'--tour-position-y':coordinate('Vertical position',70)} as CSSProperties:undefined;
  const message=demo.example;
  return <div className="tour-illustrated-overlay" data-layout={layout} style={position}>
    <svg viewBox="0 0 420 126" preserveAspectRatio="none" className="tour-broadcast-set">
      <defs><pattern id="tour-stream-grid" width="23" height="18" patternUnits="userSpaceOnUse"><path d="M0 18H23V0" fill="none" stroke="#e5d9cc" strokeWidth=".8"/></pattern></defs>
      <rect width="420" height="126" fill="#fbf5eb"/><rect width="420" height="126" fill="url(#tour-stream-grid)"/>
      <path d="M0 99 84 47l61 43 49-30 52 29 72-55 102 54v38H0Z" fill="#dfbba4"/>
      <path d="m285 126 72-51 63 30v21Z" fill="#b78b78"/>
      {layout==='stars'&&<g className="tour-starry-set"><rect width="420" height="126" fill="#253d68"/>{[[24,23,5],[73,54,3],[114,15,5],[150,94,6],[198,30,3],[229,111,4],[288,21,7],[333,75,4],[389,29,5],[34,101,4],[358,103,6]].map(([x,y,s])=><path key={x} transform={'translate('+x+' '+y+') scale('+s+')'} d="m0-1 .27.72L1 0 .27.28 0 1-.27.28-1 0l.73-.28Z" fill="#ffe4a2"/>)}</g>}
    </svg>
    <div className="tour-alert-dock"><div className="tour-alert-preview">
      {layout==='shiba'&&<svg className="tour-alert-host" viewBox="0 0 64 64">
        <rect x="1" y="1" width="62" height="62" rx="16" fill="#ffe1b6"/><path d="m9 27 2-20 16 9q7-2 13 0l14-10 1 23q5 23-22 26Q8 53 9 27Z" fill="#e79a4d" stroke="#895228" strokeWidth="2"/><path d="m15 19 1-8 8 7m20 1 7-8v10" fill="#eac0a8"/><path d="M10 33q12-4 22 9 9-12 23-10-2 22-23 24Q13 54 10 33Z" fill="#fff4e0"/><path d="M20 29h4m16 0h4" stroke="#372f2d" strokeWidth="3" strokeLinecap="round"/><path d="m27 37 5 5 6-5q-5-4-11 0Z" fill="#3d3029"/><path d="M32 42q-3 5-7 3m7-3q3 5 7 2" fill="none" stroke="#75523b" strokeWidth="2"/></svg>}
      {(layout==='head'||layout==='stack'||layout==='card')&&<svg className="tour-alert-host" viewBox="0 0 64 64" aria-hidden="true"><rect x="1" y="1" width="62" height="62" rx="17" fill="var(--art-wash)"/>
        <path d="M9 63q0-16 16-20h14q16 5 17 20" fill="#494250"/>
        <path d="m26 42 1 7 5 4 6-4v-9" fill="#d08e5b"/><path d="M17 25q-2-18 16-18t16 18l-3 10q-2 11-14 12-12-1-15-13Z" fill="#f3bf89" stroke="#304354" strokeWidth="1.8"/>
        <path d="M15 29 13 15l8-6 11-4 6 3 9 1 5 12-5 8-3-12q-8 4-18 2l-7 10Z" fill="#394e61"/>
        <path d="M25 29h3m8 0h3" stroke="#2d3e4a" strokeWidth="2.8" strokeLinecap="round"/><path className="tour-host-mouth" d="M28 36q4 5 9 0" fill="#934740" stroke="#7b413d" strokeWidth="1.3"/>
        <path d="M12 29v-6q1-16 20-17 18 1 20 17v11" fill="none" stroke="#294259" strokeWidth="3"/><rect x="10" y="25" width="7" height="14" rx="3" fill="#284c72"/><rect x="47" y="25" width="7" height="14" rx="3" fill="#284c72"/>
      </svg>}
      {layout==='amount'&&<span className="tour-alert-amount">{message.match(/[\d.,]+\s*(?:PLN|EUR|USD|zł)/i)?.[0]??field('Added block')}</span>}
      {layout==='lower'&&<svg className="tour-frequency-mark" width="58" height="24" viewBox="0 0 60 24">{[6,12,20,14,9,18,22,12,7].map((h,i)=><rect key={i} x={i*6} y={12-h/2} width="4" height={h} rx="2" fill="#92e7d6"/>)}</svg>}
      <div className="tour-alert-message">{layout==='text'?message.split(/\s+/).map((word,i,words)=><span key={i} style={{'--tour-word-fraction':i/words.length} as CSSProperties}>{word+' '}</span>):message}</div>
      {(layout==='head'||layout==='card'||layout==='shiba')&&<AudioLines size={20}/>}
    </div></div>
  </div>;
}

function SignalMeter() {
  return <div className="tour-signal-meter"><Signal size={28}/><div className="tour-meter-bars">
    {Array.from({length:24},(_,i)=><i key={i} style={{height:(26+i*2.35)+'%',background:i<16?'var(--art-success)':i<20?'#739857':'#ddb46a'}}/>)}
    <div className="tour-meter-cover"/></div></div>;
}

function ExampleMeter({demo}:{demo:ScreenDemo}) {
  const field=(label:RegExp)=>demo.fields.find(entry=>label.test(entry.label))?.value;
  const subject=[demo.surface,demo.action,...demo.fields.map(entry=>entry.label)].join(' ');
  if(/microphone volume|input level|audio mixer|playback details|intro and background|background audio|sound mix/i.test(subject)) return <SignalMeter/>;
  const total=field(/^total$/i);
  if(total) return <div className="tour-amount-result"><ListChecks size={23}/><span>{total}</span></div>;
  const progress=field(/^progress$/i) || demo.result;
  const ratio=progress.match(/(\d+(?:\.\d+)?)\s*(?:\/|of)\s*(\d+(?:\.\d+)?)/i);
  const current=field(/^current$/i),target=field(/^target(?: amount)?$/i);
  const fraction=ratio?Number(ratio[1])/Number(ratio[2]):(current&&target?parseFloat(current)/parseFloat(target):NaN);
  const value=ratio?progress:current&&target?current+' / '+target:field(/stage|progress|installation|status|current activity/i)||demo.result;
  const style=Number.isFinite(fraction)?{'--tour-fraction':Math.min(1,Math.max(0,fraction))*100+'%'} as CSSProperties:undefined;
  return <div className="tour-progress-box">
    <span>{value}</span><div className="tour-progress-track" style={style} data-known={Boolean(style)}>
      <i className="tour-progress-change"/>
    </div>
  </div>;
}

function IllustratedOutput({demo,step}:{demo:ScreenDemo;step:TourStep}) {
  if(demo.kind==='overlay'||demo.fields.some(field=>field.label==='Talking'&&/mouth|image|\.png/i.test(field.value)))return <IllustratedAlert demo={demo}/>;
  if(demo.kind==='wave')return <AudioArt demo={demo} step={step}/>;
  if(demo.kind==='meter')return <><ExampleMeter demo={demo}/><div className="tour-output-example"><CircleDot size={15}/>{demo.example}</div></>;
  if(demo.kind==='timeline')return <TimelineArt demo={demo}/>;
  return <ProcessArt demo={demo} step={step}/>;
}

export function TourScene({step,playing,tourId,phase,frameRef}:{step:TourStep;playing:boolean;tourId:string;phase:WorkspaceArtPhase;frameRef:RefObject<HTMLDivElement|null>}) {
  const [started,setStarted] = useState(playing);
  useEffect(()=>{if(playing)setStarted(true);},[playing]);
  const scene=useRef<HTMLDivElement>(null);
  const demo=getScreenDemo(tourId,step);
  const illustration=renderStudioWorkspaceArt(tourId,demo,step,phase)??renderCreationWorkspaceArt(tourId,demo,step,phase)??
    renderToolsWorkspaceArt(tourId,demo,step,phase);
  const tabs=demo.tabs.includes(demo.activeTab)?demo.tabs:[...demo.tabs,demo.activeTab];
  const [SourceIcon,ResultIcon]=icons[step.visual];
  const frames=demo.frames ?? [demo.activeTab,demo.action,demo.result];
  // Anchor the illustrated cursor to real geometry, including wrapped labels and desktop zoom.
  useLayoutEffect(()=>{
    const root=scene.current;
    if(!root)return;
    function placeCursor(){
      if(!root)return;
      const area=root.getBoundingClientRect();
      root.querySelectorAll<HTMLElement>('[data-tour-target]').forEach(target=>{
        const name=target.dataset.tourTarget!;
        const box=target.getBoundingClientRect();
        const x=box.left-area.left+box.width*(name==='action'?.80:name==='field'?.58:.52)-4;
        const y=box.top-area.top+box.height*.58-4;
        root.style.setProperty('--tour-'+name+'-x',x+'px');
        root.style.setProperty('--tour-'+name+'-y',y+'px');
      });
    }
    placeCursor();
    const observer=new ResizeObserver(placeCursor);
    observer.observe(root);
    root.querySelectorAll<HTMLElement>('[data-tour-target]').forEach(target=>observer.observe(target));
    return ()=>observer.disconnect();
  },[tourId,step]);
  if(illustration){
    const description=phase==='input'?demo.fields.map(field=>`${field.label}: ${field.value}`).join('. '):
      phase==='action'?demo.action:[demo.result,demo.example].join('. ');
    return <div ref={frameRef} className="tour-scene workspace-art-stage" data-playing={playing} data-workspace-phase={phase}
      role="img" aria-label={step.title} aria-description={description} lang="en" translate="no">
      <div className="workspace-art-content" aria-hidden="true">{illustration}</div>
    </div>;
  }
  return <div ref={scene} className="tour-scene" data-started={started} data-playing={playing} data-visual={step.visual} data-kind={demo.kind}
    role="img" aria-label={step.from+' → '+step.to} aria-description={[demo.surface,...frames].join('. ')}>
    <div className="tour-scene-flow" aria-hidden="true">
      <div className="tour-screen-bar"><PanelTop size={19}/><strong>{demo.surface}</strong></div>
      <div className="tour-screen-tabs">{tabs.map(tab=><span key={tab} className={tab===demo.activeTab?'tour-selected-tab':undefined} data-tour-target={tab===demo.activeTab?'tab':undefined}>{tab}</span>)}</div>
      <div className="tour-workarea">
        <div className="tour-origin-tile">
          <div className="tour-example-fields">
            {demo.fields.map((field,i)=><div key={i} className="tour-example-field"><span>{field.label}</span>
              <div className="tour-field-input" data-tour-target={i===0?'field':undefined}>{i===0&&<Pencil size={13}/>}<b>{field.value}</b></div>
            </div>)}
          </div>
          <div className="tour-origin-drawing"><div className="tour-action-control" data-tour-target="action"><SourceIcon size={16}/><span>{demo.action}</span><ArrowRight size={15}/></div></div>
        </div>
        <div className="tour-result-tile" data-tour-target="result">
          <div className="tour-output-title"><ResultIcon size={16}/><span>{demo.result}</span><span className="tour-output-check"><Check size={14}/></span></div>
          <div className="tour-rich-output"><IllustratedOutput demo={demo} step={step}/></div>
        </div>
      </div>
      <div className="tour-frame-strip">
        {frames.map((caption,i)=>{const Icon=[MousePointer2,ListChecks,Check][i];return <div key={i} className={'tour-frame tour-frame-'+i}><span><Icon size={15}/></span><b>{caption}</b><i>{i+1} / 3</i></div>;})}
      </div>
      <MousePointer2 size={30} strokeWidth={1.75} className="tour-origin-pointer"/><span className="tour-pointer-ring"/>
    </div>
  </div>;
}
