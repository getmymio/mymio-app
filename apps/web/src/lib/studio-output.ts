import {API,type Synthesis,type Timeline} from './api';

export const STUDIO_OUTPUT_KEY=`mymio:studio-output:v1:${API}`;
export const durableOutputKey=(id:string)=>STUDIO_OUTPUT_KEY+':take:'+id;
type SavedOutput={version:1;fingerprint:string;kind:'clip'|'timeline';output:Synthesis|Timeline};

/** Compare settings by value, including nested delivery and generation choices. */
export function studioFingerprint(value:unknown):string{
  return JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))):item);
}

/** Store file references only. Completed audio continues to live in Heart. */
export function saveStudioOutput(fingerprint:string,kind:SavedOutput['kind'],output:Synthesis|Timeline):boolean{
  const value=JSON.stringify({version:1,fingerprint,kind,output});
  if(value.length>750_000||fingerprint.length>200_000||!/^[-\w]{1,128}$/.test(output.id))return false;
  try{
    sessionStorage.setItem(STUDIO_OUTPUT_KEY,value);
    if(typeof localStorage!=='undefined')localStorage.setItem(durableOutputKey(output.id),value);
    return true;
  }catch{return false;}
}

export function readStudioOutput(id?:string):SavedOutput|null{
  try{
    if(id!==undefined&&!/^[-\w]{1,128}$/.test(id))return null;
    let raw=sessionStorage.getItem(STUDIO_OUTPUT_KEY);
    if(id&&(!raw||raw.length<=750_000&&JSON.parse(raw)?.output?.id!==id))raw=localStorage.getItem(durableOutputKey(id));
    if(!raw||raw.length>750_000)return null;
    const item=JSON.parse(raw) as SavedOutput;
    if(item.version!==1||!['clip','timeline'].includes(item.kind)||typeof item.fingerprint!=='string'||item.fingerprint.length>200_000)return null;
    const output=item.output;
    // Never fetch an arbitrary URL supplied through browser storage.
    if(!output||typeof output.id!=='string'||(id&&output.id!==id)||!/^[-\w]{1,128}$/.test(output.id)||output.audio_url!==`/api/audio/${output.id}.wav`)return null;
    if(!Number.isFinite(output.duration)||output.duration<=0||output.duration>86400||!Number.isInteger(output.sample_rate)||output.sample_rate<8000||output.sample_rate>192000)return null;
    if(item.kind==='timeline'){
      const timeline=output as Timeline;
      if(!Array.isArray(timeline.blocks)||timeline.blocks.length>100||timeline.srt_url!==`/api/audio/${output.id}.srt`||timeline.vtt_url!==`/api/audio/${output.id}.vtt`)return null;
      if(timeline.blocks.some(block=>!block||typeof block.id!=='string'||typeof block.text!=='string'||block.text.length>20000||!Number.isFinite(block.start)||!Number.isFinite(block.end)||block.start<0||block.end<block.start||block.end>output.duration+.1))return null;
    }
    return item;
  }catch{return null;}
}
