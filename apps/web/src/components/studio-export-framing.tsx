'use client';

import {useId,type CSSProperties,type ReactNode} from 'react';
import type {CropFocus,VideoFormat,VideoFraming} from '@/lib/studio-video';
import './studio-export-framing.css';

const formats = [
  {value:'source',label:'Original frame',ratio:0},
  {value:'landscape',label:'Landscape',ratio:16/9,detail:'16:9'},
  {value:'vertical',label:'Vertical Short',ratio:9/16,detail:'9:16'},
  {value:'square',label:'Square',ratio:1,detail:'1:1'},
  {value:'channel_pair',label:'Landscape and vertical',ratio:16/9,detail:'2 MP4s'},
] as const;

const anchorLabels:Record<CropFocus,string>={left:'Left side',center:'Center',right:'Right side',top:'Top',bottom:'Bottom'};

export function targetRatio(format:VideoFormat,sourceRatio:number){
  if(format==='source')return sourceRatio;
  if(format==='landscape')return 16/9;
  return format==='square'?1:9/16;
}

export function cropAnchors(format:VideoFormat,sourceRatio:number):CropFocus[]{
  const target=targetRatio(format,sourceRatio);
  if(Math.abs(target-sourceRatio)<=.001)return ['center'];
  return sourceRatio>target?['left','center','right']:['top','center','bottom'];
}

function Choice({name,checked,onChange,label,children}:{name:string;checked:boolean;onChange:()=>void;label:string;children?:ReactNode}){
  return <label className="sve-frame-choice">
    <input type="radio" name={name} checked={checked} onChange={onChange} aria-label={label}/>
    <span className="sve-frame-choice-face">{children}<span>{label}</span></span>
  </label>;
}

function Picture({ratio,pair=false}:{ratio:number;pair?:boolean}){
  const height=Math.round(18/Math.max(1,ratio));
  return <span className="sve-frame-picture" aria-hidden="true" style={{'--frame-height':`${height}px`,'--frame-width':`${Math.max(10,Math.round(height*ratio))}px`} as CSSProperties}>
    <i/>{pair&&<i className="sve-frame-pair"/>}
  </span>;
}

export function StudioExportFraming({format,framing,focus,sourceRatio,locked,onFormat,onFraming,onFocus}:{
  format:VideoFormat;framing:VideoFraming;focus:CropFocus;sourceRatio:number;locked:boolean;
  onFormat:(value:VideoFormat)=>void;onFraming:(value:VideoFraming)=>void;onFocus:(value:CropFocus)=>void;
}){
  const id=useId(),pair=format==='channel_pair';
  const anchors=cropAnchors(format,sourceRatio);
  const activeFocus=anchors.includes(focus)?focus:'center';
  return <>
    <fieldset className="sve-frame-options" disabled={locked}>
      <legend>Export framing</legend>
      <div className="sve-frame-grid">
        {formats.map(item=><Choice key={item.value} name={id+'-format'} label={item.label} checked={format===item.value} onChange={()=>onFormat(item.value)}>
          <Picture ratio={item.ratio||sourceRatio} pair={item.value==='channel_pair'}/>{'detail'in item&&<small aria-hidden="true">{item.detail}</small>}
        </Choice>)}
      </div>
    </fieldset>
    {format!=='source'&&<>
      <fieldset className="sve-frame-options" disabled={locked}>
        <legend>{pair?'Vertical picture fit':'Picture fit'}</legend>
        <div className="sve-frame-toggle">
          <Choice name={id+'-fit'} label="Keep whole picture" checked={framing==='fit'} onChange={()=>onFraming('fit')}/>
          <Choice name={id+'-fit'} label="Fill frame" checked={framing==='fill'} onChange={()=>onFraming('fill')}/>
        </div>
      </fieldset>
      {framing==='fill'&&anchors.length>1&&<fieldset className="sve-frame-options" disabled={locked}>
        <legend>Crop focus</legend>
        <div className="sve-frame-toggle sve-frame-anchors" data-axis={anchors[0]==='left'?'horizontal':'vertical'}>
          {anchors.map(anchor=><Choice key={anchor} name={id+'-anchor'} label={anchorLabels[anchor]} checked={activeFocus===anchor} onChange={()=>onFocus(anchor)}>
            <span className="sve-anchor-preview" data-anchor={anchor} aria-hidden="true"><i/></span>
          </Choice>)}
        </div>
      </fieldset>}
      <small>{pair?'The landscape file keeps the whole picture. Switch between both frames in the monitor.':framing==='fill'?'The monitor shows the crop.':'Borders keep the whole picture visible.'}</small>
    </>}
  </>;
}
