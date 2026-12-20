'use client';

import {useEffect,useLayoutEffect,useRef,useState,type CSSProperties} from 'react';
import {createPortal} from 'react-dom';
import {ArrowLeft,ArrowRight,Check,List,Pause,Play,RotateCcw} from 'lucide-react';
import {gsap} from 'gsap';
import {animate} from 'motion/mini';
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
import {workspaceArtIndex,workspaceArtPhase} from './workspace-art-phase';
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
      const current=creationSubtour(id)??toolDestinationTour(id);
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
function readingTime(step:TourStep){
  if(step.storyboard)return step.storyboard.beats.reduce((total,beat)=>total+beat.seconds,0);
  const words=(step.title+' '+step.instruction).trim().split(/\s+/).length;
  return Math.max(7,Math.min(12,words/3));
}

export function TourPlayer({tour,onClose,onShown}:{tour:Tour;onClose:()=>void;onShown:()=>void}){
  const [{index,beatIndex},setFrame]=useState({index:0,beatIndex:0}),[ended,setEnded]=useState(false);
  const [reduced,setReduced]=useState(()=>matchMedia(reduceQuery).matches);
  const [requested,setRequested]=useState(true),[rate,setRate]=useState(1);
  const [visible,setVisible]=useState(()=>!document.hidden),[sceneRun,setSceneRun]=useState(0);
  const running=requested&&visible&&!ended;
  const animated=running&&!reduced;
  const fills=useRef<HTMLDivElement>(null),caption=useRef<HTMLDivElement>(null),chapters=useRef<HTMLOListElement>(null);
  const menu=useRef<HTMLDetailsElement>(null);
  const clock=useRef<gsap.core.Timeline|null>(null);
  const storyFrame=useRef<HTMLDivElement>(null);
  const currentFrame=useRef({index:0,beatIndex:0});
  const entrance=useRef<ReturnType<typeof animate>|null>(null);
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

  // One clock drives chapter changes and meter transforms, including when the
  // artwork is stationary. The walkthrough never operates a workspace control.
  useLayoutEffect(()=>{
    const bars=fills.current?.querySelectorAll('i');
    if(!bars?.length)return;
    const chapters=tour.steps.map(step=>readingTime(step));
    const syncFrame=(time:number)=>{
      let index=0,elapsed=time;
      while(index<chapters.length-1&&elapsed>=chapters[index])elapsed-=chapters[index++];
      const beats=tour.steps[index].storyboard?.beats;
      const progress=Math.min(1,elapsed/chapters[index]);
      let beatIndex=beats?0:workspaceArtIndex(progress);
      while(beats&&beatIndex<beats.length-1&&elapsed>=beats[beatIndex].seconds)elapsed-=beats[beatIndex++].seconds;
      if(index!==currentFrame.current.index||beatIndex!==currentFrame.current.beatIndex){
        currentFrame.current={index,beatIndex};
        setFrame(currentFrame.current);
      }
      if(storyFrame.current){
        const reveal=Math.min(1,elapsed/.82);
        storyFrame.current.style.setProperty('--story-reveal',String(1-(1-reveal)**3));
        storyFrame.current.style.setProperty('--story-phase',String(beats?Math.min(1,elapsed/beats[beatIndex].seconds):progress));
      }
    };
    const timeline=gsap.timeline({paused:true,onUpdate:()=>syncFrame(timeline.time()),onComplete:()=>{setEnded(true);setRequested(false);}});
    bars.forEach((bar,position)=>{
      const label='step-'+position;
      timeline.addLabel(label);
      timeline.fromTo(bar,{scaleX:0},{scaleX:1,duration:chapters[position],ease:'none',immediateRender:false},label);
    });
    clock.current=timeline;
    return()=>{timeline.kill();clock.current=null;};
  },[tour]);
  useLayoutEffect(()=>{clock.current?.timeScale(rate);},[rate]);
  useLayoutEffect(()=>{
    if(running)clock.current?.play();else clock.current?.pause();
  },[running]);
  useLayoutEffect(()=>{
    if(!caption.current||reduced)return;
    const fade=animate(caption.current,{opacity:[.85,1]},{duration:.18});
    entrance.current=fade;
    return()=>{fade.cancel();entrance.current=null;};
  },[index,reduced,sceneRun]);
  useLayoutEffect(()=>{
    if(animated)entrance.current?.play();else entrance.current?.pause();
  },[animated,index,sceneRun]);
  useEffect(()=>{
    const list=chapters.current, row=list?.children[index];
    if(!list||!row)return;
    const box=list.getBoundingClientRect(),item=row.getBoundingClientRect();
    if(item.bottom>box.bottom)list.scrollTop+=item.bottom-box.bottom;
    else if(item.top<box.top)list.scrollTop+=item.top-box.top;
  },[index]);

  function choose(position:number){
    clock.current?.seek('step-'+position,true);
    currentFrame.current={index:position,beatIndex:0};
    setFrame(currentFrame.current);setSceneRun(n=>n+1);setEnded(false);
    storyFrame.current?.style.setProperty('--story-reveal','1');
    storyFrame.current?.style.setProperty('--story-phase','0');
    if(ended)setRequested(true);
  }
  function toggle(){
    if(ended)choose(0);
    else setRequested(value=>!value);
  }
  return createPortal(<ChatDialog id="screen-walkthrough" title={tour.title} eyebrow="SCREEN GUIDE" closeLabel="Close walkthrough" onClose={onClose} english>
    <div className="screen-tour" data-tour={tour.id} lang="en" translate="no" style={{'--tour-rate':rate,'--tour-scene-time':readingTime(step)+'s'} as CSSProperties}>
      <div className="screen-tour-stage">
          {scene&&beat?<StreamerStoryStage scene={scene} beat={beat} previous={scene.beats[beatIndex-1]} frameRef={storyFrame}/>:
            <TourScene key={index+'-'+sceneRun} tourId={tour.id} step={step} playing={animated}
              phase={workspaceArtPhase(beatIndex)} frameRef={storyFrame}/>}
          <div className="screen-tour-meter" aria-hidden="true" ref={fills}>
            {tour.steps.map((_,i)=><span key={i} data-read={reduced&&i<=index}><i/></span>)}
          </div>
      </div>
      <div className="screen-tour-description">
          <div ref={caption} className="screen-tour-caption" aria-live="polite" aria-atomic="true">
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
              <span aria-hidden="true">{i+1}</span>{chapter.title}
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
          <option value="1">1× speed</option><option value="1.5">1.5× speed</option><option value="2">2× speed</option>
        </select>
        <span className="screen-tour-state">{ended?'Walkthrough complete':running?'Playing automatically':'Paused'}</span>
        <div className="screen-tour-step-controls">
          <button type="button" className="button" aria-label="Previous step" disabled={index===0} onClick={()=>choose(index-1)}><ArrowLeft size={16}/><span>Back</span></button>
          {index<last?<button type="button" className="button" aria-label="Next step" onClick={()=>choose(index+1)}><span>Next</span><ArrowRight size={16}/></button>:
            <button type="button" className="button primary" onClick={onClose}><span>Got it</span><Check size={16}/></button>}
        </div>
      </div>
      <div className="screen-tour-preference"><GuidePreferenceSwitch/></div>
    </div>
  </ChatDialog>,document.body);
}
