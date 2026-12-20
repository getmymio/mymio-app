import type {VideoCue,VideoCut,VideoRange} from './studio-video';
import {captionInRange} from './studio-captions';
import {containsSpeech,cuttableWords,intersects,wordEvidence,type SpeechRange} from './studio-transcript-cuts';

export type Passage=VideoRange & {text:string};
export type TakePair={first:Passage;second:Passage;conflict:boolean;reason:string;suggested:1|2|null};
type Piece=Passage & {confidence?:number};

const tokens=(s:string)=>s.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu)??[];
const correction=/^(?:sorry|rather|actually|i mean|correction|przepraszam|znaczy|właściwie|poprawka|przepraszam bardzo|to znaczy|entschuldigung|ich meine|pardon|je veux dire|scusa|volevo dire|perdón|quiero decir|förlåt|jag menar)\b/iu;
const sensitive=new Set([
  'not never no without cannot don won must can only true false yes Monday Tuesday Wednesday Thursday Friday Saturday Sunday',
  'nie nigdy bez tak albo tylko poniedziałek wtorek środa środę czwartek piątek sobota sobotę niedziela niedzielę',
  'nicht nie ohne nein kein keine nur ne pas jamais sans non oui jamais nunca sin sólo solo mai senza inte nej aldrig utan',
].join(' ').toLowerCase().split(' '));

function chunks(cue:VideoCue):Piece[]{
  const words=cuttableWords(cue);
  if(!words.length)return [{start:cue.start,end:cue.end,text:cue.editedFrom??cue.text}];
  const output:Piece[]=[];
  let first=0;
  for(let i=0;i<words.length;i++){
    const next=words[i+1];
    if(next&&!/[?!….]$/.test(words[i].text.trim())&&next.start-words[i].end<.35&&!correction.test(next.text.trim()))continue;
    const group=words.slice(first,i+1);
    const text=group.map(w=>w.text).join('').trim();
    const values=group.map(w=>wordEvidence(cue,w)?.confidence).filter((n):n is number=>typeof n==='number'&&n>=0&&n<=1);
    const confidence=values.length===group.length?values.reduce((a,b)=>a+b,0)/group.length:undefined;
    output.push({start:words[first].start,end:words[i].end,text,confidence});
    first=i+1;
  }
  return output;
}

function compare(first:Piece,second:Piece):TakePair|null{
  if(first.end>second.start||second.start-first.end>8||first.end-first.start>30||second.end-second.start>30||
      first.end-first.start<.1||second.end-second.start<.1)return null;
  const left=tokens(first.text),right=tokens(second.text);
  if(Math.min(left.length,right.length)<2)return null;
  const explicit=correction.test(second.text);
  const one=new Set(left),two=new Set(right),matches=Array.from(one).filter(token=>two.has(token)).length;
  const prefix=left.every((token,i)=>right[i]===token);
  const equal=prefix&&left.length===right.length;
  const near=matches>=3&&matches/Math.max(one.size,two.size)>=.65;
  if(!explicit&&!near&&!prefix)return null;
  const protectedTokens=(list:string[])=>list.filter(t=>sensitive.has(t)||/\d/.test(t)).join(' ');
  const restarted=prefix&&!equal&&!/[.!?]$/.test(first.text.trim());
  const numbers=(t:string)=>(t.match(/[+-]?\d+(?:[.,]\d+)*%?/g)??[]).join(' ');
  const conflict=explicit||protectedTokens(left)!==protectedTokens(right)||numbers(first.text)!==numbers(second.text)||(!equal&&!restarted);
  if(conflict)return {first,second,conflict:true,suggested:null,
    reason:explicit?'Possible correction. Check the facts on screen and keep any words needed to complete the sentence.':'Wording differs. Check names, numbers and meaning before removing a take.'};
  if(restarted)return {first,second,conflict:false,suggested:2,reason:'The second take completes a possible false start.'};
  if(first.confidence!==undefined&&second.confidence!==undefined&&Math.abs(first.confidence-second.confidence)>.1)
    return {first,second,conflict:false,suggested:first.confidence>second.confidence?1:2,
      reason:'Same wording. One take had clearer speech recognition. Compare the sound before choosing.'};
  return {first,second,conflict:false,suggested:null,reason:'Repeated wording. Keep both if the repetition was intentional.'};
}

/** A candidate only exists if both complete passages belong to the same edit occurrence. */
export function findRetakes(cues:VideoCue[],cuts:VideoCut[],windows:VideoRange[]):TakePair[]{
  const pairs:TakePair[]=[];
  const parts=cues.flatMap(chunks);
  for(let i=1;i<parts.length;i++){
    const pair=compare(parts[i-1],parts[i]);
    if(!pair)continue;
    const span={start:pair.first.start,end:pair.second.end};
    if(windows.length&&!windows.some(w=>containsSpeech(w,span)))continue;
    if(cuts.length&&!cuts.some(cut=>containsSpeech(cut,span)))continue;
    pairs.push(pair);
  }
  return pairs;
}

export function keepWordList(value:string){
  return new Set(tokens(value));
}

/** Reordering one unit must preserve the original silences and all untouched footage. */
export type Paragraph=VideoCut & {origin:string;locked:boolean};
export function paragraphs(cuts:VideoCut[],cues:VideoCue[],protectedSpans:VideoRange[]):Paragraph[]{
  return cuts.flatMap(cut=>{
    const rows=cues.map(cue=>captionInRange(cue,cut)).filter((cue):cue is VideoCue=>!!cue);
    const parts:Paragraph[]=[];
    let start=cut.start,text='';
    for(let i=0;i<rows.length;i++){
      const row=rows[i],next=rows[i+1];
      text+=(text?' ':'')+row.text;
      if(!next)break;
      const gap=next.start-row.end;
      if(gap<.08||(!/[.?!…]$/.test(row.text.trim())&&gap<.5&&text.length<150))continue;
      const end=Math.round(500*(next.start+row.end))/1000;
      if(end-start<.1||cut.end-end<.1)continue;
      parts.push({key:cut.key+'@'+parts.length,origin:cut.key,start,end,title:text,locked:protectedSpans.some(r=>intersects(r,{start,end}))});
      start=end;text='';
    }
    parts.push({key:cut.key+'@'+parts.length,origin:cut.key,start,end:cut.end,title:text||cut.title,locked:protectedSpans.some(r=>intersects(r,{start,end:cut.end}))});
    return parts;
  });
}

export function reorderParagraphs(parts:Paragraph[],from:number,to:number){
  if(from===to||!parts[from]||!parts[to]||parts.slice(Math.min(from,to),Math.max(from,to)+1).some(p=>p.locked))return parts;
  const next=parts.slice();
  next.splice(to,0,...next.splice(from,1));
  return next;
}

export function compileParagraphs(parts:Paragraph[],cuts:VideoCut[],newKey:()=>string){
  const output:VideoCut[]=[],seen=new Set<string>();
  let previous:string|undefined;
  for(const item of parts){
    const last=output[output.length-1];
    if(last&&item.origin===previous&&last.end===item.start){
      last.end=item.end;
      last.title=(last.title+' '+item.title).slice(0,110);
    }else{
      output.push({key:seen.has(item.origin)?newKey():item.origin,start:item.start,end:item.end,title:item.title.slice(0,110)});
    }
    const row=output[output.length-1],original=cuts.find(c=>c.key===item.origin);
    if(original?.roomTone)row.roomTone=original.roomTone;
    if(original&&original.start===row.start&&original.end===row.end)row.title=original.title;
    previous=item.origin;seen.add(item.origin);
  }
  return output;
}

export function scopeSpeech<T extends VideoRange>(range:T,cuts:VideoCut[],selected:string|null,allUses=false):T&SpeechRange{
  if(allUses||!cuts.length){
    const result:T&SpeechRange={...range};
    delete result.cutKey;
    return result;
  }
  const matches=cuts.filter(cut=>containsSpeech(cut,range));
  const cut=matches.find(c=>c.key===selected)??matches[0];
  // Never turn a stale target into a global edit.
  return {...range,cutKey:cut?.key??'missing-occurrence'};
}
