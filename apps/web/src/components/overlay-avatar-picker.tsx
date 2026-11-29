'use client';

import {useEffect,useId,useRef,useState,type CSSProperties} from 'react';
import {Check,ChevronRight} from 'lucide-react';
import type {Appearance} from '@/lib/api';
import {defaultAppearance} from '@/lib/streamer-defaults';
import {avatars} from './avatars';
import {ChatDialog} from './chat-dialog';
import {TalkingHead} from './talking-head';
import {useReducedMotion} from './visualizer';
import './overlay-avatar-picker.css';

const categories = ['Human','Personas','Fantasy','Companions'] as const;
const categoryNames = {Human:'People',Personas:'Personas',Fantasy:'Fantasy',Companions:'Companions'};
const levels = [.45,.72,0,.3,0] as const;
type Design = Required<Appearance>;

export function builtInAvatarPatch(appearance:Appearance,avatar:string):Pick<Design,'avatar'|'visualizer'|'custom_assets'|'block_order'>{
  const blocks=appearance.block_order??defaultAppearance.block_order;
  return {avatar,visualizer:'avatar',custom_assets:[],block_order:blocks.includes('visual')?blocks:['visual',...blocks]};
}

function GalleryPortrait({design,active,reduced}:{design:Design;active:boolean;reduced:boolean}){
  const [frame,setFrame]=useState(0);
  useEffect(()=>{
    if(!active||reduced)return;
    const clock=window.setInterval(()=>setFrame(index=>(index+1)%levels.length),220);
    return ()=>window.clearInterval(clock);
  },[active,reduced]);
  return <TalkingHead style={design} amplitude={active&&!reduced?levels[frame]:0} reduced={reduced}/>;
}

export function OverlayAvatarPicker({label,appearance,onSelect}:{label:string;appearance:Appearance;onSelect:(id:string)=>void}){
  const [open,setOpen]=useState(false);
  const [category,setCategory]=useState('All');
  const [pointer,setPointer]=useState<string|null>(null);
  const [focus,setFocus]=useState<string|null>(null);
  const [replacement,setReplacement]=useState<string|null>(null);
  const confirmation=useRef<HTMLParagraphElement>(null);
  const previousCard=useRef<HTMLButtonElement|null>(null);
  const dialogId=useId(),currentId=useId();
  const design={...defaultAppearance,...appearance};
  const reduced=useReducedMotion(design.motion);
  const custom=design.custom_assets.length>0;
  const current=avatars.find(item=>item.id===design.avatar);
  const name=custom?'Your uploaded avatar':current?.name??'Saved avatar';
  const active=pointer??focus;
  useEffect(()=>{if(replacement)confirmation.current?.focus();},[replacement]);
  function browse(){
    setCategory('All');setPointer(null);setFocus(null);setReplacement(null);setOpen(true);
  }
  function choose(id:string,button:HTMLButtonElement){
    if(custom){previousCard.current=button;setReplacement(id);return;}
    onSelect(id);setOpen(false);
  }
  return <div className="overlay-avatar-picker">
    <span className="overlay-avatar-label">{label}</span>
    <button type="button" className="overlay-avatar-trigger" aria-label={`Choose ${label.toLowerCase()}`} aria-describedby={currentId} aria-haspopup="dialog" onClick={browse}>
      <span className="overlay-avatar-current-art" aria-hidden="true"><TalkingHead style={design} amplitude={0} reduced={reduced}/></span>
      <span className="overlay-avatar-trigger-copy"><strong id={currentId}>{name}</strong><span>Browse {avatars.length} avatars</span></span><ChevronRight size={17} aria-hidden="true"/>
    </button>
    {open&&<ChatDialog id={dialogId} title="Choose an avatar" eyebrow="OVERLAY" closeLabel="Close avatar gallery" onClose={()=>setOpen(false)}>
      <div className="overlay-avatar-browser">
        <div className="overlay-avatar-filters" data-guide-navigation="avatar-categories" role="group" aria-label="Avatar categories">
          {(['All',...categories] as const).map(value=><button key={value} type="button" aria-pressed={category===value} onClick={()=>{setCategory(value);setPointer(null);setFocus(null);}}>{value==='All'?'All avatars':categoryNames[value]}</button>)}
        </div>
        {(custom||!current)&&<div className="overlay-avatar-saved"><span className="overlay-avatar-current-art" aria-hidden="true"><TalkingHead style={design} amplitude={0} reduced={reduced}/></span><span><strong>{name}</strong><small>Current avatar</small></span></div>}
        {categories.filter(value=>category==='All'||value===category).map(group=><section key={group} aria-label={categoryNames[group]}>
          <h3>{categoryNames[group]}</h3>
          <div className="overlay-avatar-cards">
            {avatars.filter(avatar=>avatar.category===group).map(avatar=>{
              const selected=!custom&&design.avatar===avatar.id;
              return <button type="button" key={avatar.id} aria-label={avatar.name} aria-pressed={selected} title={avatar.name}
                className="overlay-avatar-card" style={{'--portrait-accent':avatar.color} as CSSProperties}
                onPointerEnter={e=>{if(e.pointerType!=='touch')setPointer(avatar.id);}} onPointerLeave={()=>setPointer(null)}
                onFocus={()=>setFocus(avatar.id)} onBlur={()=>setFocus(null)} onClick={event=>choose(avatar.id,event.currentTarget)}>
                <span className="overlay-avatar-art" aria-hidden="true"><GalleryPortrait design={{...design,avatar:avatar.id,custom_assets:[]}} active={active===avatar.id} reduced={reduced}/></span>
                <span className="overlay-avatar-name">{avatar.name}</span>{selected&&<Check size={16} className="overlay-avatar-check" aria-hidden="true"/>}
              </button>;
            })}
          </div>
        </section>)}
        {replacement&&<div className="overlay-avatar-confirm">
          <p tabIndex={-1} ref={confirmation}>Replace your uploaded images with <strong>{avatars.find(item=>item.id===replacement)?.name}</strong> in this draft?</p>
          <div className="overlay-avatar-actions"><button className="button" type="button" onClick={()=>{setReplacement(null);previousCard.current?.focus();}}>Keep uploaded avatar</button><button className="button primary" type="button" onClick={()=>{onSelect(replacement);setOpen(false);}}>Replace avatar</button></div>
        </div>}
      </div>
    </ChatDialog>}
  </div>;
}
