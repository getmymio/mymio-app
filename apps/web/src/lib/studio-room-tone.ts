import type {VideoCut,VideoDraft,VideoRange} from './studio-video';
import {containsSpeech,intersects,type SpeechRange} from './studio-transcript-cuts';

export type RoomToneEdit=VideoRange & {track:number};
export type TonePatch=VideoRange & {cut:number};
const minLength=.001;

export function readRoomTone(edits:unknown):RoomToneEdit[]{
  if(!Array.isArray(edits))return [];
  return edits.filter(e=>e&&Number.isFinite(e.start)&&e.start>=0&&Number.isFinite(e.end)&&e.end-e.start>=minLength-.000001&&
    e.end-e.start<=4.000001&&Number.isSafeInteger(e.track)&&e.track>=0).slice(0,128);
}

export function tonePatches(draft:Pick<VideoDraft,'cuts'|'episode'|'exportTrack'>):TonePatch[]{
  if(draft.episode)return [];
  const track=draft.exportTrack??0;
  return draft.cuts.flatMap((clip,cut)=>readRoomTone(clip.roomTone)
    .filter(e=>e.track===track&&intersects(clip,e))
    .map(e=>({cut,start:Math.max(e.start,clip.start),end:Math.min(e.end,clip.end)}))
    .filter(e=>e.end-e.start>=minLength-.000001));
}

export function applyRoomTone(cuts:VideoCut[],range:SpeechRange,track:number):VideoCut[]{
  if(range.end-range.start<.04||range.end-range.start>4)return cuts;
  const selected=cuts.filter(c=>(!range.cutKey||c.key===range.cutKey)&&containsSpeech(c,range));
  if(!selected.length||selected.some(c=>c.roomTone?.some(t=>t.track===track&&intersects(t,range))))return cuts;
  return cuts.map(clip=>!selected.includes(clip)?clip:{...clip,
    roomTone:[...(clip.roomTone??[]),{start:range.start,end:range.end,track}].sort((a,b)=>a.start-b.start)});
}

export function restoreRoomTone(cuts:VideoCut[],cut:number,patch:VideoRange,track:number):VideoCut[]{
  return cuts.map((clip,index)=>{
    if(index!==cut)return clip;
    const {roomTone,...original}=clip;
    const keep=roomTone?.filter(t=>t.track!==track||!intersects(t,patch));
    return keep?.length?{...original,roomTone:keep}:original;
  });
}
