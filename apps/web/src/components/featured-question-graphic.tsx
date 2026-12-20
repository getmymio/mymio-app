'use client';

import {useEffect,useState,type CSSProperties} from 'react';
import {mediaUrl} from '@/lib/api';
import './featured-question.css';

export const featuredPlatforms=['twitch','kick','youtube'] as const;
export const featuredPlatformNames={twitch:'Twitch',kick:'Kick',youtube:'YouTube'};
export const featuredEndpoint='/api/streamer/chat-overlay/featured';
export type FeaturedPlatform=typeof featuredPlatforms[number];
export type FeaturedStyle='card'|'plain';
export type FeaturedMessage={user:string;text:string;platform:string|null};
export type FeaturedSelection=FeaturedMessage&{id:string;source:'chat'|'pin'};
export type FeaturedState={card:(FeaturedMessage&{id:string})|null;paired_moderators:boolean};
export const featuredSample:FeaturedMessage={user:'Night Owl',text:'What would you tell someone who’s about to go live for the first time?',platform:'twitch'};

export function FeaturedQuestionGraphic({card,font=22,style='card'}:{card:FeaturedMessage;font?:number;style?:FeaturedStyle}){
  const platform=card.platform&&Object.hasOwn(featuredPlatformNames,card.platform)?featuredPlatformNames[card.platform as FeaturedPlatform]:null;
  return <article className="featured-question-graphic" data-style={style} data-platform={platform?card.platform:undefined}
    style={{'--featured-font':`${font}px`} as CSSProperties}>
    <div className="featured-question-byline"><strong dir="auto">{card.user||'Producer'}</strong>{platform&&<span>{platform}</span>}</div>
    <p dir="auto">{card.text}</p>
  </article>;
}

export function FeaturedQuestionSource({source,preview,platforms,font,style}:{source:string;preview:boolean;platforms:FeaturedPlatform[];font:number;style:FeaturedStyle}){
  const [card,setCard]=useState<FeaturedMessage|null>(null);
  const selected=platforms.join(',');
  useEffect(()=>{
    if(preview||!/^[A-Za-z0-9_-]{32}$/.test(source)||!selected)return;
    const query=new URLSearchParams({key:source,platforms:selected});
    const events=new EventSource(mediaUrl(`${featuredEndpoint}/events?${query}`));
    let heartbeat:ReturnType<typeof setTimeout>;
    const received=()=>{
      clearTimeout(heartbeat);
      heartbeat=setTimeout(()=>setCard(null),28000);
    };
    events.addEventListener('featured',(event:MessageEvent<string>)=>{
      try{
        const next=JSON.parse(event.data).card;
        if(next!==null&&(typeof next?.user!=='string'||typeof next?.text!=='string'||next.platform!==null&&!featuredPlatforms.includes(next.platform)))return;
        received();setCard(next);
      }catch{return;}
    });
    events.addEventListener('heartbeat',received);
    events.onerror=()=>{clearTimeout(heartbeat);setCard(null);};
    return()=>{events.close();clearTimeout(heartbeat);};
  },[preview,source,selected]);
  const visible=preview?featuredSample:card;
  return <div className="chat-overlay-source featured-question-source" aria-live="polite">
    {visible&&<FeaturedQuestionGraphic key={`${visible.user}:${visible.text}`} card={visible} font={font} style={style}/>}
  </div>;
}
