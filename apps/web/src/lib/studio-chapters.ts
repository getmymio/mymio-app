import {captionInRange} from './studio-captions';
import type {VideoCue,VideoCut} from './studio-video';

// Custom starts follow their original cut when an editor reorders or trims the recap.
export type ChapterMark={cut:string;sourceTime:number;title:string};
export type ChapterSettings={titles:Record<string,string>;hidden:string[];marks:ChapterMark[]};
export const markKey=(m:Pick<ChapterMark,'cut'|'sourceTime'>)=>'mark:'+m.cut+':'+m.sourceTime;
export const emptyChapters=():ChapterSettings=>({titles:{},hidden:[],marks:[]});
export function readChapters(value:unknown):ChapterSettings{
  const settings=emptyChapters();
  if(!value||typeof value!=='object')return settings;
  const v=value as Partial<ChapterSettings>;
  if(v.titles&&typeof v.titles==='object')settings.titles=Object.fromEntries(Object.entries(v.titles).filter(([k,t])=>k.length<=180&&typeof t==='string').map(([k,t])=>[k,t.slice(0,110)]));
  if(Array.isArray(v.hidden))settings.hidden=v.hidden.filter(k=>typeof k==='string'&&k.length<=180);
  if(Array.isArray(v.marks))settings.marks=v.marks.filter(m=>m&&typeof m.cut==='string'&&Number.isFinite(m.sourceTime)&&typeof m.title==='string').slice(0,200);
  return settings;
}
export function chapterTime(second:number){
  const whole=Math.floor(second),s=String(whole%60).padStart(2,'0'),m=Math.floor(whole/60)%60;
  return whole>=3600?Math.floor(whole/3600)+':'+String(m).padStart(2,'0')+':'+s:String(m).padStart(2,'0')+':'+s;
}
export function chapterList(cuts:VideoCut[],options:ChapterSettings){
  let position=0;
  const entries:{key:string;second:number;title:string;custom:boolean}[]=[];
  for(const cut of cuts){
    const add=(key:string,ms:number,base:string,custom:boolean)=>{
      if(ms!==0&&options.hidden.includes(key))return;
      const title=Object.hasOwn(options.titles,key)?options.titles[key]:base;
      entries.push({key,second:Math.floor(ms/1000),title,custom});
    };
    if(position===0||Math.round((cut.end-cut.start)*1000)>=10000)add('cut:'+cut.key,position,cut.title,false);
    for(const mark of options.marks){
      if(mark.cut===cut.key&&mark.sourceTime>=cut.start&&mark.sourceTime<cut.end)
        add(markKey(mark),position+Math.round((mark.sourceTime-cut.start)*1000),mark.title,true);
    }
    position+=Math.round((cut.end-cut.start)*1000);
  }
  const selected:typeof entries=[];
  for(const entry of entries.sort((a,b)=>a.second-b.second||Number(b.custom)-Number(a.custom))){
    if(!selected.length||(entry.second-selected[selected.length-1].second>=10&&position-entry.second*1000>=10000))selected.push(entry);
  }
  const ready=selected.length>=3&&selected.every(c=>!!c.title.trim())&&position>=30000;
  return {entries:selected,ready,text:ready?selected.map(c=>chapterTime(c.second)+' '+c.title.replace(/\s+/g,' ').trim()).join('\n'):'',duration:position/1000};
}
export function availableChapterStarts(seconds:number[],duration:number){
  const boundaries=[...seconds,Math.floor(duration)];
  return boundaries.slice(1).flatMap((end,i)=>{
    const first=boundaries[i]+10,last=end-10;
    return first<=last?[{first,last}]:[];
  });
}
export function locateChapter(cuts:VideoCut[],second:number){
  let elapsed=0;
  for(const cut of cuts){
    const end=elapsed+Math.round((cut.end-cut.start)*1000);
    if(second*1000>=elapsed&&second*1000<end)return {cut:cut.key,sourceTime:Math.round((cut.start+second-elapsed/1000)*1000)/1000};
    elapsed=end;
  }
  return null;
}

function chapterQuote(text:string){
  const clean=text.replace(/\s+/g,' ').trim();
  if(clean.length<=72)return clean;
  const clipped=clean.slice(0,72).replace(/\s+\S*$/u,'');
  return (clipped||clean.slice(0,72)).trimEnd()+'…';
}

/** Follow the order of the finished edit. Preserve named cuts and manual chapter choices. */
export function suggestChapters(cuts:VideoCut[],cues:VideoCue[],settings:ChapterSettings){
  let elapsed=0;
  const lines=cuts.flatMap(cut=>{
    const offset=elapsed;
    elapsed+=Math.round((cut.end-cut.start)*1000)/1000;
    return cues.map(cue=>captionInRange(cue,cut)).flatMap(line=>line?
      [{second:offset+line.start-cut.start,text:chapterQuote(line.text)}]:[]);
  }).filter(line=>line.text.split(/\s+/u).length>=2);
  const plan:ChapterSettings={...settings,marks:[...settings.marks],titles:{...settings.titles}};
  let chapters=chapterList(cuts,plan);
  if(chapters.duration<30)return null;
  const target=Math.min(12,Math.max(3,Math.ceil(chapters.duration/90)));
  let added=0,renamed=0;
  while(chapters.entries.length<target&&plan.marks.length<200){
    const gap=availableChapterStarts(chapters.entries.map(c=>c.second),chapters.duration)
      .sort((a,b)=>(b.last-b.first)-(a.last-a.first))[0];
    if(!gap)break;
    const capacity=Math.floor((gap.last-gap.first)/10)+1;
    const inThisGap=Math.min(capacity,target-chapters.entries.length);
    const latest=gap.last-(inThisGap-1)*10;
    const center=Math.min(latest,gap.first-10+(gap.last-gap.first+20)/(inThisGap+1));
    // Use the nearest phrase within this part of the edit. Otherwise split the space evenly.
    const candidates=lines.map(line=>Math.round(line.second))
      .filter(second=>second>=gap.first&&second<=latest&&Math.abs(second-center)<=20);
    const second=candidates.sort((a,b)=>Math.abs(a-center)-Math.abs(b-center))[0]??Math.round(center);
    const anchor=locateChapter(cuts,second);
    if(!anchor||plan.marks.some(mark=>markKey(mark)===markKey(anchor)))break;
    plan.marks.push({...anchor,title:''});
    chapters=chapterList(cuts,plan);
    added++;
  }
  const displayTitles=new Set(chapters.entries.map(entry=>entry.title.trim()));
  for(const [index,entry] of chapters.entries.entries()){
    if(Object.hasOwn(plan.titles,entry.key)||(entry.title&&!/^cut \d+$|^full replay$/i.test(entry.title)))continue;
    const end=chapters.entries[index+1]?.second??chapters.duration;
    const quote=lines.find(line=>line.second>=entry.second-.5&&line.second<end&&!displayTitles.has(line.text))?.text;
    if(entry.title===quote)continue;
    plan.titles[entry.key]=quote||entry.title||'Part '+(index+1);
    displayTitles.add(plan.titles[entry.key]);
    renamed++;
  }
  return added||renamed?{settings:plan,added,renamed}:null;
}
