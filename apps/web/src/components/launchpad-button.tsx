'use client';

import {useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent as ReactKeyboardEvent,type PointerEvent as ReactPointerEvent,type RefObject} from 'react';
import {ArrowRight,Hand,ListPlus,LoaderCircle,MousePointer2,Pencil,Pin,Repeat2} from 'lucide-react';
import {padId,type PadButtonGesture,type PadTile} from './launchpad-types';
import {restoresOnRelease,stepLabels,tileIcon} from './launchpad-tiles';
import type {TileState} from './launchpad-tile-state';

const holdMs=550;
const doubleTapMs=300;
const dragSlop=10;
const momentaryLimitMs=30000;
const gestureText={hold:'Tap or hold',momentary:'While held',double_tap:'Double tap',prompt:'Enter poll details'} as const;
type Input={pointer:number;x:number;y:number}|{key:string};
type Press={input:Input;timer?:ReturnType<typeof setTimeout>;held?:boolean;activation?:string};
type Phase='holding'|'held'|'waiting'|null;
type Trigger=(tile:PadTile,gesture:PadButtonGesture,activation?:string)=>void;

export function LaunchpadButton({tile,nextIndex,active,edit,running,last,compact,showShortcut,shortcutEnabled,shortcutScope,live,onEdit,onTrigger}:{
  tile:PadTile;nextIndex:number;active:boolean;edit:boolean;running:boolean;last:boolean;compact:boolean;showShortcut:boolean;shortcutEnabled:boolean;
  shortcutScope?:RefObject<HTMLElement|null>;live?:TileState;onEdit:()=>void;onTrigger:Trigger;
}){
  const behavior=tile.behavior??'press';
  const respondsToHold=behavior==='hold'||behavior==='momentary';
  const usesGestures=respondsToHold||behavior==='double_tap';
  const [phase,setPhase]=useState<Phase>(null);
  const press=useRef<Press|null>(null);
  const tap=useRef<ReturnType<typeof setTimeout>|null>(null);
  const trigger=useRef(onTrigger);
  const busy=useRef(running);
  const revision=JSON.stringify([tile.steps,tile.alternate_steps,tile.toggle_options,tile.primary_option_label]);
  useLayoutEffect(()=>{trigger.current=onTrigger;busy.current=running;},[onTrigger,running]);

  function clearTap(){
    if(tap.current===null)return false;
    clearTimeout(tap.current);
    tap.current=null;
    return true;
  }

  function completeTap(){
    if(behavior!=='double_tap'){
      setPhase(null);
      trigger.current(tile,'press');
      return;
    }
    if(clearTap()){
      setPhase(null);
      trigger.current(tile,'double_tap');
      return;
    }
    setPhase('waiting');
    tap.current=setTimeout(()=>{
      tap.current=null;
      setPhase(null);
      trigger.current(tile,'press');
    },doubleTapMs);
  }

  function start(input:Input){
    if(press.current||busy.current)return;
    const current:Press={input};
    press.current=current;
    if(behavior==='momentary'){
      current.activation=padId();
      setPhase('held');
      trigger.current(tile,'press',current.activation);
      current.timer=setTimeout(()=>finish(false),momentaryLimitMs);
    }else if(behavior==='hold'){
      setPhase('holding');
      current.timer=setTimeout(()=>{
        current.held=true;
        setPhase('held');
        trigger.current(tile,'hold');
      },holdMs);
    }
  }

  function finish(completed:boolean){
    const current=press.current;
    if(!current)return;
    press.current=null;
    clearTimeout(current.timer);
    if(current.activation)trigger.current(tile,'release',current.activation);
    if(completed&&!current.held&&!current.activation)completeTap();
    else setPhase(tap.current===null?null:'waiting');
  }

  function cancel(resetVisual=true){
    clearTap();
    const current=press.current;
    press.current=null;
    clearTimeout(current?.timer);
    if(current?.activation)trigger.current(tile,'release',current.activation);
    if(resetVisual)setPhase(null);
  }

  // Cancel pending taps and release held actions if a board closes, a button changes,
  // or the whole window loses input. The server also releases on socket loss.
  useLayoutEffect(()=>{
    setPhase(null);
    if(!active||edit||!usesGestures)return;
    const blur=()=>cancel();
    const hidden=()=>{if(document.hidden)cancel();};
    window.addEventListener('blur',blur);
    document.addEventListener('visibilitychange',hidden);
    return ()=>{
      cancel(false);
      window.removeEventListener('blur',blur);
      document.removeEventListener('visibilitychange',hidden);
    };
  // Event handlers for an in-progress press keep the same tile configuration.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[active,edit,usesGestures,behavior,revision]);

  useEffect(()=>{
    const shortcut=tile.shortcut?.toLowerCase();
    if(!active||edit||!shortcut||!shortcutEnabled)return;
    function keyDown(event:KeyboardEvent){
      if(event.defaultPrevented||event.repeat||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||event.key.toLowerCase()!==shortcut)return;
      if(document.querySelector('dialog[open],[aria-modal="true"]'))return;
      const target=event.target;
      if(target instanceof Element&&target.closest('input,textarea,select,[contenteditable]'))return;
      if(shortcutScope&&target instanceof HTMLElement&&target!==document.body&&!shortcutScope.current?.contains(target))return;
      event.preventDefault();
      if(usesGestures)start({key:shortcut});
      else if(!busy.current)trigger.current(tile,'press');
    }
    function keyUp(event:KeyboardEvent){
      const input=press.current?.input;
      if(!input||!('key' in input)||input.key!==shortcut||event.key.toLowerCase()!==shortcut)return;
      event.preventDefault();
      finish(true);
    }
    window.addEventListener('keydown',keyDown);
    window.addEventListener('keyup',keyUp);
    return ()=>{
      window.removeEventListener('keydown',keyDown);
      window.removeEventListener('keyup',keyUp);
    };
  // The mutable press registers input independently of the rendered status.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[active,edit,usesGestures,behavior,revision,tile.shortcut,shortcutEnabled,shortcutScope]);

  function pointerDown(event:ReactPointerEvent<HTMLButtonElement>){
    if(!active||edit||!usesGestures||!event.isPrimary||event.button!==0||busy.current)return;
    if(press.current)return;
    event.currentTarget.setPointerCapture(event.pointerId);
    start({pointer:event.pointerId,x:event.clientX,y:event.clientY});
  }

  function pointerMove(event:ReactPointerEvent<HTMLButtonElement>){
    const input=press.current?.input;
    if(input&&'pointer' in input&&input.pointer===event.pointerId&&Math.max(Math.abs(event.clientX-input.x),Math.abs(event.clientY-input.y))>dragSlop)cancel();
  }

  function pointerFinish(event:ReactPointerEvent<HTMLButtonElement>,completed:boolean){
    const input=press.current?.input;
    if(input&&'pointer' in input&&input.pointer===event.pointerId){
      if(completed)finish(true);
      else cancel();
    }
  }

  function keyGesture(event:ReactKeyboardEvent<HTMLButtonElement>,down:boolean){
    if(!active||edit||(event.key!==' '&&event.key!=='Enter'))return;
    if(event.repeat){event.preventDefault();return;}
    if(!usesGestures)return;
    const input=press.current?.input;
    if(!down&&input&&'key' in input&&input.key===event.key){event.preventDefault();finish(true);return;}
    if(event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
    event.preventDefault();
    if(down)start({key:event.key});
  }

  const labels=behavior==='toggle'?[tile.primary_option_label??'Option 1',...(tile.toggle_options??[]).map(option=>option.label)]:[];
  const position=labels[nextIndex]===undefined?0:nextIndex;
  const next=labels[position];
  const temporary=tile.steps.some(restoresOnRelease);
  const cycle=behavior==='press'&&tile.steps.length===1&&tile.steps[0].action==='obs_larynx_cycle'?tile.steps[0]:null;
  const cycleHint=cycle&&(cycle.direction==='previous'?'Previous effect':'Next effect');
  const guidance=behavior==='prompt'?'Opens a form for the poll question and answers.':behavior==='hold'?'Tap or hold for 0.55 seconds.':behavior==='momentary'?
    `${temporary?'Applies a temporary change while held. Release restores it if no newer change took over.':'Press and release to run both actions.'} Releases automatically after 30 seconds.`:
    behavior==='double_tap'?'Tap once or twice within 0.3 seconds.':next?`Next option: ${next}${labels.length>2?`, ${position+1} of ${labels.length}`:''}.`:
    cycleHint?`${cycleHint} in the Larynx-FX cycle.`:undefined;
  const status=edit?null:phase;
  const specialLabel=behavior in gestureText?gestureText[behavior as keyof typeof gestureText]:null;
  const hint=status==='waiting'?'Tap again':status==='holding'?'Keep holding':status==='held'?(behavior==='momentary'?'Release to end':'Hold action'):specialLabel||cycleHint;
  const GestureIcon=cycle?Repeat2:behavior==='prompt'?ListPlus:behavior==='double_tap'?MousePointer2:Hand;
  const Icon=tileIcon(tile.icon);
  const description=tile.steps.length===1?stepLabels[tile.steps[0].action]:tile.steps.length+' actions';
  const liveState=!edit?live:undefined;
  const actionHint=!status&&liveState?.hint?liveState.hint:hint;
  const HintIcon=!status&&liveState?.hint&&!cycle?ArrowRight:GestureIcon;
  const accessibleDetail=[liveState?.label,liveState?.hint,liveState?.hint&&cycle?undefined:guidance,tile.sticky?'Shown on every board':undefined].filter(Boolean).join('. ');
  return <button type="button" className={'lp-tile'+(last?' lp-last':'')} disabled={!active||!!liveState?.busy||(!usesGestures&&running)}
    aria-label={tile.label} aria-busy={running||liveState?.busy||undefined} data-behavior={behavior} data-gesture={status??undefined}
    data-selected-action={liveState?.selected||undefined}
    aria-haspopup={!edit&&behavior==='prompt'?'dialog':undefined}
    aria-keyshortcuts={active&&!edit&&shortcutEnabled?tile.shortcut||undefined:undefined} title={[tile.label,accessibleDetail||(compact?description:undefined)].filter(Boolean).join(' · ')}
    aria-description={accessibleDetail||undefined}
    onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={event=>pointerFinish(event,true)}
    onPointerCancel={event=>pointerFinish(event,false)} onLostPointerCapture={event=>pointerFinish(event,false)}
    onContextMenu={event=>{if(active&&!edit&&usesGestures)event.preventDefault();}}
    onKeyDown={event=>keyGesture(event,true)} onKeyUp={event=>keyGesture(event,false)}
    onBlur={()=>{const input=press.current?.input;if(input&&'key' in input&&(input.key===' '||input.key==='Enter'))cancel();}}
    onClick={event=>{
      if(edit){onEdit();return;}
      if(!active||running||usesGestures&&event.detail>0)return;
      if(behavior==='momentary'){
        const activation=padId();
        trigger.current(tile,'press',activation);
        trigger.current(tile,'release',activation);
      }else completeTap();
    }}>
    {tile.sticky&&<span className="lp-tile-shared" aria-hidden="true" title="Shown on every board"><Pin size={13}/></span>}
    <span className="lp-tile-cap" aria-hidden="true">{running?<LoaderCircle className="lp-spin" size={26}/>:<Icon size={27}/>}
      {edit?<Pencil size={14}/>:tile.shortcut&&showShortcut?<kbd>{tile.shortcut}</kbd>:null}</span>
    <strong>{tile.label}</strong>
    {liveState&&<span className="lp-tile-live" data-tone={liveState.tone} title={liveState.label} aria-hidden="true">{liveState.label}</span>}
    {next?<span className="lp-tile-type" aria-hidden="true">
      {labels.length===2?<span className="lp-tile-next"><ArrowRight size={13}/><span>{next}</span></span>:
        <span className="lp-tile-dots">{labels.map((label,index)=><i key={index} data-next={index===position||undefined} title={label}/>)}</span>}
      </span>:actionHint?<span className="lp-tile-type lp-tile-hint" aria-hidden="true"><HintIcon size={13}/><span>{actionHint}</span></span>:
      !compact&&!liveState&&<small>{running?'Running…':description}</small>}
  </button>;
}
