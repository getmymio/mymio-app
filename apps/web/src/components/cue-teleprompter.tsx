'use client';

import {useEffect, useRef, useState, type MouseEvent} from 'react';
import {ArrowLeft, ArrowRight, BookOpenText, Mic, MicOff, Pause, Play, RotateCcw} from 'lucide-react';
import type {Cue, RunAction} from './cue-cards-model';
import {armVoiceCommand,disarmVoiceCommand,useStudioVoiceCommand} from '@/lib/studio-voice-command';
import {streamControlApi} from '@/lib/stream-control-api';
import {episodeProducerPath} from './episode-producer';

const speeds=[{label:'Slow',pixels:20},{label:'Steady',pixels:34},{label:'Fast',pixels:54},{label:'Very fast',pixels:78}];

export function TeleprompterLink(){
  function open(event:MouseEvent<HTMLAnchorElement>){
    if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
    const windowRef=window.open(event.currentTarget.href,'mymio-teleprompter','popup,width=680,height=660');
    if(windowRef){event.preventDefault();windowRef.focus();}
  }
  return <a href="?view=teleprompter" target="mymio-teleprompter" className="button" onClick={open}><BookOpenText size={16} aria-hidden="true"/> Open teleprompter</a>;
}

export function CueTeleprompter({cue,planId,slot,total,offline,busy,onRun}:{cue:Cue|undefined;planId?:string;slot:number;total:number;offline:boolean;busy:boolean;onRun:(action:RunAction)=>Promise<void>}){
  const [speed,setSpeed]=useState(1);
  const [font,setFont]=useState(38);
  const voice=useStudioVoiceCommand();
  const followingVoice=voice.mode==='prompter'&&voice.stage!=='off';
  useEffect(()=>{
    if(!cue&&followingVoice)disarmVoiceCommand();
  },[cue,followingVoice]);
  return <div className="cue-prompt" aria-label="Private teleprompter">
    <header className="cue-prompt-head"><div><small>Private teleprompter</small><h1>{cue?.title??'Waiting for a show'}</h1>{cue&&<span>Segment {slot+1} of {total}</span>}</div><a className="text-button" href="?" target="_blank" rel="noopener">Cue Cards</a></header>
    {offline&&<p role="status" className="cue-error">Connection lost. The last script stays here while Mymio reconnects.</p>}
    {cue?<PromptReader key={cue.id} cue={cue.id} planId={planId} offline={offline} text={cue.script?.trim()||cue.notes.trim()} speed={speed} font={font} onSpeed={setSpeed} onFont={setFont}/>:<p className="cue-prompt-empty">Start a show in Cue Cards. This window follows the active cue.</p>}
    {cue&&<nav className="cue-prompt-navigation" aria-label="Change segment">
      <button type="button" className="button small" disabled={offline||busy||slot===0} onClick={()=>void onRun('previous')}><ArrowLeft size={17} aria-hidden="true"/> Previous cue</button>
      <button type="button" className="button primary small" disabled={offline||busy||slot>=total-1} onClick={()=>void onRun('next')}>Next cue <ArrowRight size={17} aria-hidden="true"/></button>
    </nav>}
  </div>;
}

function PromptReader({text,cue,planId,offline,speed,font,onSpeed,onFont}:{text:string;cue?:string;planId?:string;offline:boolean;speed:number;font:number;onSpeed:(value:number)=>void;onFont:(value:number)=>void}){
  const [playing,setPlaying]=useState(false);
  const voice=useStudioVoiceCommand();
  const [focus,setFocus]=useState<number|null>(null);
  const [followError,setFollowError]=useState('');
  const reader=useRef<HTMLDivElement>(null);
  const follow=voice.mode==='prompter'&&voice.stage!=='off';
  const followPath=planId?`${episodeProducerPath}/plan/${encodeURIComponent(planId)}/follow`:undefined;
  const lines=text.split(/\r?\n/).flatMap(line=>{
    const words=line.trim().split(/\s+/).filter(Boolean), parts=[];
    for(let i=0;i<words.length;i+=18)parts.push(words.slice(i,i+18).join(' '));
    return parts;
  });
  function reset(){
    setPlaying(false);setFocus(null);
    if(reader.current)reader.current.scrollTop=0;
    if(follow&&followPath&&cue)void streamControlApi(followPath,{method:'PUT',headers:{'X-Mymio-Production-Tools':'1'},body:JSON.stringify({cue,index:0})})
      .catch(error=>setFollowError(error instanceof Error?error.message:'Could not move to the top of the script.'));
  }
  useEffect(()=>{
    if(!follow||!followPath||!cue||offline)return;
    const controller=new AbortController();
    let pending=false;
    const check=()=>{
      if(pending||document.hidden)return;
      pending=true;
      void streamControlApi<{cue:string|null;line:number}>(followPath,{signal:controller.signal}).then(result=>{
        if(result.cue===cue&&!controller.signal.aborted)setFocus(result.line);
      }).catch(error=>{if(!controller.signal.aborted)setFollowError(error instanceof Error?error.message:'Could not read voice progress.');})
        .finally(()=>{pending=false;});
    };
    check();const clock=setInterval(check,650);
    return()=>{controller.abort();clearInterval(clock);};
  },[follow,followPath,cue,offline]);
  useEffect(()=>{
    if(!follow||focus===null)return;
    const current=reader.current?.querySelector(`[data-prompt-line="${focus}"]`);
    if(current instanceof HTMLElement&&reader.current)reader.current.scrollTop=current.offsetTop-reader.current.offsetTop-24;
  },[focus,follow]);
  useEffect(()=>{
    const element=reader.current;
    if(!playing||!element||follow)return;
    let frame=0;
    let last=0;
    let position=element.scrollTop;
    function tick(now:number){
      if(!element)return;
      if(last)position+=Math.min(50,now-last)*speeds[speed].pixels/1000;
      last=now;
      element.scrollTop=position;
      if(position<element.scrollHeight-element.clientHeight){frame=requestAnimationFrame(tick);}
      else setPlaying(false);
    }
    frame=requestAnimationFrame(tick);
    return ()=>cancelAnimationFrame(frame);
  },[playing,speed,follow]);

  return <>
    <div className="cue-prompt-controls">
      <button type="button" className="button" disabled={!text||follow} onClick={()=>setPlaying(previous=>!previous)}>{playing?<Pause size={17}/>:<Play size={17}/>} {playing?'Pause':'Scroll'}</button>
      <button type="button" className="button" disabled={!text||!followPath||offline||voice.stage!=='off'&&!follow} onClick={()=>{
        setPlaying(false);setFollowError('');
        if(follow)disarmVoiceCommand();else void armVoiceCommand('','prompter');
      }}>{follow?<MicOff size={16}/>:<Mic size={16}/>} {follow?'Stop following voice':'Follow my voice'}</button>
      <button type="button" className="button small" disabled={!text} onClick={reset}><RotateCcw size={16} aria-hidden="true"/> Top</button>
      <label>Speed<select value={speed} onChange={event=>onSpeed(Number(event.currentTarget.value))}>{speeds.map((option,index)=><option value={index} key={option.label}>{option.label}</option>)}</select></label>
      <label>Text size<select value={font} onChange={event=>onFont(Number(event.currentTarget.value))}>{[28,38,50,64].map(value=><option value={value} key={value}>{value}</option>)}</select></label>
    </div>
    {(followError||voice.mode==='prompter'&&voice.problem)&&<p role="alert" className="cue-error">{followError||voice.problem}</p>}
    {follow&&<p role="status" className="cue-field-note">{voice.stage==='listening'?'Following the private script. The reader holds its place during pauses or off-script speech.':voice.message}</p>}
    <div className="cue-prompt-reader" ref={reader} tabIndex={0} aria-label="Current script" role="region"
      onPointerDown={()=>setPlaying(false)} onWheel={()=>setPlaying(false)} onKeyDown={event=>{
        if(event.key===' '&&text){event.preventDefault();setPlaying(previous=>!previous);}
        else if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(event.key))setPlaying(false);
      }}>
      {text?follow?lines.map((line,index)=><p key={index} data-prompt-line={index} aria-current={focus===index?true:undefined}
        style={{fontSize:font, opacity:focus===index?1:.6}}>{line}</p>):<p style={{fontSize:font}}>{text}</p>:
        <p className="cue-prompt-empty">This segment has no script or talking points. Add them in the show plan before going live.</p>}
    </div>
  </>;
}
