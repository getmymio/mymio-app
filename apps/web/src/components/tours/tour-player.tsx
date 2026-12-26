'use client';

import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,type CSSProperties} from 'react';
import {createPortal} from 'react-dom';
import {ArrowLeft,ArrowRight,Check,List,Pause,Play,RotateCcw} from 'lucide-react';
import {gsap} from 'gsap';
import {guideSequence,guideTime} from '@/lib/tours/guide-sequence';
import {creationTour} from '@/lib/tours/creation';
import {creationFeatures} from '@/lib/tours/creation-features';
import {streamerGuideId} from '@/lib/tours/streamer-identity';
import {workspaceToolsTour} from '@/lib/tours/workspace-tools';
import {workspaceFeatures} from '@/lib/tours/workspace-features';
import {dialogGuideId,screenIdentity} from '@/lib/tours/screen-identity';
import {creationSubtour} from '@/lib/tours/creation-subtours';
import {toolDestinationTour} from '@/lib/tours/tool-destinations';
import {studioNavigationTour} from '@/lib/tours/studio-navigation-tour';
import {menuTour} from '@/lib/tours/menu-overviews';
import type {Tour,TourContext,TourStep} from '@/lib/tours/types';
import {ChatDialog} from '../chat-dialog';
import {TourScene} from './tour-scene';
import {workspaceArtPhase} from './workspace-art-phase';
import {StreamerStoryStage} from './streamer-story-stage';
import {GuidePreferenceSwitch} from './tour-preference-switch';
import './tour-player.css';

function withChapters(tour:Tour,features:readonly TourStep[]):Tour{
  if(!features.length)return tour;
  const [first,second,finish,...rest]=tour.steps;
  if(!second||!finish)return tour;
  const [firstFeature,...otherFeatures]=features;
  return {...tour,steps:[first,second,firstFeature,...otherFeatures,finish,...rest]};
}

function resolveBaseTour(context:TourContext):Tour{
  if(context.dialogId){
    const id=dialogGuideId(context);
    if(id){
      const current=studioNavigationTour(context)??creationSubtour(id)??toolDestinationTour(id);
      if(current)return current;
    }
    throw new Error('No guide for the current dialog.');
  }
  if(context.view==='addons'||context.view==='cue-cards'||context.view==='chat-lens')return menuTour(context.view);
  if(context.menuEntry&&context.menuEntry!=='streamer'&&context.menuEntry!=='launchpad')return menuTour(context.menuEntry);
  const studio=studioNavigationTour(context);
  if(studio)return studio;
  const creation=creationTour(context);
  if(creation)return withChapters(creation,creationFeatures(context,creation));
  const workspace=workspaceToolsTour(context);
  if(workspace)return withChapters(workspace,workspaceFeatures(context,workspace));
  throw new Error('No guide for the current workspace.');
}

export async function resolveTour(context:TourContext):Promise<Tour>{
  if(context.view==='launchpad'&&!context.dialogId){
    const {launchpadStory}=await import('@/lib/tours/launchpad-stories');
    return launchpadStory(context.menuEntry?'menu-launchpad':screenIdentity(context));
  }
  const destination=context.dialogId?dialogGuideId(context):context.menuEntry?'menu-'+context.menuEntry:streamerGuideId(context);
  if(destination==='menu-streamer'||destination?.startsWith('streamer-')){
    const {resolveStreamerStory}=await import('@/lib/tours/streamer-stories');
    const story=resolveStreamerStory(destination,context.advanced);
    if(story)return story;
    throw new Error('No storyboard for the current Streamer destination.');
  }
  return resolveBaseTour(context);
}

const reduceQuery='(prefers-reduced-motion: reduce)';
export function TourPlayer({tour,onClose,onShown}:{tour:Tour;onClose:()=>void;onShown:()=>void}){
  const [{index,beatIndex},setFrame]=useState({index:0,beatIndex:0}),[ended,setEnded]=useState(false);
  const [reduced,setReduced]=useState(()=>matchMedia(reduceQuery).matches);
  const [requested,setRequested]=useState(true),[rate,setRate]=useState(1);
  const [visible,setVisible]=useState(()=>!document.hidden),[dragging,setDragging]=useState(false);
  const running=requested&&visible&&!ended&&!dragging;
  const sequence=useMemo(()=>guideSequence(tour),[tour]);
  const stage=useRef<HTMLDivElement>(null),scrub=useRef<HTMLInputElement>(null);
  const counter=useRef<HTMLSpanElement>(null),hint=useRef<HTMLDivElement>(null);
  const effects=useRef<Animation[]>([]);
  const animated=running&&!reduced;
  const fills=useRef<HTMLDivElement>(null),chapters=useRef<HTMLOListElement>(null);
  const menu=useRef<HTMLDetailsElement>(null);
  const clock=useRef<gsap.core.Timeline|null>(null);
  const storyFrame=useRef<HTMLDivElement>(null);
  const currentFrame=useRef({index:0,beatIndex:0});
  const last=tour.steps.length-1;
  const step=tour.steps[index];
  const scene=step.storyboard;
  const beat=scene?.beats[beatIndex]??scene?.beats[0];

  useEffect(()=>{
    if(document.querySelector('dialog[open][aria-labelledby="screen-walkthrough-title"]'))onShown();
  },[onShown]);

  useEffect(()=>{
    const query=matchMedia(reduceQuery);
    const change=()=>setReduced(query.matches);
    const visibility=()=>{
      if(document.hidden)clock.current?.pause();
      setVisible(!document.hidden);
    };
    query.addEventListener('change',change);document.addEventListener('visibilitychange',visibility);
    return()=>{query.removeEventListener('change',change);document.removeEventListener('visibilitychange',visibility);};
  },[]);

  // The scene tree changes only on a cut. Everything between cuts, including
  // older CSS illustrations, is sampled from the same playhead on every seek.
  const draw=useCallback((time:number)=>{
    const root=stage.current,slider=scrub.current;
    if(!root||!slider)return;
    const f=sequence.locate(time);
    const text=guideTime(time);
    if(counter.current&&counter.current.textContent!==text)counter.current.textContent=text;
    slider.value=String(time);
    const accessible=text+' · '+sequence.chapters[f.index].title;
    if(slider.getAttribute('aria-valuetext')!==accessible)slider.setAttribute('aria-valuetext',accessible);
    if(f.index!==currentFrame.current.index||f.beatIndex!==currentFrame.current.beatIndex){
      currentFrame.current={index:f.index,beatIndex:f.beatIndex};
      setFrame(currentFrame.current);
    }
    root.style.setProperty('--guide-progress',String(f.progress));
    root.style.setProperty('--guide-beat',String(f.beat));
    root.style.setProperty('--guide-enter',String(1-(1-Math.min(1,f.elapsed/.48))**3));
    root.style.setProperty('--guide-change',String(1-(1-Math.min(1,f.offset/.38))**3));
    const scripted=!!tour.steps[f.index].storyboard;
    const art=storyFrame.current;
    if(art){
      art.style.setProperty('--story-phase',String(scripted?f.beat:f.progress));
      art.style.setProperty('--story-reveal',String(1-(1-Math.min(1,(scripted?f.offset:f.elapsed)/.82))**3));
    }
    for(const animation of effects.current)animation.currentTime=f.elapsed*1000;
  },[sequence,tour]);

  useLayoutEffect(()=>{
    const bars=fills.current?.querySelectorAll('i');
    if(!bars?.length)return;
    const timeline=gsap.timeline({paused:true,onUpdate:()=>draw(timeline.time()),onComplete:()=>{setEnded(true);setRequested(false);}});
    bars.forEach((bar,i)=>{
      const {start,seconds}=sequence.chapters[i];
      timeline.fromTo(bar,{scaleX:0},{scaleX:1,duration:seconds,ease:'none',immediateRender:false},start);
    });
    clock.current=timeline;
    draw(0);
    return()=>{timeline.kill();clock.current=null;};
  },[sequence,draw]);
  useLayoutEffect(()=>{
    const fallback=stage.current?.querySelector('.tour-scene-flow');
    const animations=fallback?.getAnimations({subtree:true})??[];
    for(const animation of animations)animation.pause();
    effects.current=animations;
    draw(clock.current?.time()??0);
    return()=>{effects.current=[];};
  },[draw,index,beatIndex,reduced]);
  useLayoutEffect(()=>{clock.current?.timeScale(rate);},[rate]);
  useLayoutEffect(()=>{
    if(running)clock.current?.play();else clock.current?.pause();
  },[running]);
  useEffect(()=>{
    const list=chapters.current, row=list?.children[index];
    if(!list||!row)return;
    const box=list.getBoundingClientRect(),item=row.getBoundingClientRect();
    if(item.bottom>box.bottom)list.scrollTop+=item.bottom-box.bottom;
    else if(item.top<box.top)list.scrollTop+=item.top-box.top;
  },[index]);

  function seek(time:number){
    const target=Math.max(0,Math.min(time,sequence.duration));
    clock.current?.seek(target,true);
    draw(target);
    setEnded(target===sequence.duration);
    if(target===sequence.duration)setRequested(false);
  }
  function choose(position:number){
    seek(sequence.chapters[position].start);
    if(ended)setRequested(true);
  }
  function toggle(){
    if(ended)choose(0);
    else setRequested(value=>!value);
  }
  useEffect(()=>{
    const dialog=stage.current?.closest('dialog');
    if(!dialog)return;
    function shortcut(event:KeyboardEvent){
      if(event.altKey||event.ctrlKey||event.metaKey||event.defaultPrevented)return;
      const target=event.target;
      if(!(target instanceof HTMLElement)||target.closest('dialog')!==dialog||target.closest('input,button,select,textarea,summary,a'))return;
      if(event.key===' '){event.preventDefault();if(!event.repeat)toggle();}
      if(event.key==='ArrowLeft'||event.key==='ArrowRight'){
        event.preventDefault();
        seek((clock.current?.time()??0)+(event.key==='ArrowLeft'?-5:5));
      }
    }
    dialog.addEventListener('keydown',shortcut);
    return()=>dialog.removeEventListener('keydown',shortcut);
  });
  return createPortal(<ChatDialog id="screen-walkthrough" title={tour.title} eyebrow="WALKTHROUGH" closeLabel="Close walkthrough" onClose={onClose} english>
    <div className="screen-tour" data-tour={tour.id} lang="en" translate="no" style={{'--tour-rate':1,'--tour-scene-time':sequence.chapters[index].seconds+'s'} as CSSProperties}>
      <div className="screen-tour-stage" ref={stage} data-moving={animated}>
          <div className="guide-composition" data-step={index} data-visual={step.visual}>
          {scene&&beat?<StreamerStoryStage scene={scene} beat={beat} previous={scene.beats[beatIndex-1]} frameRef={storyFrame}/>:
            <TourScene key={index} tourId={tour.id} step={step} playing={animated}
              phase={workspaceArtPhase(beatIndex)} frameRef={storyFrame}/>}
          </div>
          <div className="guide-seek">
            <div className="screen-tour-meter" aria-hidden="true" ref={fills}>
              {sequence.chapters.map(({seconds},i)=><span key={i} style={{flexGrow:seconds}}><i/></span>)}
            </div>
            <input ref={scrub} type="range" aria-label="Walkthrough position" min={0} max={sequence.duration} step="any" defaultValue={0}
              onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);setDragging(true);}}
              onLostPointerCapture={()=>setDragging(false)}
              onPointerMove={e=>{
                const rect=e.currentTarget.getBoundingClientRect();
                const x=Math.max(0,Math.min(rect.width,e.clientX-rect.left));
                const time=x/rect.width*sequence.duration;
                if(hint.current){
                  hint.current.textContent=guideTime(time)+' · '+sequence.chapters[sequence.locate(time).index].title;
                  const margin=hint.current.offsetWidth/2;
                  hint.current.style.left=Math.min(rect.width-margin,Math.max(margin,x))+'px';
                }
              }}
              onKeyDown={e=>{
                const time=clock.current?.time()??0;
                const moves:Record<string,number>={ArrowLeft:time-1,ArrowRight:time+1,ArrowDown:time-1,ArrowUp:time+1,Home:0,End:sequence.duration};
                if(Object.hasOwn(moves,e.key)){e.preventDefault();seek(moves[e.key]);}
              }}
              onInput={e=>seek(e.currentTarget.valueAsNumber)}/>
            <div ref={hint} className="guide-hint" aria-hidden="true"/>
          </div>
      </div>
      <div className="screen-tour-description">
          <div className="screen-tour-caption" aria-live="polite" aria-atomic="true">
            <small>Step {index+1} of {tour.steps.length}</small>
            <h3>{step.title}</h3><p>{beat?.caption??step.instruction}</p>
          </div>
        <details ref={menu} className="screen-tour-chapters" onBlur={e=>{if(e.relatedTarget&&!e.currentTarget.contains(e.relatedTarget))e.currentTarget.open=false;}} onKeyDown={e=>{
          if(e.key==='Escape'&&e.currentTarget.open){e.preventDefault();e.stopPropagation();e.currentTarget.open=false;e.currentTarget.querySelector('summary')?.focus();}
        }}>
          <summary className="button"><List size={16}/>Chapters <span>{tour.steps.length}</span></summary>
          <nav aria-label="Walkthrough chapters">
          <ol ref={chapters}>{tour.steps.map((chapter,i)=><li key={i}>
            <button type="button" aria-current={i===index?'step':undefined} onClick={()=>{
              choose(i);if(menu.current){menu.current.open=false;menu.current.querySelector('summary')?.focus();}
            }}>
              <span aria-hidden="true">{i+1}</span>{chapter.title}<time aria-hidden="true">{guideTime(sequence.chapters[i].start)}</time>
            </button>
          </li>)}</ol>
          </nav>
        </details>
      </div>
      <div className="screen-tour-controls">
        <button type="button" className="button screen-tour-transport" onClick={toggle}>
          {ended?<RotateCcw size={16}/>:requested?<Pause size={16}/>:<Play size={16}/>}
          {ended?'Replay':requested?'Pause':'Play'}</button>
        <select className="screen-tour-speed" aria-label="Walkthrough speed" value={rate} onChange={e=>setRate(Number(e.target.value))}>
          <option value="0.75">0.75× speed</option><option value="1">1× speed</option><option value="1.5">1.5× speed</option><option value="2">2× speed</option>
        </select>
        <span className="guide-time" aria-hidden="true"><span ref={counter}>0:00</span> / {guideTime(sequence.duration)}</span>
        <span className="screen-tour-state">{ended?'Walkthrough complete':running?'Playing automatically':'Paused'}</span>
        <div className="screen-tour-step-controls">
          <button type="button" className="button" aria-label="Previous step" disabled={index===0} onClick={()=>choose(index-1)}><ArrowLeft size={16}/><span>Back</span></button>
          {index<last?<button type="button" className="button" aria-label="Next step" onClick={()=>choose(index+1)}><span>Next</span><ArrowRight size={16}/></button>:
            <button type="button" className="button primary" onClick={onClose}><span>Got it</span><Check size={16}/></button>}
        </div>
      </div>
      <div className="screen-tour-preference"><GuidePreferenceSwitch/></div>
    </div>
  </ChatDialog>,document.querySelector('.workspace')??document.body);
}
