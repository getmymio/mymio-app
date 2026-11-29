import type {VideoCue,VideoRange,VideoWord} from './studio-video';

const overlaps=(a:VideoRange,b:VideoRange)=>a.start<b.end&&b.start<a.end;
const contains=(outer:VideoRange,inner:VideoRange)=>outer.start<=inner.start&&outer.end>=inner.end;

export function timedWords(cue:VideoCue):VideoWord[]|undefined{
  if(cue.editedFrom!==undefined||!Array.isArray(cue.words)||!cue.words.length)return;
  const valid=cue.words.every((w,i)=>w&&typeof w.text==='string'&&Number.isFinite(w.start)&&Number.isFinite(w.end)&&
    w.start>=cue.start&&w.end<=cue.end&&w.start<w.end&&(i===0||w.start>=cue.words![i-1].start));
  if(valid&&cue.words.map(w=>w.text).join('').trim()===cue.text.trim())return cue.words;
}

// Keep the same midpoint convention as the SRT compositor for a cut inside a word.
export function captionInRange(cue:VideoCue,range:VideoRange):VideoCue|null{
  if(!overlaps(cue,range))return null;
  if(contains(range,cue))return cue;
  const words=timedWords(cue)?.filter(w=>{
    const middle=(w.start+w.end)/2;
    return range.start<=middle&&middle<range.end;
  }).map(w=>({...w,start:Math.max(w.start,range.start),end:Math.min(w.end,range.end)}));
  if(!words?.length)return null;
  return {start:words[0].start,end:Math.max(...words.map(w=>w.end)),text:words.map(w=>w.text).join('').trim(),words};
}

export function captionCorrection(cue:VideoCue,text:string|null):VideoCue{
  const {editedFrom,savedBeforeWordTiming,...original}=cue;
  if(text===null||text===editedFrom)return {...original,text:editedFrom??cue.text};
  if(text===cue.text)return cue;
  return {...original,text,editedFrom:editedFrom??cue.text};
}

// Replacing only the recognized part of a window must keep editorial corrections
// and both unprocessed edges, even when the next pass groups the words differently.
export function mergeCaptions(previous:VideoCue[],incoming:VideoCue[],window:VideoRange):VideoCue[]{
  const kept:VideoCue[]=[], protectedRanges:VideoRange[]=[];
  for(const cue of previous){
    if(!overlaps(cue,window)){kept.push(cue);continue;}
    const matching=cue.savedBeforeWordTiming&&incoming.some(c=>
      c.start===cue.start&&c.end===cue.end&&c.text.trim()===cue.text.trim());
    if(cue.editedFrom!==undefined||(cue.savedBeforeWordTiming&&!matching)||(!contains(window,cue)&&!timedWords(cue))){
      kept.push(cue);protectedRanges.push(cue);continue;
    }
    if(cue.start<window.start){
      const before=captionInRange(cue,{start:cue.start,end:window.start});
      if(before)kept.push(before);
    }
    if(cue.end>window.end){
      const after=captionInRange(cue,{start:window.end,end:cue.end});
      if(after)kept.push(after);
    }
  }
  protectedRanges.sort((a,b)=>a.start-b.start);
  for(const cue of incoming){
    let start=cue.start;
    for(const block of protectedRanges){
      if(block.end<=start)continue;
      if(block.start>=cue.end)break;
      if(start<block.start){
        const part=captionInRange(cue,{start,end:block.start});
        if(part)kept.push(part);
      }
      start=Math.max(start,block.end);
      if(start>=cue.end)break;
    }
    if(start<cue.end){
      const part=captionInRange(cue,{start,end:cue.end});
      if(part)kept.push(part);
    }
  }
  return kept.sort((a,b)=>a.start-b.start||a.end-b.end);
}

export function partlyCutUntimed(cue:VideoCue,cuts:VideoRange[]){
  return !timedWords(cue)&&cuts.some(cut=>overlaps(cue,cut)&&!contains(cut,cue));
}

export function exportCaption(cue:VideoCue,cuts:VideoRange[]):VideoWord & {words?:VideoWord[];whole_line_only?:boolean}{
  const {start,end,text}=cue,words=timedWords(cue);
  return {start,end,text,...(words?{words}:partlyCutUntimed(cue,cuts)?{whole_line_only:true}:{})};
}
