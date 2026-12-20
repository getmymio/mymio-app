'use client';

import {useSyncExternalStore} from 'react';
import {api,websocket} from './api';
import {playRecordingCue,readRecordingCue,stopRecordingCue} from './studio-recording-cue';
import {validStudioId,type VideoSource} from './studio-video';

export const voiceCommandPath='/api/studio/obs/voice-command';
export type VoiceCommandAvailability={ready:boolean;armed:boolean;model_id:string|null;phrase:string;install_model_ids:string[]};
type Stage='off'|'checking'|'microphone'|'loading'|'listening'|'saving';
export type VoiceCommandMode='replay'|'record'|'highlight'|'captions'|'prompter';
type State={stage:Stage;mode:VoiceCommandMode;microphone:string;message:string;problem:string;recent:VideoSource[]};
const initial:State={stage:'off',mode:'record',microphone:'',message:'',problem:'',recent:[]};
let state=initial;
const subscribers=new Set<()=>void>();
function publish(change:Partial<State>){
  state={...state,...change};
  subscribers.forEach(notify=>notify());
}
function subscribe(notify:()=>void){subscribers.add(notify);return ()=>{subscribers.delete(notify);};}
export function useStudioVoiceCommand(){return useSyncExternalStore(subscribe,()=>state,()=>initial);}

// A fresh document always starts disarmed. The same document can navigate between
// workspaces without interrupting listening. Only this module owns its mic/socket.
type Session={
  request:AbortController;stream?:MediaStream;context?:AudioContext;source?:MediaStreamAudioSourceNode;
  node?:AudioWorkletNode;socket?:WebSocket;timeout?:ReturnType<typeof setTimeout>;ready:boolean;
};
let current:Session|null=null;

// Process at the microphone's native rate (including 44.1 kHz); send one mono
// 16 kHz PCM16LE frame per 100 ms. The output graph stays silent.
const processor=`class VoiceCommandCapture extends AudioWorkletProcessor{
  constructor(){super();this.ratio=sampleRate/16000;this.left=this.ratio;this.sum=0;this.offset=0;this.frame=new DataView(new ArrayBuffer(3200));}
  process(inputs){
    const mono=inputs[0]?.[0];if(!mono)return true;
    for(let i=0;i<mono.length;i++){
      let left=1;
      while(left>1e-8){
        const weight=Math.min(this.left,left);this.sum+=mono[i]*weight;this.left-=weight;left-=weight;
        if(this.left<=1e-8){
          const sample=Math.max(-1,Math.min(1,this.sum/this.ratio));
          this.frame.setInt16(this.offset,sample<0?sample*32768:sample*32767,true);this.offset+=2;
          this.sum=0;this.left=this.ratio;
          if(this.offset===3200){
            const pcm=this.frame.buffer;this.port.postMessage({pcm,at:currentTime},[pcm]);
            this.frame=new DataView(new ArrayBuffer(3200));this.offset=0;
          }
        }
      }
    }
    return true;
  }
}
registerProcessor('mymio-voice-command',VoiceCommandCapture);`;

function release(session:Session,problem='',message=''){
  if(current!==session)return;
  current=null;
  window.removeEventListener('pagehide',disarmVoiceCommand);
  clearTimeout(session.timeout);
  session.request.abort();
  if(session.stream)for(const track of session.stream.getTracks()){track.onended=null;track.stop();}
  if(session.node){session.node.port.onmessage=null;session.node.port.close();session.node.disconnect();}
  session.source?.disconnect();
  if(session.context&&session.context.state!=='closed'){
    session.context.onstatechange=null;
    void session.context.close().catch(()=>{});
  }
  if(session.socket){
    session.socket.onmessage=null;session.socket.onclose=null;session.socket.onerror=null;
    if(session.socket.readyState<WebSocket.CLOSING)session.socket.close();
  }
  publish({stage:'off',microphone:'',message,problem});
}
export function disarmVoiceCommand(){if(current)release(current);}
export function dismissVoiceNotice(){publish({problem:'',message:''});}
function detail(error:unknown){
  const name=error instanceof Error?error.name:'';
  if(name==='NotAllowedError'||name==='SecurityError')return 'Microphone access was denied. Allow microphone access in the browser’s site settings, then arm the voice command again.';
  if(name==='NotFoundError'||name==='OverconstrainedError')return 'The selected microphone is unavailable. Connect it or choose the browser default and try again.';
  if(name==='NotReadableError')return 'The microphone is in use or disconnected. Check the device and arm the voice command again.';
  if((error as {status?:number})?.status===404)return 'Reopen Mymio from its tray icon to load voice command support, then try again.';
  return error instanceof Error?error.message:'Voice capture stopped. Check the microphone and try again.';
}

export async function armVoiceCommand(deviceId:string,mode:VoiceCommandMode){
  if(current)return;
  stopRecordingCue();
  const session:Session={request:new AbortController(),ready:false};
  current=session;
  publish({stage:'checking',mode,problem:'',message:'Checking voice capture…'});
  window.addEventListener('pagehide',disarmVoiceCommand);
  try{
    if(!navigator.mediaDevices?.getUserMedia||typeof AudioContext==='undefined'||typeof AudioWorkletNode==='undefined')
      throw new Error('Open Mymio Live on this computer in a browser with microphone access.');
    const url=new URL(websocket('/ws/studio/obs/voice-command'));
    url.searchParams.set('mode',mode);
    if(!['127.0.0.1','localhost','[::1]','mymio.localhost','mymio.local'].includes(url.hostname))throw new Error('Voice commands require Mymio Heart on this computer. Open the local desktop workspace.');
    const availability=await api<VoiceCommandAvailability>(voiceCommandPath,{signal:session.request.signal,cache:'no-store'});
    if(current!==session)return;
    if(!availability.ready)throw new Error('Set up local speech recognition here, then arm the voice command.');
    if(availability.armed)throw new Error('Another Mymio tab is listening. Disarm it there before using this tab.');
    publish({stage:'microphone',message:'Waiting for microphone permission…'});
    const stream=await navigator.mediaDevices.getUserMedia({audio:{deviceId:deviceId?{exact:deviceId}:undefined,channelCount:1,echoCancellation:true,noiseSuppression:true},video:false});
    if(current!==session){stream.getTracks().forEach(track=>track.stop());return;}
    session.stream=stream;
    const track=stream.getAudioTracks()[0];
    if(!track)throw new Error('The selected input has no microphone audio.');
    track.onended=()=>release(session,'Microphone disconnected. Reconnect it and arm the voice command again.');
    const context=new AudioContext({latencyHint:'interactive'});session.context=context;
    const module=URL.createObjectURL(new Blob([processor],{type:'text/javascript'}));
    try{await context.audioWorklet.addModule(module);}finally{URL.revokeObjectURL(module);}
    if(current!==session)return;
    await context.resume();
    if(current!==session)return;
    session.source=context.createMediaStreamSource(stream);
    const node=new AudioWorkletNode(context,'mymio-voice-command',{channelCount:1,channelCountMode:'explicit',outputChannelCount:[1]});session.node=node;
    node.onprocessorerror=()=>release(session,'Microphone processing stopped. Arm the voice command again.');
    context.onstatechange=()=>{if(session.ready&&context.state!=='running')release(session,'Microphone audio was interrupted. Arm the voice command again when you are ready.');};
    publish({stage:'loading',microphone:track.label||'Microphone',message:'Opening the local speech recognizer…'});
    const socket=new WebSocket(url);session.socket=socket;
    session.timeout=setTimeout(()=>release(session,'The local recognizer took too long to start. Check the OBS connection and arm again.'),90000);
    socket.onerror=()=>release(session,'Could not connect the local voice listener. Check the connection between Mymio and OBS, then arm again.');
    socket.onclose=()=>release(session,'The local voice listener disconnected. Check Mymio and arm the voice command again.');
    node.port.onmessage=({data}:{data:{pcm:ArrayBuffer;at:number}})=>{
      if(current!==session||!session.ready||socket.readyState!==WebSocket.OPEN)return;
      if(context.currentTime-data.at>.8||socket.bufferedAmount>32000){
        release(session,'Live microphone audio fell behind. Arm the voice command again to capture the current moment.');
        return;
      }
      try{socket.send(data.pcm);}catch{release(session,'The local voice listener disconnected. Arm the voice command again.');}
    };
    socket.onmessage=event=>{
      if(current!==session)return;
      let result;
      try{result=JSON.parse(event.data);}catch{return;}
      if(result?.type==='error'){
        const explanation=typeof result.message==='string'?result.message:'OBS could not finish the voice capture.';
        if(result.fatal||!session.ready)release(session,explanation);
        else publish({stage:'listening',problem:explanation,message:''});
      }else if(result?.type==='ready'&&!session.ready){
        clearTimeout(session.timeout);session.ready=true;
        session.source!.connect(node).connect(context.destination);
        const message=mode==='captions'?'Listening for live captions and enabled shortcuts.':mode==='prompter'?'Following the private script.':
          mode==='highlight'?'Listening for “mark highlight”.':'Listening for “record video”.';
        publish({stage:'listening',message,problem:''});
      }else if(session.ready&&mode==='captions'&&result?.type==='shortcut'&&typeof result.message==='string'){
        publish({stage:'listening',message:result.message,problem:''});
      }else if(session.ready&&mode==='record'&&result?.type==='recording'){
        const started=result.started===true;
        const cue=readRecordingCue();
        const playback=started&&cue.sound!=='off'&&cue.volume>0?session.context:undefined;
        if(playback){
          playback.onstatechange=null;
          session.context=undefined;
        }
        release(session,'',started?'OBS is recording. Stop recording in OBS when you finish.':'OBS was already recording. Stop recording in OBS when you finish.');
        if(playback)void playRecordingCue(playback,cue);
      }else if(session.ready&&mode==='highlight'&&result?.type==='marked'){
        publish({stage:'listening',message:'Highlight marked. Still listening for the next one.',problem:''});
        window.dispatchEvent(new Event('mymio:studio:highlight-marked'));
      }else if(session.ready&&result?.type==='saving'){
        publish({stage:'saving',message:'Command heard. Saving the OBS replay…',problem:''});
      }else if(session.ready&&result?.type==='saved'){
        const replay=result.source as VideoSource|undefined;
        if(replay&&validStudioId(replay.id)&&typeof replay.name==='string'&&Number.isFinite(replay.duration)&&replay.duration>0&&replay.media_url==='/api/studio/video/sources/'+replay.id+'/media'){
          publish({stage:'listening',message:'Replay saved to Studio. Listening for the next command.',problem:'',
            recent:[replay,...state.recent.filter(item=>item.id!==replay.id)].slice(0,5)});
          window.dispatchEvent(new Event('mymio:studio:replay-saved'));
        }else publish({stage:'listening',problem:'Check Recent recordings in Studio to find the saved replay.',message:''});
      }
    };
  }catch(error){if(current===session)release(session,detail(error));}
}
