'use client';

import {useEffect,useState} from 'react';
import {safeEmoteImage,tokenizeEmotes,type EmotePart,type SevenTvEmote} from '@/lib/emotes';
import './emote-text.css';
export type {SevenTvEmote} from '@/lib/emotes';

function EmoteImage({emote,reduced}:{emote:SevenTvEmote;reduced:boolean}){
  const [failed,setFailed]=useState<string|null>(null);
  const url=safeEmoteImage(reduced?emote.static_url:emote.url,emote.id);
  if(!url||failed===url)return <>{emote.name}</>;
  return <img className="mymio-emote" src={url} alt={emote.name} title={emote.name} draggable={false} decoding="async" loading="lazy" referrerPolicy="no-referrer" onError={()=>setFailed(url)}/>;
}

export function EmoteText({text,emotes,parts,className,reducedMotion}:{text:string;emotes?:SevenTvEmote[];parts?:EmotePart[];className?:string;reducedMotion?:boolean}){
  // Keep readable names until motion preference is known; no animated flash.
  const [systemReduced,setSystemReduced]=useState<boolean|null>(null);
  useEffect(()=>{
    if(typeof matchMedia!=='function'){setSystemReduced(true);return;}
    const media=matchMedia('(prefers-reduced-motion: reduce)'),update=()=>setSystemReduced(media.matches);
    update();media.addEventListener('change',update);return()=>media.removeEventListener('change',update);
  },[]);
  const reduced=reducedMotion===true||systemReduced===true,motionKnown=reducedMotion===true||systemReduced!==null;
  return <span className={['mymio-emote-text',className].filter(Boolean).join(' ')}>{(parts??tokenizeEmotes(text,emotes)).map(part=>part.emote&&motionKnown?<EmoteImage key={`${part.start}:${part.emote.id}`} emote={part.emote} reduced={reduced}/>:part.text)}</span>;
}
