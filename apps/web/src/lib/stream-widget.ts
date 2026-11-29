'use client';
import {useEffect, useState} from 'react';
import {api, websocket, type StreamGoal} from './api';

export type WidgetGoal = Pick<StreamGoal,'id'|'name'|'currency'|'current_amount'|'target_amount'>;
export type StreamCountdown={title:string;finish_text:string;duration_seconds:number;ends_at_ms:number|null;paused_ms:number|null;revision:number};
export type ActivityWidgetRow={id:string;kind:string;platform:string;user:string;amount?:number|null;currency?:string|null;created_at:string};
export type WidgetSnapshot = {goal:WidgetGoal|null} | {counter:{name:string;value:number}|null} | {recent:{user:string;amount:number;currency:string}|null} | {currency:string;amount:number} | {countdown:StreamCountdown} | {activity:ActivityWidgetRow[]};
type Selection = {kind:'goal'|'counter'|'activity';id:string} | {kind:'recent'|'countdown'} | {kind:'total';currency:string};

/** The first socket frame contains the saved value. Poll only while the stream is unavailable. */
export function useStreamWidget(selection:Selection, enabled=true):WidgetSnapshot|null {
  const query = new URLSearchParams({...selection}).toString();
  const [latest,setLatest] = useState<{query:string;value:WidgetSnapshot}|null>(null);
  useEffect(()=>{
    if(!enabled){setLatest(null);return;}
    let closed=false, streaming=false, backoff=1000, socket:WebSocket|undefined, request:AbortController|undefined;
    let retry:ReturnType<typeof setTimeout>|undefined, fallback:ReturnType<typeof setTimeout>|undefined;
    let heartbeat:ReturnType<typeof setTimeout>|undefined;
    function scheduleRead(delay:number){
      clearTimeout(fallback);
      if(!closed&&!streaming)fallback=setTimeout(read,delay);
    }
    async function read(){
      if(closed||streaming||request)return;
      const controller=new AbortController();
      request=controller;
      const timeout=setTimeout(()=>controller.abort(),8000);
      try{
        const value=await api<WidgetSnapshot>('/api/streamer/widget?'+query,{signal:controller.signal,cache:'no-store'});
        if(!closed&&!streaming&&!controller.signal.aborted)setLatest({query,value});
      }catch{/* Keep the last received value through a reconnect. */}
      finally{clearTimeout(timeout);request=undefined;scheduleRead(15000);}
    }
    function disconnected(){
      if(closed)return;
      clearTimeout(heartbeat);
      if(streaming){streaming=false;scheduleRead(1000);}
      retry=setTimeout(connect,backoff);
      backoff=Math.min(15000,backoff*2);
    }
    function connect(){
      if(closed)return;
      try{socket=new WebSocket(websocket('/ws/widgets?'+query));}catch{disconnected();return;}
      const connection=socket;
      function reconnect(){
        if(closed||connection!==socket)return;
        socket=undefined;
        connection.onclose=null;
        connection.onerror=null;
        connection.onmessage=null;
        connection.close();
        disconnected();
      }
      // Heart sends an idle ping every 20 seconds. A sleeping OBS machine
      // can lose its connection without the browser receiving a close event.
      function expectHeartbeat(){
        clearTimeout(heartbeat);
        heartbeat=setTimeout(reconnect,45000);
      }
      expectHeartbeat();
      connection.onmessage=event=>{
        if(closed||connection!==socket)return;
        try{
          const frame=JSON.parse(event.data);
          if(frame.type==='ping'){expectHeartbeat();return;}
          if(frame.type!=='widget'||!frame.value)return;
          expectHeartbeat();
          streaming=true;backoff=1000;clearTimeout(fallback);request?.abort();
          setLatest({query,value:frame.value});
        }catch{/* Ignore incomplete frames. */}
      };
      connection.onerror=reconnect;
      connection.onclose=reconnect;
    }
    scheduleRead(900);
    connect();
    return ()=>{closed=true;clearTimeout(retry);clearTimeout(fallback);clearTimeout(heartbeat);request?.abort();socket?.close();};
  },[query,enabled]);
  return enabled&&latest?.query===query ? latest.value : null;
}
