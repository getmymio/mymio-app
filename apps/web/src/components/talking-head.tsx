'use client';
import {useEffect, useId, useRef, useState, type CSSProperties} from 'react';
import {Images,PersonStanding} from 'lucide-react';
import type {Appearance} from '@/lib/api';
import {headDefaults, headFrameOptions, headMotionOptions} from '@/lib/overlay-options';
import {Avatar,avatars,avatarPalette} from './avatars';
import {avatarAssetTypes,prepareAvatarAsset} from './avatar-assets';
import {ChatDialog} from './chat-dialog';
import {useReducedMotion} from './visualizer';
import './overlay-motion.css';

type Design = Required<Appearance>;
type HeadFields = Pick<Design,keyof typeof headDefaults>;
type EditorDraft = HeadFields & Pick<Design,'custom_assets'>;

function headFields(style:HeadFields):HeadFields {
  const {head_motion,head_frame,head_zoom,head_pan_x,head_pan_y,head_flip,head_rotation,head_hue,head_intensity,head_sensitivity,head_color,head_hair,head_skin}=style;
  return {head_motion,head_frame,head_zoom,head_pan_x,head_pan_y,head_flip,head_rotation,head_hue,head_intensity,head_sensitivity,head_color,head_hair,head_skin};
}

function posture(mode:Design['head_motion'],level:number){
  switch(mode){
    case 'nod': return `perspective(300px) translateY(${level*4}%) rotateX(${level*18}deg)`;
    case 'sway': return `translateX(${level*5}%) rotate(${level*8}deg)`;
    case 'spring': return `scale(${1-level*.08}, ${1+level*.13})`;
    case 'pulse': return `scale(${1+level*.17})`;
    case 'drift': return `translate(${level*3}%, ${-level*10}%)`;
    case 'tilt': return `rotate(${-level*10}deg) scale(${1+level*.09})`;
    default: return 'none';
  }
}

/** One portrait pipeline for the editor, on-air renderer and silent motion test. */
export function TalkingHead({style,amplitude,reduced}:{style:Design;amplitude:number;reduced:boolean}){
  const level=Math.max(0,Math.min(1,amplitude*style.head_sensitivity));
  const transform=level&&!reduced?posture(style.head_motion,level*style.head_intensity):'none';
  const framing:CSSProperties={
    transform:`translate(${style.head_pan_x}%, ${style.head_pan_y}%) rotate(${style.head_rotation}deg) scale(${style.head_flip?-style.head_zoom:style.head_zoom}, ${style.head_zoom})`,
    filter:style.head_hue?`hue-rotate(${style.head_hue}deg)`:undefined,
  };
  return <div className="talking-head" data-frame={style.head_frame} data-head-motion={style.head_motion} data-reduced={reduced}>
    <div className="head-framing" style={framing}><div className="head-posture" style={{transform}}>
      <Avatar id={style.avatar} custom={style.custom_assets} amplitude={level} talking={level>.12} reducedMotion={reduced}
        motionScale={style.head_motion==='classic'?style.head_intensity:0} mainColor={style.head_color} hairColor={style.head_hair} skinColor={style.head_skin}/>
    </div></div>
  </div>;
}

const poseLevels=[['Idle',0],['Quiet',.2],['Normal',.48],['Emphatic',.85]] as const;
const rehearsalLevels=[0,.18,.48,.6,.2,0,.3,.7,.92,.55,.24,0,.26,.5,.3,0];
function stateLabel(index:number,count:number){return count===2&&index===1?'Talking':(['Idle','Quiet','Normal','Emphatic'][index]??'');}

function Slider({label,min,max,step=1,value,display,change}:{label:string;min:number;max:number;step?:number;value:number;display:string;change:(n:number)=>void}){
  return <label className="head-slider"><span>{label}</span><output>{display}</output>
    <input aria-label={label} type="range" min={min} max={max} step={step} value={value} onChange={e=>change(Number(e.target.value))}/></label>;
}

export function TalkingHeadEditor({style,update,disabled=false,mediaFirst=false}:{style:Design;update:(patch:Partial<Appearance>)=>void;disabled?:boolean;mediaFirst?:boolean}){
  const [draft,setDraft]=useState<EditorDraft|null>(null);
  const [pose,setPose]=useState<number>(0),[testing,setTesting]=useState(false),[reading,setReading]=useState(false),[error,setError]=useState('');
  const reduced=useReducedMotion(style.motion),generation=useRef(0),input=useRef<HTMLInputElement>(null),slot=useRef<number|'sequence'>(0);
  const dialogId=useId();
  const avatar=avatars.find(item=>item.id===style.avatar)??avatars[10],palette=avatarPalette(avatar);
  const title=mediaFirst&&style.custom_assets.length<2?'Create talking head':'Edit talking head';
  useEffect(()=>()=>{generation.current++;},[]);
  useEffect(()=>{
    if(!testing)return;
    let index=0;
    const timer=setInterval(()=>{
      index++;
      if(index>=rehearsalLevels.length){setTesting(false);setPose(0);return;}
      setPose(rehearsalLevels[index]);
    },155);
    return ()=>clearInterval(timer);
  },[testing]);
  function open(){setDraft({...headFields(style),custom_assets:style.custom_assets});setError('');setPose(0);}
  function close(){generation.current++;setTesting(false);setReading(false);setDraft(null);}
  function patch(change:Partial<EditorDraft>){setDraft(current=>current?{...current,...change}:current);}
  function move(index:number,direction:number){
    if(!draft)return;
    const pictures=[...draft.custom_assets],target=index+direction;
    if(target<0||target>=pictures.length)return;
    [pictures[index],pictures[target]]=[pictures[target],pictures[index]];
    patch({custom_assets:pictures});
  }
  function choose(destination:number|'sequence'){
    if(!input.current)return;
    slot.current=destination;
    input.current.multiple=destination==='sequence';
    input.current.click();
  }
  async function read(files:File[]){
    if(!draft||!files.length)return;
    const target=slot.current,replaceAll=target==='sequence';
    if(replaceAll&&(files.length<2||files.length>4)){
      setError('Choose two to four pose images. You can also add or replace images one at a time.');
      return;
    }
    const version=++generation.current;
    setReading(true);setError('');
    try{
      const loaded=[];
      for(const file of files){
        loaded.push(await prepareAvatarAsset(file));
        if(version!==generation.current)return;
      }
      const pictures=replaceAll?loaded:[...draft.custom_assets];
      if(typeof target==='number')pictures[target]=loaded[0];
      patch({custom_assets:pictures});
    }catch(reason){if(version===generation.current)setError(reason instanceof Error?reason.message:'The image could not be opened. Choose another file.');}
    finally{if(version===generation.current)setReading(false);}
  }
  function apply(){if(draft){update({...headFields(draft),custom_assets:draft.custom_assets});close();}}
  const media=draft&&<>
    <p>Choose two to four poses. Put the closed mouth first. With two images, the second is used for all speech. With more, order the others from quiet to emphatic.</p>
    <input ref={input} type="file" accept={avatarAssetTypes} hidden disabled={reading} onChange={e=>{const files=Array.from(e.target.files??[]);e.target.value='';void read(files);}}/>
    <button type="button" className="button small" disabled={reading} onClick={()=>choose('sequence')}><Images size={15}/>{draft.custom_assets.length>1?'Replace pose images':'Choose pose images'}</button>
    <ol className="head-state-list">{draft.custom_assets.map((image,index)=>{
      const name=stateLabel(index,draft.custom_assets.length);
      return <li key={index}><img src={image} alt=""/><span>{name}</span>
        <button type="button" disabled={reading} className="text-button" aria-label={'Replace '+name+' image'} onClick={()=>choose(index)}>Replace</button>
        <button type="button" disabled={reading||!index} className="text-button" aria-label={'Move '+name+' earlier'} onClick={()=>move(index,-1)}>Earlier</button>
        <button type="button" disabled={reading||index===draft.custom_assets.length-1} className="text-button" aria-label={'Move '+name+' later'} onClick={()=>move(index,1)}>Later</button>
        <button type="button" disabled={reading} className="text-button" aria-label={'Remove '+name+' image'} onClick={()=>patch({custom_assets:draft.custom_assets.filter((_,i)=>i!==index)})}>Remove</button></li>;
    })}</ol>
    {draft.custom_assets.length<4&&<button type="button" className="button small" disabled={reading} onClick={()=>choose(draft.custom_assets.length)}>Add {draft.custom_assets.length?'mouth state':'idle image'}</button>}
    {reading&&<p role="status">Preparing images…</p>}{error&&<p role="alert" className="error-text">{error}</p>}
  </>;
  return <>
    <button type="button" className={mediaFirst?'button small':'button head-edit-button'} disabled={disabled} onClick={open}>{mediaFirst?<Images size={15}/>:<PersonStanding size={15}/>} {title}</button>
    {draft&&<ChatDialog open id={dialogId} title={title} closeLabel="Close head editor" eyebrow="OVERLAY" onClose={close}>
      <div className="head-editor-content">
        {mediaFirst&&<section className="head-pose-tools" aria-label="Speech poses">{media}</section>}
        <div className="head-audition"><div className="head-swatch"><TalkingHead style={{...style,...draft}} amplitude={pose} reduced={reduced}/></div>
          <div className="head-audition-controls"><div role="group" aria-label="Preview talking level">{poseLevels.map(([name,volume])=><button key={name} type="button" className="button small" aria-pressed={!testing&&volume===pose} onClick={()=>{setTesting(false);setPose(volume);}}>{name}</button>)}</div>
            <button type="button" className="button small" onClick={()=>{setPose(0);setTesting(v=>!v);}}>{testing?'Stop head preview':'Preview speech motion'}</button>
            <p>Preview poses silently. During an alert the cloned voice controls the mouth and movement.</p></div></div>
        <div className="head-edit-fields">
          <label>Talking movement<select value={draft.head_motion} onChange={e=>patch({head_motion:e.target.value as Design['head_motion']})}>{headMotionOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
          <label>Head frame<select value={draft.head_frame} onChange={e=>patch({head_frame:e.target.value as Design['head_frame']})}>{headFrameOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
          <Slider label="Movement strength" min={0} max={200} value={Math.round(draft.head_intensity*100)} display={Math.round(draft.head_intensity*100)+'%'} change={v=>patch({head_intensity:v/100})}/>
          <Slider label="Voice sensitivity" min={25} max={300} value={Math.round(draft.head_sensitivity*100)} display={Math.round(draft.head_sensitivity*100)+'%'} change={v=>patch({head_sensitivity:v/100})}/>
        </div>
        <details><summary>Framing and color</summary><div className="head-edit-fields">
          <Slider label="Portrait zoom" min={50} max={200} value={Math.round(draft.head_zoom*100)} display={Math.round(draft.head_zoom*100)+'%'} change={v=>patch({head_zoom:v/100})}/>
          <Slider label="Portrait rotation" min={-30} max={30} value={draft.head_rotation} display={draft.head_rotation+'°'} change={head_rotation=>patch({head_rotation})}/>
          <Slider label="Portrait horizontal offset" min={-50} max={50} value={draft.head_pan_x} display={draft.head_pan_x+'%'} change={head_pan_x=>patch({head_pan_x})}/>
          <Slider label="Portrait vertical offset" min={-50} max={50} value={draft.head_pan_y} display={draft.head_pan_y+'%'} change={head_pan_y=>patch({head_pan_y})}/>
          <Slider label="Portrait hue shift" min={-180} max={180} value={draft.head_hue} display={draft.head_hue+'°'} change={head_hue=>patch({head_hue})}/>
          <label className="check-label"><input type="checkbox" checked={draft.head_flip} onChange={e=>patch({head_flip:e.target.checked})}/>Mirror portrait</label>
          {!draft.custom_assets.length&&<><label>Avatar main color<input type="color" value={draft.head_color??palette.main} onChange={e=>patch({head_color:e.target.value})}/></label>
            {(avatar.kind==='human'||avatar.kind==='portrait')&&<><label>Hair color<input type="color" value={draft.head_hair??palette.hair} onChange={e=>patch({head_hair:e.target.value})}/></label><label>Skin tone<input type="color" value={draft.head_skin??palette.skin} onChange={e=>patch({head_skin:e.target.value})}/></label></>}</>}
        </div><button type="button" className="text-button" onClick={()=>patch({...headDefaults})}>Reset portrait and movement</button></details>
        {!mediaFirst&&<details><summary>Custom mouth images{draft.custom_assets.length?` (${draft.custom_assets.length}/4)`:''}</summary>{media}</details>}
        <div className="head-edit-actions"><button type="button" className="button" onClick={close}>Cancel</button><button type="button" className="button primary" disabled={reading||(mediaFirst&&draft.custom_assets.length<2)} onClick={apply}>Apply head changes</button></div>
      </div>
    </ChatDialog>}
  </>;
}
