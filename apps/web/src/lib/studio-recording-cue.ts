import {mediaUrl} from './api';

export type RecordingCue={sound:string;volume:number};
export const defaultRecordingCue:RecordingCue={sound:'builtin',volume:0.7};
const preference='mymio:studio:recording-cue:v1';
const builtin='/api/studio/obs/voice-command/cue';
const savedId=/^[a-zA-Z0-9_-]{1,80}$/;
let selected=defaultRecordingCue;
let preview:HTMLAudioElement|null=null;
let stopPlayback:(()=>void)|null=null;

export function readRecordingCue():RecordingCue{
  try{
    const value=JSON.parse(localStorage.getItem(preference)??'null');
    if(value&&typeof value.sound==='string'&&savedId.test(value.sound)&&
        typeof value.volume==='number'&&value.volume>=0&&value.volume<=1){
      selected={sound:value.sound,volume:value.volume};
    }
  }catch{/* The current tab can still use the cue if storage is unavailable. */}
  return selected;
}

export function saveRecordingCue(value:RecordingCue){
  selected=value;
  try{localStorage.setItem(preference,JSON.stringify(value));}catch{/* Keep the choice for this tab. */}
}

function soundPath(sound:string){
  return sound==='builtin'?builtin:`/api/live/sounds/${encodeURIComponent(sound)}/audio`;
}

export function stopRecordingCue(){
  stopPlayback?.();
  preview?.pause();
  preview=null;
}

export async function previewRecordingCue(cue:RecordingCue){
  stopRecordingCue();
  if(cue.sound==='off'||cue.volume===0)return;
  const audio=new Audio(mediaUrl(soundPath(cue.sound)));
  preview=audio;
  audio.volume=cue.volume;
  audio.addEventListener('ended',()=>{if(preview===audio)preview=null;},{once:true});
  await audio.play();
}

// The microphone is already released at this point. Keep its running audio
// context only long enough to play the acknowledgement at the selected level.
export async function playRecordingCue(context:AudioContext,cue:RecordingCue){
  stopRecordingCue();
  const controller=new AbortController();
  const finish=()=>{
    clearTimeout(timeout);
    controller.abort();
    if(stopPlayback===finish)stopPlayback=null;
    if(context.state!=='closed')void context.close().catch(()=>{});
  };
  const timeout=setTimeout(finish,14000);
  stopPlayback=finish;
  try{
    let response=await fetch(mediaUrl(soundPath(cue.sound)),{signal:controller.signal});
    if(!response.ok&&cue.sound!=='builtin')response=await fetch(mediaUrl(builtin),{signal:controller.signal});
    if(!response.ok)throw new Error('Recording cue unavailable.');
    const buffer=await context.decodeAudioData(await response.arrayBuffer());
    if(controller.signal.aborted)return;
    const source=context.createBufferSource();
    const gain=context.createGain();
    source.buffer=buffer;
    gain.gain.value=cue.volume;
    source.connect(gain).connect(context.destination);
    source.onended=finish;
    source.start();
  }catch{
    finish();
  }
}
