'use client';

import {useId,useRef,useState,type CSSProperties,type KeyboardEvent,type PointerEvent} from 'react';
import {RotateCcw} from 'lucide-react';
import './persona-character-controls.css';

export type PersonaCharacterSettings={fidelity:number;attitude:number;energy:number};

export const defaultPersonaCharacterControls:Readonly<PersonaCharacterSettings>=Object.freeze({fidelity:65,attitude:0,energy:0});

const limit=(value:number,min:number,max:number)=>Math.min(max,Math.max(min,Math.round(value)));

export function normalizePersonaCharacterControls(value?:Partial<PersonaCharacterSettings>|null):PersonaCharacterSettings{
  const {fidelity,attitude,energy}=value??{};
  return {
    fidelity:typeof fidelity==='number'&&Number.isFinite(fidelity)?limit(fidelity,0,100):defaultPersonaCharacterControls.fidelity,
    attitude:typeof attitude==='number'&&Number.isFinite(attitude)?limit(attitude,-100,100):0,
    energy:typeof energy==='number'&&Number.isFinite(energy)?limit(energy,-100,100):0,
  };
}

const coordinate=(value:number)=>value>0?`+${value}`:String(value);
const directions={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowDown:[0,-1],ArrowUp:[0,1]} as const;
const attitudeText=(value:number)=>value<0?'Supportive and factual':value>0?'Playful roast':'Balanced';
const energyText=(value:number)=>value<0?'Understated and dry':value>0?'Hyper-dramatic':'Balanced';

export function PersonaCharacterControls({value,onChange,disabled=false,heading=true}:{
  value:PersonaCharacterSettings;onChange:(value:PersonaCharacterSettings)=>void;disabled?:boolean;heading?:boolean;
}){
  const id=useId();
  const pointPointer=useRef<number|null>(null);
  const [keyboardStatus,setKeyboardStatus]=useState('');
  const {fidelity,attitude,energy}=value;
  const atDefault=fidelity===defaultPersonaCharacterControls.fidelity&&attitude===0&&energy===0;
  const pointStyle={'--persona-point-x':`${(attitude+100)/2}%`,'--persona-point-y':`${(100-energy)/2}%`} as CSSProperties;

  function changePoint(attitude:number,energy:number,announce=false){
    const next={...value,attitude:limit(attitude,-100,100),energy:limit(energy,-100,100)};
    if(next.attitude!==value.attitude||next.energy!==value.energy)onChange(next);
    if(announce)setKeyboardStatus(`Attitude ${coordinate(next.attitude)}, energy ${coordinate(next.energy)}.`);
  }

  function readPointer(event:PointerEvent<HTMLDivElement>){
    const bounds=event.currentTarget.getBoundingClientRect();
    if(bounds.width&&bounds.height)changePoint(200*(event.clientX-bounds.left)/bounds.width-100,100-200*(event.clientY-bounds.top)/bounds.height);
  }

  function endPointer(event:PointerEvent<HTMLDivElement>){
    if(pointPointer.current===event.pointerId)pointPointer.current=null;
  }

  function handleKeys(event:KeyboardEvent<HTMLDivElement>){
    if(disabled||event.altKey||event.ctrlKey||event.metaKey)return;
    if(event.key==='Home'){
      event.preventDefault();
      changePoint(0,0,true);
      return;
    }
    const direction=directions[event.key as keyof typeof directions];
    if(!direction)return;
    event.preventDefault();
    const step=event.shiftKey?1:5;
    changePoint(attitude+step*direction[0],energy+step*direction[1],true);
  }

  return <section className="persona-character-controls" aria-labelledby={heading?`${id}-title`:undefined} aria-label={heading?undefined:'Character controls'}>
    <div className="persona-character-header" data-heading={heading}>
      {heading&&<h3 id={`${id}-title`}>Character controls</h3>}
      <button type="button" className="text-button persona-character-reset" disabled={disabled||atDefault} onClick={()=>onChange({...defaultPersonaCharacterControls})}>
        <RotateCcw size={14} aria-hidden="true"/> Reset controls
      </button>
    </div>

    <div className="persona-character-influence">
      <div className="persona-character-control-label">
        <label htmlFor={`${id}-fidelity`}>Questionnaire influence</label><span aria-hidden="true">{fidelity}%</span>
      </div>
      <p id={`${id}-fidelity-help`}>How closely replies follow the persona’s answers, examples, and catchphrases.</p>
      <input id={`${id}-fidelity`} type="range" min={0} max={100} value={fidelity} disabled={disabled}
        aria-describedby={`${id}-fidelity-help`} aria-valuetext={`${fidelity}%`}
        onChange={event=>onChange({...value,fidelity:event.currentTarget.valueAsNumber})}/>
      <div className="persona-character-range-ends" aria-hidden="true"><span>Loose</span><span>Closely follows answers</span></div>
    </div>

    <div className="persona-character-pad">
      <div className="persona-character-poles persona-character-energy-pole" aria-hidden="true">Hyper-dramatic</div>
      <div className="persona-character-area" data-disabled={disabled||undefined} style={pointStyle} role="group"
        aria-label="Personality grid" aria-describedby={`${id}-grid-help ${id}-position`} aria-disabled={disabled||undefined}
        tabIndex={disabled?-1:0} onKeyDown={handleKeys}
        onPointerDown={event=>{
          if(disabled||!event.isPrimary||event.button!==0||pointPointer.current!==null)return;
          event.currentTarget.focus({preventScroll:true});
          event.currentTarget.setPointerCapture(event.pointerId);
          pointPointer.current=event.pointerId;
          readPointer(event);
        }}
        onPointerMove={event=>{if(!disabled&&pointPointer.current===event.pointerId)readPointer(event);}}
        onPointerUp={event=>{if(!disabled&&pointPointer.current===event.pointerId)readPointer(event);endPointer(event);}}
        onPointerCancel={endPointer} onLostPointerCapture={endPointer}>
        <span className="persona-character-center" aria-hidden="true"/>
        <span className="persona-character-point" aria-hidden="true"/>
      </div>
      <div className="persona-character-poles persona-character-grid-bottom" aria-hidden="true">
        <span>Supportive &amp; factual</span><span>Understated &amp; dry</span><span>Playful roast</span>
      </div>
      <div className="persona-character-grid-detail">
        <p id={`${id}-grid-help`}>Drag the point or use arrow keys. Home returns it to the center.</p>
        <span className="persona-character-coordinates" id={`${id}-position`}>X {coordinate(attitude)} · Y {coordinate(energy)}</span>
      </div>
      <span className="persona-character-visually-hidden" role="status">{keyboardStatus}</span>
    </div>

    <div className="persona-character-axis-controls">
      <div>
        <div className="persona-character-control-label"><label htmlFor={`${id}-attitude`}>Attitude &amp; truthfulness</label><span aria-hidden="true">{coordinate(attitude)}</span></div>
        <input id={`${id}-attitude`} type="range" min={-100} max={100} value={attitude} disabled={disabled}
          aria-describedby={`${id}-attitude-help`} aria-valuetext={`${coordinate(attitude)} · ${attitudeText(attitude)}`}
          onChange={event=>onChange({...value,attitude:event.currentTarget.valueAsNumber})}/>
        <p id={`${id}-attitude-help`}>From factual encouragement to teasing and clearly fictional absurdity.</p>
      </div>
      <div>
        <div className="persona-character-control-label"><label htmlFor={`${id}-energy`}>Energy &amp; theatricality</label><span aria-hidden="true">{coordinate(energy)}</span></div>
        <input id={`${id}-energy`} type="range" min={-100} max={100} value={energy} disabled={disabled}
          aria-describedby={`${id}-energy-help`} aria-valuetext={`${coordinate(energy)} · ${energyText(energy)}`}
          onChange={event=>onChange({...value,energy:event.currentTarget.valueAsNumber})}/>
        <p id={`${id}-energy-help`}>From dry one-liners to dramatic reactions and big energy.</p>
      </div>
    </div>
  </section>;
}
