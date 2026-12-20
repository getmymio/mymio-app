'use client';
import {useWorkField,readWork,writeWork} from '@/lib/studio-progress';

import {useId,useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type KeyboardEvent,type PointerEvent,type ReactNode} from 'react';
import {ArrowLeft,ArrowRight,Captions,Copy,Crosshair,Ellipsis,Film,Flag,Layers3,Maximize,Minus,Pencil,Play,Plus,Scissors,Trash2} from 'lucide-react';
import {captionInRange} from '@/lib/studio-captions';
import {cutTime,rangeProblem,videoTime,type VideoCue,type VideoCut,type VideoRange} from '@/lib/studio-video';
import {StudioEditMenu,studioMenuKeyboard,studioMenuPointer,type StudioMenuAnchor,type StudioMenuItem} from './studio-edit-menu';
import type {StudioShortcutId} from './studio-editor-shortcuts';
import './studio-edit-timeline.css';

type Props={
  recordingId:string;
  duration:number;
  cuts:VideoCut[];
  cues:VideoCue[];
  range:VideoRange;
  position:number;
  selectedCut:string|null;
  sequenceCutIndex?:number|null;
  captionsEnabled?:boolean;
  previewUnavailable?:boolean;
  actions?:ReactNode;
  locked:boolean;
  onRangeChange?:(range:VideoRange)=>void;
  onMarkIn?:(seconds:number)=>void;
  onMarkOut?:(seconds:number)=>void;
  onAddRange?:()=>void;
  onPreviewRange?:()=>void;
  onDuplicate?:(cut:VideoCut)=>void;
  onSplit?:(cut:VideoCut)=>void;
  canSplit?:(cut:VideoCut)=>boolean;
  shortcutLabel?:(id:StudioShortcutId)=>string;
  onSeek:(seconds:number,cutIndex?:number)=>void;
  onSelect:(cut:VideoCut)=>void;
  onPreview:(cut:VideoCut)=>void;
  onMove:(from:number,to:number)=>void;
  onRemove:(index:number)=>void;
  onOpenTranscript:()=>void;
  onSelectCaption?:(cueIndex:number)=>void;
};

const zoomLevels=[1,2,4,8,16];
const timeSteps=[.1,.2,.5,1,2,5,10,15,30,60,120,300,600,900,1800,3600,7200];
const limit=(value:number,end:number)=>Math.min(end,Math.max(0,value));
const percent=(value:number,total:number)=>`${limit(value,total)/total*100}%`;
const MIN_RANGE_MS=100;
type RangePart='start'|'end'|'move';
type RangeGesture={pointerId:number;part:RangePart|'draw';anchor:number;x:number;initial:VideoRange};
type MenuTarget=
  | {anchor:StudioMenuAnchor;kind:'cut';key:string}
  | {anchor:StudioMenuAnchor;kind:'source';time:number}
  | {anchor:StudioMenuAnchor;kind:'caption';index:number;time:number};
type RulerMenu=(anchor:StudioMenuAnchor,time:number)=>void;

function moveRange(range:VideoRange,part:RangePart,delta:number,duration:number){
  if(part==='start')return {start:limit(range.start+delta,range.end-MIN_RANGE_MS),end:range.end};
  if(part==='end')return {start:range.start,end:Math.max(range.start+MIN_RANGE_MS,limit(range.end+delta,duration))};
  const span=range.end-range.start;
  const start=limit(range.start+delta,duration-span);
  return {start,end:start+span};
}

function drawRange(anchor:number,point:number,duration:number):VideoRange|null{
  if(point===anchor)return null;
  const start=Math.min(point,anchor),end=Math.max(point,anchor);
  if(end-start>=MIN_RANGE_MS)return {start,end};
  if(point>anchor){
    const first=Math.min(start,duration-MIN_RANGE_MS);
    return {start:first,end:first+MIN_RANGE_MS};
  }
  const last=Math.max(end,MIN_RANGE_MS);
  return {start:last-MIN_RANGE_MS,end:last};
}

function pointerTime(bounds:DOMRectReadOnly,x:number,duration:number){
  return bounds.width?limit((x-bounds.left)/bounds.width*duration,duration):0;
}

function makeTicks(duration:number,zoom:number){
  const step=timeSteps.find(seconds=>seconds>=duration/(6*zoom))??timeSteps[timeSteps.length-1];
  const ticks=[0];
  for(let time=step;time<duration-step*.55;time+=step)ticks.push(Math.round(time*1000)/1000);
  return [...ticks,duration];
}

function Ruler({label,duration,position,zoom,onSeek,onOpenMenu,children}:{
  label:string;duration:number;position:number|null;zoom:number;onSeek:(seconds:number)=>void;onOpenMenu?:RulerMenu;children?:ReactNode;
}){
  const ticks=useMemo(()=>duration>0?makeTicks(duration,zoom):[],[duration,zoom]);
  const value=limit(position??0,duration);
  function seekPointer(event:PointerEvent<HTMLDivElement>){
    onSeek(Math.round(pointerTime(event.currentTarget.getBoundingClientRect(),event.clientX,duration)*1000)/1000);
  }
  function seekKey(event:KeyboardEvent<HTMLDivElement>){
    if(onOpenMenu){
      const anchor=studioMenuKeyboard(event);
      if(anchor){onOpenMenu(anchor,value);return;}
    }
    const step=event.altKey ? .1 : event.shiftKey ? 5 : 1;
    const positions:Record<string,number>={ArrowLeft:value-step,ArrowDown:value-step,ArrowRight:value+step,ArrowUp:value+step,Home:0,End:duration};
    const next=positions[event.key];
    if(next===undefined)return;
    event.preventDefault();event.stopPropagation();
    onSeek(limit(next,duration));
  }
  if(!duration)return <div className="sve-timeline-ruler"/>;
  return <div className="sve-timeline-ruler" role="slider" aria-label={label} aria-valuemin={0} aria-valuemax={duration}
    aria-valuenow={value} aria-valuetext={`${videoTime(value,true)} of ${videoTime(duration,true)}`} tabIndex={0}
    aria-haspopup={onOpenMenu?'menu':undefined} aria-keyshortcuts={onOpenMenu?'Shift+F10':undefined}
    onContextMenu={onOpenMenu?event=>{
      const anchor=studioMenuPointer(event);
      onOpenMenu(anchor,anchor.point?pointerTime(event.currentTarget.getBoundingClientRect(),anchor.point.x,duration):value);
    }:undefined}
    onPointerDown={event=>{
      if(event.button!==0)return;
      event.currentTarget.setPointerCapture(event.pointerId);
      seekPointer(event);
    }}
    onPointerMove={event=>{if(event.currentTarget.hasPointerCapture(event.pointerId))seekPointer(event);}}
    onKeyDown={seekKey}>
    {ticks.map((time,index)=><span key={time} className="sve-timeline-tick" data-edge={index===0?'start':index===ticks.length-1?'end':undefined} aria-hidden="true" style={{left:percent(time,duration)}}>{videoTime(time,true)}</span>)}
    {children}
    {position!==null&&<span className="sve-timeline-playhead" aria-hidden="true" style={{left:percent(position,duration)}}/>}
  </div>;
}

function SourceRuler({duration,cuts,range,position,zoom,locked,onRangeChange,onSeek,onOpenMenu}:{
  duration:number;cuts:VideoCut[];range:VideoRange;position:number;zoom:number;locked:boolean;
  onRangeChange?:(range:VideoRange)=>void;onSeek:(time:number)=>void;onOpenMenu:RulerMenu;
}){
  const scale=useRef<HTMLDivElement>(null);
  const gesture=useRef<RangeGesture|null>(null);
  const [draft,setDraft]=useState<VideoRange|null>(null);
  const [activePart,setActivePart]=useState<RangeGesture['part']|null>(null);
  const maximum=Math.floor(duration*1000+1e-7);
  const canEdit=!locked&&!!onRangeChange&&maximum>=MIN_RANGE_MS;
  const valid=!rangeProblem(range,duration);
  const marked=draft??(valid?range:null);
  const end=valid?limit(Math.round(range.end*1000),maximum):maximum;
  const initial={start:valid?limit(Math.round(range.start*1000),Math.max(0,end-MIN_RANGE_MS)):0,end};
  const toSeconds=(value:VideoRange)=>({start:value.start/1000,end:value.end/1000});

  function start(event:PointerEvent<HTMLElement>,part:RangeGesture['part']){
    if(!canEdit||event.button!==0||gesture.current||!scale.current)return;
    event.preventDefault();event.stopPropagation();
    const target=part==='draw'?scale.current.querySelector<HTMLElement>('.sve-timeline-ruler'):event.currentTarget;
    target?.focus({preventScroll:true});
    const anchor=Math.round(pointerTime(scale.current.getBoundingClientRect(),event.clientX,maximum));
    gesture.current={pointerId:event.pointerId,part,anchor,x:event.clientX,initial};
    setActivePart(part);
    scale.current.setPointerCapture(event.pointerId);
  }

  function clear(){
    gesture.current=null;setDraft(null);setActivePart(null);
  }

  function move(event:PointerEvent<HTMLDivElement>,commit=false){
    const current=gesture.current;
    if(!current||current.pointerId!==event.pointerId)return;
    const point=Math.round(pointerTime(event.currentTarget.getBoundingClientRect(),event.clientX,maximum));
    if(Math.abs(event.clientX-current.x)<3){
      if(commit){
        clear();
        if(current.part==='move')onSeek(point/1000);
      }else setDraft(null);
      return;
    }
    const result=current.part==='draw'?drawRange(current.anchor,point,maximum):moveRange(current.initial,current.part,point-current.anchor,maximum);
    if(commit){
      clear();
      if(canEdit&&result)onRangeChange?.(toSeconds(result));
    }else setDraft(result&&toSeconds(result));
  }

  function adjust(event:KeyboardEvent<HTMLElement>,part:RangePart){
    if(!canEdit)return;
    const step=event.altKey?10:event.shiftKey?1000:100;
    const offsets:Record<string,number>={ArrowLeft:-step,ArrowDown:-step,ArrowRight:step,ArrowUp:step,Home:-maximum,End:maximum};
    const delta=offsets[event.key];
    if(delta===undefined)return;
    event.preventDefault();event.stopPropagation();
    onRangeChange?.(toSeconds(moveRange(initial,part,delta,maximum)));
  }

  const style=marked?{'--sve-mark-start':percent(marked.start,duration),'--sve-mark-end':percent(marked.end,duration)} as CSSProperties:undefined;
  return <div className="sve-timeline-source-scale" ref={scale} style={style} data-range-drag={activePart??undefined}
    onPointerDownCapture={event=>{
      if(event.shiftKey&&event.target instanceof Element&&event.target.closest('.sve-timeline-ruler'))start(event,'draw');
    }} onPointerMove={event=>move(event)} onPointerUp={event=>move(event,true)}
    onPointerCancel={event=>{if(gesture.current?.pointerId===event.pointerId)clear();}}
    onLostPointerCapture={event=>{if(gesture.current?.pointerId===event.pointerId)clear();}}
    onKeyDownCapture={event=>{
      if(event.key!=='Escape'||!gesture.current)return;
      const {pointerId}=gesture.current;
      event.preventDefault();event.stopPropagation();clear();
      if(scale.current?.hasPointerCapture(pointerId))scale.current.releasePointerCapture(pointerId);
    }}>
    <Ruler label="Source playhead" duration={duration} position={position} zoom={zoom} onSeek={onSeek} onOpenMenu={onOpenMenu}>
      <div className="sve-timeline-source-lane" aria-hidden="true">
        {cuts.map(cut=><span key={cut.key} className="sve-timeline-kept-range" style={{left:percent(cut.start,duration),width:percent(cutTime(cut),duration)}}/>)}
        {marked&&<span className="sve-timeline-marked-range"/>}
      </div>
    </Ruler>
    {canEdit&&marked&&valid&&<div className="sve-timeline-range-controls" aria-label="Marked source range">
      {(['move','start','end'] as const).map(part=>{
        const value=part==='end'?marked.end:marked.start;
        const lower=part==='end'?marked.start+.1:0;
        const upper=part==='move'?duration-cutTime(marked):part==='start'?marked.end-.1:duration;
        const label=part==='move'?'Move marked range':part==='start'?'Range in point':'Range out point';
        return <div key={part} className="sve-timeline-range-control" data-range-part={part} role="slider" tabIndex={0}
          aria-label={label} aria-valuemin={lower} aria-valuemax={upper} aria-valuenow={value}
          aria-valuetext={part==='move'?`${videoTime(marked.start,true)} to ${videoTime(marked.end,true)}`:videoTime(value,true)}
          aria-haspopup="menu" aria-keyshortcuts="Shift+F10" title={label}
          onContextMenu={event=>{
            const anchor=studioMenuPointer(event);
            onOpenMenu(anchor,part==='move'&&scale.current&&anchor.point?pointerTime(scale.current.getBoundingClientRect(),anchor.point.x,duration):value);
          }} onPointerDown={event=>start(event,part)} onKeyDown={event=>{
            const anchor=studioMenuKeyboard(event);
            if(anchor)onOpenMenu(anchor,value);else adjust(event,part);
          }}>
          <span aria-hidden="true" className="sve-timeline-range-grip"/>
          {part!=='move'&&<span className="sve-timeline-range-time" aria-hidden="true">{videoTime(value,true)}</span>}
        </div>;
      })}
    </div>}
  </div>;
}

export function StudioEditTimeline({recordingId,duration,cuts,cues,range,position,selectedCut,sequenceCutIndex,captionsEnabled=true,previewUnavailable=false,actions,locked,onRangeChange,onMarkIn,onMarkOut,onAddRange,onPreviewRange,onDuplicate,onSplit,canSplit,shortcutLabel,onSeek,onSelect,onPreview,onMove,onRemove,onOpenTranscript,onSelectCaption}:Props){
  const heading=useId(),menuId=useId();
  const scroll=useRef<HTMLDivElement>(null);
  const actionButton=useRef<HTMLButtonElement>(null);
  const zoomAnchor=useRef<number|null>(null);
  const [lastSeekCut,setLastSeekCut]=useState<string|null>(null);
  const [level,setLevel]=useWorkField(recordingId+':zoom',0,n=>Number.isInteger(n)&&n>=0&&n<zoomLevels.length),[menu,setMenu]=useState<MenuTarget|null>(null);
  const [drag,setDrag]=useState<{key:string;target:string|null}|null>(null);
  useLayoutEffect(()=>{
    const viewport=scroll.current;
    if(!viewport)return;
    const key=recordingId+':scroll';
    viewport.scrollLeft=readWork(key,0);
    let last=viewport.scrollLeft;
    const update=()=>{last=viewport.scrollLeft};
    const flush=()=>writeWork(key,last);
    viewport.addEventListener('scroll',update);window.addEventListener('pagehide',flush);
    return()=>{viewport.removeEventListener('scroll',update);window.removeEventListener('pagehide',flush);flush()};
  },[recordingId]);
  const zoom=zoomLevels[level];
  const spans=useMemo(()=>{
    let offset=0;
    return cuts.map(cut=>{
      const start=offset;
      offset+=cutTime(cut);
      return {cut,start,end:offset};
    });
  },[cuts]);
  const length=spans.at(-1)?.end??0;
  const captions=useMemo(()=>spans.flatMap(span=>cues.flatMap((cue,cueIndex)=>{
    const excerpt=captionInRange(cue,span.cut);
    if(!excerpt?.text.trim())return [];
    return [{...excerpt,cueIndex,key:`${span.cut.key}-${cueIndex}`,start:span.start+excerpt.start-span.cut.start,end:span.start+excerpt.end-span.cut.start}];
  })),[spans,cues]);

  const currentTime=Number.isFinite(position)?limit(position,duration):0;
  const contains=(span:typeof spans[number])=>span.cut.start-.001<=currentTime&&currentTime<=span.cut.end+.001;
  const duringSequence=sequenceCutIndex!=null?spans[sequenceCutIndex]:undefined;
  const matching=duringSequence&&contains(duringSequence)?duringSequence:
    spans.find(span=>span.cut.key===lastSeekCut&&contains(span))??
    spans.find(span=>span.cut.key===selectedCut&&contains(span))??spans.find(contains);
  const editTime=matching?matching.start+limit(currentTime-matching.cut.start,cutTime(matching.cut)):null;

  function seekEdit(time:number){
    const containing=spans.findIndex(span=>time<span.end);
    const index=containing===-1?spans.length-1:containing;
    const span=spans[index];
    if(!span)return;
    setLastSeekCut(span.cut.key);
    onSeek(span.cut.start+limit(time-span.start,cutTime(span.cut)),index);
  }
  function seekSource(time:number){
    setLastSeekCut(null);
    onSeek(time);
  }
  function changeZoom(next:number){
    if(level===next)return;
    const viewport=scroll.current;
    const lane=viewport?.querySelector('.sve-timeline-ruler');
    if(viewport&&lane){
      const view=viewport.getBoundingClientRect();
      const rail=lane.getBoundingClientRect();
      const label=viewport.querySelector('.sve-timeline-label')?.getBoundingClientRect().width??0;
      const center=view.left+(view.width+label)/2;
      const playhead=rail.left+currentTime/duration*rail.width;
      zoomAnchor.current=limit((playhead>=view.left+label&&playhead<=view.right?currentTime/duration:(center-rail.left)/rail.width),1);
    }
    setLevel(next);
  }
  useLayoutEffect(()=>{
    const viewport=scroll.current,anchor=zoomAnchor.current;
    const lane=viewport?.querySelector('.sve-timeline-ruler');
    if(viewport&&lane&&anchor!==null){
      const bounds=viewport.getBoundingClientRect();
      const label=viewport.querySelector('.sve-timeline-label')?.getBoundingClientRect().width??0;
      viewport.scrollLeft+=lane.getBoundingClientRect().left+lane.getBoundingClientRect().width*anchor-bounds.left-(bounds.width+label)/2;
      zoomAnchor.current=null;
    }
  },[level]);

  const menuIndex=menu?.kind==='cut'?cuts.findIndex(cut=>cut.key===menu.key):-1;
  const menuCut=cuts[menuIndex];
  const selected=cuts.find(cut=>cut.key===selectedCut);
  const menuItems:StudioMenuItem[]=[];
  let menuLabel='Source timeline actions';
  if(menuCut){
    menuLabel=`Actions for ${menuCut.title}`;
    menuItems.push({label:'Trim cut',icon:Pencil,disabled:locked,onSelect:()=>onSelect(menuCut)},
      {label:'Preview cut',icon:Play,disabled:previewUnavailable,onSelect:()=>onPreview(menuCut)});
    if(onSplit)menuItems.push({label:'Split at playhead',icon:Scissors,shortcut:shortcutLabel?.('split'),
      disabled:locked||canSplit?.(menuCut)===false,onSelect:()=>onSplit(menuCut)});
    if(onDuplicate)menuItems.push({label:'Duplicate cut',icon:Copy,shortcut:shortcutLabel?.('duplicate'),disabled:locked||cuts.length>=32,onSelect:()=>onDuplicate(menuCut)});
    menuItems.push({label:'Move earlier',icon:ArrowLeft,shortcut:'Shift+←',separatorBefore:true,disabled:locked||menuIndex===0,onSelect:()=>onMove(menuIndex,menuIndex-1)},
      {label:'Move later',icon:ArrowRight,shortcut:'Shift+→',disabled:locked||menuIndex===cuts.length-1,onSelect:()=>onMove(menuIndex,menuIndex+1)},
      {label:'Remove cut',icon:Trash2,shortcut:shortcutLabel?.('remove'),separatorBefore:true,danger:true,disabled:locked,restoreFocus:false,onSelect:()=>{
        const next=cuts[menuIndex+1]??cuts[menuIndex-1];
        onRemove(menuIndex);
        requestAnimationFrame(()=>{
          const clip=next&&Array.from(scroll.current?.querySelectorAll<HTMLElement>('[data-studio-cut-key]')??[]).find(node=>node.dataset.studioCutKey===next.key);
          (clip??scroll.current?.querySelector<HTMLElement>('.sve-timeline-source .sve-timeline-ruler'))?.focus({preventScroll:true});
        });
      }});
  }else if(menu?.kind==='source'){
    const time=Math.floor(menu.time*1000)/1000;
    const end=Math.floor(duration*1000)/1000;
    const size=Math.min(end,10);
    const start=limit(time-size/2,end-size);
    const invalid=!!rangeProblem(range,duration);
    menuItems.push({label:'Move playhead here',icon:Crosshair,onSelect:()=>seekSource(time)});
    if(onMarkIn)menuItems.push({label:'Set in point here',icon:Flag,shortcut:shortcutLabel?.('markIn'),disabled:locked,onSelect:()=>onMarkIn(time)});
    if(onMarkOut)menuItems.push({label:'Set out point here',icon:Flag,shortcut:shortcutLabel?.('markOut'),disabled:locked,onSelect:()=>onMarkOut(time)});
    if(onRangeChange)menuItems.push({label:'Mark a range around here',icon:Scissors,disabled:locked||size<.1,onSelect:()=>onRangeChange({start,end:start+size})});
    if(onPreviewRange)menuItems.push({label:'Preview marked range',icon:Play,separatorBefore:true,disabled:invalid||previewUnavailable,onSelect:onPreviewRange});
    if(onAddRange)menuItems.push({label:'Add marked range to edit',icon:Plus,shortcut:shortcutLabel?.('add'),disabled:locked||invalid,onSelect:onAddRange});
  }else if(menu?.kind==='caption'){
    menuLabel='Caption actions';
    menuItems.push({label:'Go to caption',icon:Crosshair,onSelect:()=>seekEdit(menu.time)},
      {label:'Review transcript line',icon:Pencil,restoreFocus:false,onSelect:()=>{
        seekEdit(menu.time);
        if(onSelectCaption)onSelectCaption(menu.index);else onOpenTranscript();
      }});
  }

  function cutKeys(event:KeyboardEvent<HTMLButtonElement>,index:number){
    const anchor=studioMenuKeyboard(event);
    if(anchor){
      setMenu({kind:'cut',key:cuts[index].key,anchor});
    }else if(!locked&&event.shiftKey&&['ArrowLeft','ArrowRight'].includes(event.key)){
      event.preventDefault();event.stopPropagation();
      const target=index+(event.key==='ArrowLeft'?-1:1);
      if(target>=0&&target<cuts.length)onMove(index,target);
    }
  }

  return <section className="sve-edit-timeline" aria-labelledby={heading}>
    <header className="sve-timeline-toolbar">
      <h3 id={heading}><Layers3 size={17}/>Edit timeline</h3>
      <span className="sve-timeline-summary">{cuts.length?`${cuts.length} ${cuts.length===1?'cut':'cuts'} · ${videoTime(length,true)}`:'No cuts yet'}</span>
      {actions&&<div className="sve-timeline-actions" role="group" aria-label="Edit actions">{actions}</div>}
      <div className="sve-timeline-zoom" role="group" aria-label="Timeline zoom">
        <button type="button" aria-label="Zoom timeline out" title="Zoom out" disabled={level===0} onClick={()=>changeZoom(level-1)}><Minus size={15}/></button>
        <span aria-live="polite">{zoom}×</span>
        <button type="button" aria-label="Zoom timeline in" title="Zoom in" disabled={level===zoomLevels.length-1} onClick={()=>changeZoom(level+1)}><Plus size={15}/></button>
        <button type="button" aria-label="Fit timeline" title="Fit timeline" disabled={level===0} onClick={()=>changeZoom(0)}><Maximize size={14}/></button>
        <button ref={actionButton} type="button" aria-label={selected?'Cut actions':'Timeline actions'} title={selected?'More actions for the selected cut':'More timeline actions'}
          aria-haspopup="menu" aria-expanded={Boolean(menu&&menu.anchor.trigger===actionButton.current)} onClick={event=>{
            if(menu?.anchor.trigger===event.currentTarget){setMenu(null);return;}
            const anchor={trigger:event.currentTarget,toggleTrigger:true};
            setMenu(selected?{kind:'cut',key:selected.key,anchor}:{kind:'source',time:currentTime,anchor});
          }}><Ellipsis size={16}/></button>
      </div>
    </header>
    <div className="sve-timeline-scroll" ref={scroll}>
      <div className="sve-timeline-scale" style={{width:`${100*zoom}%`}}>
        <div className="sve-timeline-row sve-timeline-source">
          <span className="sve-timeline-label">Source<small>{videoTime(duration,true)}</small></span>
          <SourceRuler duration={duration} cuts={cuts} range={range} position={currentTime} zoom={zoom} locked={locked} onRangeChange={onRangeChange} onSeek={seekSource}
            onOpenMenu={(anchor,time)=>setMenu({kind:'source',anchor,time})}/>
        </div>
        <div className="sve-timeline-row sve-timeline-edit-ruler">
          <span className="sve-timeline-label">Edit time<small>{videoTime(length,true)}</small></span>
          <Ruler label="Edit playhead" duration={length} position={editTime} zoom={zoom} onSeek={seekEdit}/>
        </div>
        <div className="sve-timeline-row">
          <span className="sve-timeline-label"><Film size={14}/>Video</span>
          <div className="sve-timeline-track">
            {spans.map(({cut,start,end},index)=><button type="button" key={cut.key} className="sve-timeline-clip"
              aria-label={`Select cut ${index+1} · ${cut.title}`} aria-pressed={selectedCut===cut.key}
              data-studio-cut-key={cut.key} aria-haspopup="menu" aria-controls={menu?.kind==='cut'&&menu.key===cut.key?menuId:undefined} aria-keyshortcuts={locked?'Shift+F10':'Shift+F10 Shift+ArrowLeft Shift+ArrowRight'}
              title={`${cut.title} · ${videoTime(cut.start,true)}–${videoTime(cut.end,true)} in source`}
              style={{left:percent(start,length),width:percent(end-start,length)}}
              data-drop={drag?.target===cut.key||undefined} draggable={!locked&&cuts.length>1}
              onClick={()=>{
                setLastSeekCut(cut.key);
                if(locked)onSeek(cut.start,index);else onSelect(cut);
              }} onDoubleClick={()=>onPreview(cut)} onKeyDown={event=>cutKeys(event,index)}
              onContextMenu={event=>setMenu({kind:'cut',key:cut.key,anchor:studioMenuPointer(event)})}
              onDragStart={event=>{event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',cut.key);setDrag({key:cut.key,target:null});}}
              onDragOver={event=>{
                if(!drag||locked||drag.key===cut.key)return;
                event.preventDefault();event.dataTransfer.dropEffect='move';
                if(drag.target!==cut.key)setDrag({...drag,target:cut.key});
              }}
              onDrop={event=>{
                if(!drag||locked)return;
                event.preventDefault();
                const from=cuts.findIndex(item=>item.key===drag.key);
                setDrag(null);
                if(from!==-1&&from!==index)onMove(from,index);
              }} onDragEnd={()=>setDrag(null)}><span>{cut.title}</span><small>{videoTime(end-start,true)}</small></button>)}
            {!spans.length&&<span className="sve-timeline-track-hint">Mark a source range and choose Add to edit.</span>}
            {editTime!==null&&<span className="sve-timeline-playhead" aria-hidden="true" style={{left:percent(editTime,length)}}/>}
          </div>
        </div>
        <div className="sve-timeline-row">
          <span className="sve-timeline-label"><Captions size={14}/>Captions</span>
          <div className="sve-timeline-track" data-captions-disabled={!captionsEnabled||undefined}>
            {captions.map(cue=><button type="button" className="sve-timeline-caption" key={cue.key}
              aria-label={`Review caption at ${videoTime(cue.start,true)} · ${cue.text}`} title={cue.text} aria-haspopup="menu" aria-keyshortcuts="Shift+F10"
              style={{left:percent(cue.start,length),width:percent(cutTime(cue),length)}}
              onKeyDown={event=>{
                const anchor=studioMenuKeyboard(event);
                if(anchor)setMenu({kind:'caption',index:cue.cueIndex,time:cue.start,anchor});
              }} onContextMenu={event=>setMenu({kind:'caption',index:cue.cueIndex,time:cue.start,anchor:studioMenuPointer(event)})}
              onClick={()=>{seekEdit(cue.start);if(onSelectCaption)onSelectCaption(cue.cueIndex);else onOpenTranscript();}}>{cue.text}</button>)}
            {!captions.length&&<button type="button" className="sve-timeline-caption-link" onClick={onOpenTranscript}>{cues.length?'Review source transcript':'Open transcript tools'}</button>}
            {editTime!==null&&<span className="sve-timeline-playhead" aria-hidden="true" style={{left:percent(editTime,length)}}/>}
          </div>
        </div>
      </div>
    </div>
    <p className="sve-timeline-help">
      {captions.length>0&&!captionsEnabled?'Captions are kept for review and excluded from export. ':''}
      {locked?'Scrub the source or preview a cut while editing is unavailable.':
        <>Drag the source handles or <kbd>Shift</kbd>-drag to mark a new range. Right-click the timeline for more actions.</>}
    </p>
    {menu&&menuItems.length>0&&<StudioEditMenu id={menuId} label={menuLabel} anchor={menu.anchor} items={menuItems} onDismiss={()=>setMenu(null)}/>}
  </section>;
}
