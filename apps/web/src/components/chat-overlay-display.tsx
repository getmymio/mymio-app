'use client';

import {useEffect,useState,type CSSProperties} from 'react';
import {FeaturedQuestionSource} from './featured-question-graphic';
import './chat-overlay-display.css';

export const chatOverlayPlatforms=['twitch','kick','youtube'] as const;
export type ChatOverlayPlatform=typeof chatOverlayPlatforms[number];
export type ChatOverlayStyle='card'|'plain';
export type ChatOverlayAppearance={platforms:ChatOverlayPlatform[];limit:number;font:number;style:ChatOverlayStyle};
export type ChatOverlayItem={id:string;platform:ChatOverlayPlatform;user:string;text:string;created_at:string};

export const defaultChatOverlayAppearance:ChatOverlayAppearance={platforms:[...chatOverlayPlatforms],limit:12,font:22,style:'card'};
const names:Record<ChatOverlayPlatform,string>={twitch:'Twitch',kick:'Kick',youtube:'YouTube'};
const sampleItems:ChatOverlayItem[]=[
  {id:'sample-yt',platform:'youtube',user:'BlueJay',text:'Hello from YouTube! The stream looks great.',created_at:''},
  {id:'sample-kick',platform:'kick',user:'PixelTrail',text:'I made it just in time for the next round.',created_at:''},
  {id:'sample-twitch',platform:'twitch',user:'NightBloom',text:'That timing was perfect 😂',created_at:''},
];

function platformOf(value:unknown):value is ChatOverlayPlatform {
  return chatOverlayPlatforms.some(platform=>platform===value);
}

function numberSetting(value:string|null,minimum:number,maximum:number,fallback:number){
  if(value===null||!/^\d{1,3}$/.test(value))return fallback;
  return Math.min(maximum,Math.max(minimum,Number(value)));
}

function readOptions(search:string){
  const query=new URLSearchParams(search);
  const {platforms,limit,font,style}=defaultChatOverlayAppearance;
  const selection=query.get('platforms');
  return {
    key:query.get('key')??'',preview:query.get('preview')==='1',featured:query.get('mode')==='featured',
    appearance:{
      platforms:selection===null?platforms:[...new Set(selection.split(',').filter(platformOf))],
      limit:numberSetting(query.get('limit'),1,30,limit),
      font:numberSetting(query.get('font'),14,48,font),
      style:query.get('style')==='plain'?'plain':style,
    } satisfies ChatOverlayAppearance,
  };
}

function isItem(value:unknown):value is ChatOverlayItem {
  if(typeof value!=='object'||value===null)return false;
  const item=value as Record<string,unknown>;
  return typeof item.id==='string'&&item.id.length>0&&item.id.length<=128&&platformOf(item.platform)
    &&typeof item.user==='string'&&item.user.length<=160&&typeof item.text==='string'&&item.text.length<=2000
    &&typeof item.created_at==='string';
}

export function ChatOverlayGraphic({appearance,items=sampleItems}:{appearance:ChatOverlayAppearance;items?:ChatOverlayItem[]}){
  const unique=new Map<string,ChatOverlayItem>();
  for(const item of items){
    if(appearance.platforms.includes(item.platform))unique.set(item.platform+':'+item.id,item);
  }
  const tokens={'--chat-font':appearance.font+'px'} as CSSProperties;
  return <ol className="chat-overlay-log" style={tokens} data-style={appearance.style} aria-label="Combined live chat" role="log">
    {[...unique].slice(-appearance.limit).map(([id,item])=><li key={id} className="chat-overlay-message" data-platform={item.platform}>
      <div className="chat-overlay-byline">
        <span className="chat-overlay-platform">{names[item.platform]}</span>
        <strong dir="auto">{item.user}</strong>
      </div>
      <p dir="auto">{item.text}</p>
    </li>)}
  </ol>;
}

function useChatOverlaySocket(options:ReturnType<typeof readOptions>|null){
  const [items,setItems]=useState<ChatOverlayItem[]>([]);
  const [connected,setConnected]=useState(false);

  useEffect(()=>{
    if(!options||options.featured||options.preview||!options.appearance.platforms.length||!/^[A-Za-z0-9_-]{20,128}$/.test(options.key))return;
    const endpoint=new URL('/ws/chat-overlay',window.location.origin);
    endpoint.protocol=window.location.protocol==='https:'?'wss:':'ws:';
    endpoint.search=new URLSearchParams({key:options.key,platforms:options.appearance.platforms.join(','),limit:String(options.appearance.limit)}).toString();
    let closed=false,backoff=1000;
    let socket:WebSocket|undefined;
    let retry:ReturnType<typeof setTimeout>|undefined;
    let heartbeat:ReturnType<typeof setTimeout>|undefined;

    function schedule(){
      clearTimeout(retry);
      retry=setTimeout(connect,backoff);
      backoff=Math.min(backoff*2,15000);
    }

    function connect(){
      if(closed)return;
      let connection:WebSocket;
      try{connection=new WebSocket(endpoint);}
      catch{schedule();return;}
      socket=connection;

      function refreshTimeout(){
        clearTimeout(heartbeat);
        heartbeat=setTimeout(()=>connection.close(),45000);
      }

      connection.onclose=event=>{
        if(closed||socket!==connection)return;
        clearTimeout(heartbeat);
        socket=undefined;
        setConnected(false);
        setItems([]);
        if(![1008,4401,4403].includes(event.code))schedule();
      };
      connection.onmessage=event=>{
        if(closed||socket!==connection||typeof event.data!=='string'||event.data.length>180_000)return;
        let frame;
        try{frame=JSON.parse(event.data);}
        catch{return;}
        if(frame?.type==='ping'){
          refreshTimeout();
          return;
        }
        if(frame?.type!=='chat_overlay'||!Array.isArray(frame.items))return;
        refreshTimeout();
        backoff=1000;
        setConnected(true);
        // Each frame replaces the view so moderation removals take effect in OBS.
        setItems(frame.items.slice(-120).filter(isItem));
      };
      refreshTimeout();
    }

    connect();
    return ()=>{
      closed=true;
      clearTimeout(retry);
      clearTimeout(heartbeat);
      socket?.close();
    };
  },[options]);

  return {items,connected};
}

/** Independent source used by OBS. Sample mode stays offline. */
export function ChatOverlayDisplay(){
  const [options,setOptions]=useState<ReturnType<typeof readOptions>|null>(null);
  useEffect(()=>setOptions(readOptions(window.location.search)),[]);
  const {items,connected}=useChatOverlaySocket(options);
  if(options?.featured)return <FeaturedQuestionSource source={options.key} preview={options.preview}
    platforms={options.appearance.platforms} font={options.appearance.font} style={options.appearance.style}/>;
  return <div className="chat-overlay-source" data-connected={connected}>
    {options&&<ChatOverlayGraphic appearance={options.appearance} items={options.preview?sampleItems:items}/>}
  </div>;
}
