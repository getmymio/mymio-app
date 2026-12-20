import type {VideoCue,VideoCut,VideoRange,VideoWord} from './studio-video';

export type SpeechRange=VideoRange & {cutKey?:string};
export const intersects=(a:VideoRange,b:VideoRange)=>a.start<b.end&&a.end>b.start;
export function containsSpeech(cut:VideoRange,range:VideoRange){
  return cut.start<=range.start+.0001&&cut.end>=range.end-.0001;
}

/** Timing belongs to the media transcript, even after display text was corrected. */
export function cuttableWords(cue:VideoCue):VideoWord[]{
  return (Array.isArray(cue.words)?cue.words:[]).filter(word=>word&&typeof word.text==='string'&&Number.isFinite(word.start)&&Number.isFinite(word.end)&&
    word.start>=cue.start-.001&&word.end<=cue.end+.001&&word.end>word.start&&word.text.trim());
}

export function mergeRemovalRanges(ranges:VideoRange[]):VideoRange[]{
  const merged:VideoRange[]=[];
  for(const range of ranges.filter(r=>Number.isFinite(r.start)&&Number.isFinite(r.end)&&r.start>=0&&r.end>r.start).sort((a,b)=>a.start-b.start)){
    const last=merged.at(-1);
    if(last&&range.start<=last.end+.0001)last.end=Math.max(last.end,range.end);
    else merged.push({start:range.start,end:range.end});
  }
  return merged;
}

/** Occurrences stay independent. An unscoped range explicitly means every use. */
function subtractions(cuts:VideoCut[],ranges:SpeechRange[],newKey:()=>string){
  return cuts.map(cut=>{
    const remove=mergeRemovalRanges(ranges.filter(r=>!r.cutKey||r.cutKey===cut.key));
    let position=cut.start;
    const kept:VideoRange[]=[];
    for(const range of remove){
      if(range.end<=position)continue;
      if(range.start>=cut.end)break;
      if(range.start>position)kept.push({start:position,end:range.start});
      position=Math.max(position,range.end);
    }
    if(position<cut.end)kept.push({start:position,end:cut.end});
    const pieces=kept.map((range,index)=>range.start===cut.start&&range.end===cut.end?cut:{...cut,...range,key:index?newKey():cut.key});
    return {pieces,remove:remove.filter(range=>intersects(cut,range))};
  });
}

export function rippleTranscriptCuts(cuts:VideoCut[],ranges:SpeechRange[],newKey:()=>string):VideoCut[]{
  return subtractions(cuts,ranges,newKey).flatMap(item=>item.pieces);
}

/** Project the actual edit into its output clock, then audition only the joins. */
export function speechPreviewRanges(cuts:VideoCut[],ranges:SpeechRange[]):VideoRange[]{
  const joins:VideoRange[]=[],timeline:{at:number;cut:VideoCut}[]=[];
  let at=0;
  for(const {pieces,remove} of subtractions(cuts,ranges,()=>'')){
    for(const hole of remove){
      const join=at+pieces.reduce((sum,p)=>sum+(p.end<=hole.start?p.end-p.start:0),0);
      joins.push({start:Math.max(0,join-.85),end:join+1.15});
    }
    for(const cut of pieces){
      timeline.push({cut,at});at+=cut.end-cut.start;
    }
  }
  return mergeRemovalRanges(joins).flatMap(window=>timeline.map(({at,cut})=>({
    start:Math.max(cut.start,cut.start+window.start-at),
    end:Math.min(cut.end,cut.start+window.end-at),
  })).filter(cut=>cut.end-cut.start>=.1));
}

export function removedTime(cuts:VideoCut[],ranges:SpeechRange[]){
  const seconds=(items:VideoRange[])=>items.reduce((s,r)=>s+r.end-r.start,0);
  return cuts.length?seconds(cuts)-seconds(rippleTranscriptCuts(cuts,ranges,()=>'')):seconds(mergeRemovalRanges(ranges));
}

type Evidence=VideoRange & {confidence:number|null;before:number|null;after:number|null;gapPeak?:number|null;gapStart?:number;possibleSpeech?:string};
export function wordEvidence(cue:VideoCue,word:VideoWord){
  const extra=(cue as VideoCue & {speechEvidence?:Evidence[]}).speechEvidence;
  return Array.isArray(extra)?extra.find(x=>x?.start===word.start&&x.end===word.end):undefined;
}

const hesitations:Record<string,RegExp>={
  en:/^(u+h+|u+m+|e+r+m+|u+h+m+)$/u,
  pl:/^(e{2,}|y{2,}|e+m+|y+m+)$/u,
  de:/^(ä+h+m*|e+h+m+)$/u,
  fr:/^(e+u+h+|h+e+u+)$/u,
  it:/^(e+h+|e+h+m+|u+h+m*)$/u,
  sv:/^(ö+h+|e+h+m*|u+h+m*)$/u,
  es:/^(e+h+|e+m+|u+h+m*)$/u,
};
const neutral=/^(u+h+|u+m+|e+h+m+|e+r+m+)$/u;
export type CleanupSuggestion=SpeechRange & {id:string;kind:'filler'|'pause';label:string;context:VideoRange;check:string;clear:boolean};

const quiet=(value?:number|null)=>typeof value==='number'&&Number.isFinite(value)&&value<=-40;
const likely=(value?:number|null)=>typeof value==='number'&&value>=.83&&value<=1;

export function transcriptCleanup(cues:VideoCue[],windows:VideoRange[],language:string|null,cuts:VideoRange[],seconds:number){
  const filler=hesitations[(language??'').split('-')[0]]??neutral;
  const analyzed=mergeRemovalRanges(windows);
  const spoken:VideoRange[]=[];
  const suggestions:CleanupSuggestion[]=[];
  const evidence=new Map<number,Evidence>();
  const partOfEdit=(start:number,end:number)=>cuts.some(cut=>containsSpeech(cut,{start,end}));
  function suggest(start:number,end:number,kind:CleanupSuggestion['kind'],label:string,clear=false,check='Listen first'){
    if(end-start<.1||!partOfEdit(start,end))return;
    const window=analyzed.find(r=>r.start<=start+.001&&r.end>=end-.001);
    if(!window)return;
    suggestions.push({id:`${kind}-${start}-${end}`,start,end,kind,label,clear,check,
      context:{start:Math.max(window.start,start-.7),end:Math.min(window.end,end+.7)}});
  }
  for(const cue of cues){
    const words=cuttableWords(cue);
    spoken.push(...(words.length?words:[cue]));
    for(const word of words){
      const info=wordEvidence(cue,word);
      if(info)evidence.set(word.start,info);
      const token=word.text.toLocaleLowerCase().normalize('NFC').replace(/^[,.\s!?…]+|[,.\s!?…]+$/gu,'');
      if(filler.test(token)&&word.end-word.start<1.4){
        const clear=cue.editedFrom===undefined&&likely(info?.confidence)&&quiet(info?.before)&&quiet(info?.after);
        suggest(word.start,word.end,'filler',word.text.trim(),clear,clear?'Quiet edges':info?'Check nearby words':'Listen first');
      }
    }
  }
  const coverage=mergeRemovalRanges(spoken);
  for(let index=1;index<coverage.length;index++){
    const start=coverage[index-1].end,end=coverage[index].start;
    if(end-start>=seconds){
      const info=evidence.get(end),measured=info?.gapStart===start&&typeof info.gapPeak==='number';
      const silent=measured&&quiet(info?.gapPeak);
      const heard=measured&&typeof info?.possibleSpeech==='string'&&info.possibleSpeech;
      const clear=!heard&&silent&&end-start<=2.5&&likely(info?.confidence);
      suggest(start+.14,end-.14,'pause',`${(end-start).toFixed(1)} s gap`,clear,
        clear?'Quiet gap':heard?'Possible speech · “'+heard+'”':!measured?'Listen first':!silent?'Sound in gap':'Check timing');
    }
  }
  for(const item of suggestions){
    if(item.kind==='filler'&&coverage.some(s=>intersects(s,item)&&(s.start<item.start||s.end>item.end))){
      item.clear=false;item.check='Check nearby words';
    }
  }
  return suggestions.sort((a,b)=>a.start-b.start||a.end-b.end);
}
