import type {Tour} from './types';

// Keep chapter boundaries on the same precision after GSAP rounds a seek.
const milliseconds=(s:number)=>Math.round(s*1000)/1000;

// One edit list for playback, direct chapter navigation and frame-accurate scrubbing.
export function guideSequence(tour:Tour) {
  let duration=0;
  const chapters=tour.steps.map(step=>{
    const start=duration;
    const words=(step.title+' '+step.instruction).trim().split(/\s+/).length;
    const seconds=milliseconds(step.storyboard?.beats.reduce((total,beat)=>total+beat.seconds,0)
      ??Math.max(7,Math.min(12,words/3)));
    duration=milliseconds(duration+seconds);
    let at=0;
    const beats=step.storyboard?.beats.map(({seconds})=>{
      const begin=at;
      at=milliseconds(at+seconds);
      return begin;
    })??[0,seconds*.24,seconds*.65];
    return {start,seconds,beats,title:step.title};
  });
  function locate(time:number) {
    const t=Math.min(duration,Math.max(0,time));
    let index=0;
    while(index+1<chapters.length&&t>=chapters[index+1].start)index++;
    const {start,seconds,beats}=chapters[index];
    const elapsed=Math.min(seconds,milliseconds(t-start));
    let beatIndex=0;
    while(beatIndex+1<beats.length&&elapsed>=beats[beatIndex+1])beatIndex++;
    const offset=elapsed-beats[beatIndex];
    const length=(beats[beatIndex+1]??seconds)-beats[beatIndex];
    return {index,beatIndex,elapsed,offset,progress:Math.min(1,elapsed/seconds),beat:elapsed===seconds?1:Math.min(1,offset/length)};
  }
  return {chapters,duration,locate};
}

export function guideTime(seconds:number) {
  const s=Math.floor(seconds);
  return Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
}
