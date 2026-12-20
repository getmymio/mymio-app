'use client';

import {useEffect,useState,type ReactNode} from 'react';
import {heartOrigin,mediaUrl,type Donation} from '@/lib/api';
import './greenroom-overlay-source.css';

type Cue = {id:string;kind:'donation'|'chat'|'sound';duration:number;donation:Donation|null};

function playCue(cue:Cue){
  if(cue.kind==='sound'){
    if(!window.AudioContext)return;
    const context=new AudioContext();
    const tone=context.createOscillator();
    const gain=context.createGain();
    const onset=context.currentTime;
    tone.frequency.value=740;
    gain.gain.setValueAtTime(0,onset);
    gain.gain.linearRampToValueAtTime(.12,onset+.03);
    gain.gain.exponentialRampToValueAtTime(.001,onset+.6);
    tone.connect(gain);gain.connect(context.destination);
    function close(){if(context.state!=='closed')void context.close().catch(()=>{});}
    tone.onended=close;
    tone.start();tone.stop(onset+.62);
    void context.resume().catch(close);
    return close;
  }
  const sound=cue.donation?.alert_sound;
  if(!sound||!/^\/api\/live\/sounds\/[a-zA-Z0-9_-]+\/audio$/.test(sound.audio_url))return;
  const audio=new Audio(mediaUrl(sound.audio_url));
  audio.volume=Math.max(0,Math.min(1,sound.volume??1));
  void audio.play().catch(()=>{});
  return ()=>{audio.pause();audio.removeAttribute('src');audio.load();};
}

export function GreenroomOverlaySource({renderDonation}:{renderDonation:(donation:Donation)=>ReactNode}){
  const [cue,setCue]=useState<Cue|null>(null);
  useEffect(()=>{
    let socket:WebSocket|null=null;
    let retry:ReturnType<typeof setTimeout>;
    let detached=false,attempt=0,clearAfter=0,heartbeat=0;
    let stopAudio:(()=>void)|undefined;
    function reset(){stopAudio?.();stopAudio=undefined;clearAfter=0;setCue(null);}
    function connect(){
      const url=new URL('/ws/greenroom-source',heartOrigin());
      url.protocol=url.protocol==='https:'?'wss:':'ws:';
      socket=new WebSocket(url);
      socket.onopen=()=>{attempt=0;};
      socket.onmessage=event=>{
        if(detached)return;
        let item;
        try{item=JSON.parse(event.data);}catch{return;}
        if(!item||typeof item!=='object')return;
        heartbeat=performance.now();
        if(item.kind==='heartbeat')return;
        if(item.kind==='clear'){reset();return;}
        if(!['donation','chat','sound'].includes(item.kind)||typeof item.id!=='string'||!Number.isFinite(item.duration))return;
        reset();
        clearAfter=heartbeat+Math.min(20,Math.max(1,item.duration))*1000;
        setCue(item);
        try{stopAudio=playCue(item);}catch{ /* Visual cue remains available if the audio device is blocked. */ }
      };
      socket.onclose=()=>{if(detached)return;reset();retry=setTimeout(connect,Math.min(10000,1000*2**attempt++));};
      socket.onerror=()=>socket?.close();
    }
    connect();
    const watchdog=setInterval(()=>{
      const now=performance.now();
      if(clearAfter&&(now>=clearAfter||now-heartbeat>2400))reset();
    },250);
    return ()=>{detached=true;stopAudio?.();clearTimeout(retry);clearInterval(watchdog);socket?.close();};
  },[]);
  if(!cue)return null;
  if(cue.kind==='donation'&&cue.donation)return renderDonation(cue.donation);
  return <div className="greenroom-obs-cue" data-cue={cue.kind}>
    <span>Greenroom rehearsal</span>
    {cue.kind==='chat'?<p><strong>Sample viewer</strong> The chat overlay is showing up.</p>:<p><strong>Audio test</strong> Listen for one short tone.</p>}
  </div>;
}
