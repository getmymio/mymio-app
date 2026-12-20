'use client';
import {readWork,writeWork} from '@/lib/studio-progress';

import {useEffect,useMemo,useRef,useState} from 'react';
import {ArrowDown,ArrowUp,Lock,Play,Unlock} from 'lucide-react';
import {API,api} from '@/lib/api';
import {rangeProblem,videoTime,type VideoCut,type VideoDraft,type VideoRange,type VideoSource} from '@/lib/studio-video';
import {containsSpeech,intersects,mergeRemovalRanges,type SpeechRange} from '@/lib/studio-transcript-cuts';
import {compileParagraphs,findRetakes,paragraphs,reorderParagraphs,type Paragraph,type TakePair} from '@/lib/studio-speech-plan';

type Context={draft:VideoDraft;busy:boolean;onPreview:(range:VideoRange)=>void;protectedSpans:VideoRange[]};
export type SpeechCutter=(ranges:SpeechRange[],preview?:boolean)=>boolean;
export type SpeechSequence=(cuts:VideoCut[],message?:string)=>boolean;
const stamp=(range:VideoRange)=>videoTime(range.start,true)+'–'+videoTime(range.end,true);
const prefKey=(source:string)=>'yap:studio:speech:'+API+':'+source;

function readProtection(key:string,duration:number):VideoRange[]{
  try{
    const stored=JSON.parse(localStorage.getItem(key)??'[]');
    if(Array.isArray(stored))return mergeRemovalRanges(stored.filter(r=>r&&!rangeProblem(r,duration)));
  }catch{}
  return [];
}

export function useSpeechProtection(source:VideoSource,language:string|null){
  const key=prefKey(source.id);
  const keepKey=prefKey('keep-'+(language??'auto'));
  const [protectedSpans,setProtected]=useState(()=>readProtection(key,source.duration));
  const [keepWords,setKeep]=useState(()=>{try{return localStorage.getItem(keepKey)??'';}catch{return '';}});
  const [warning,setWarning]=useState('');
  useEffect(()=>{
    try{setKeep(localStorage.getItem(keepKey)??'');}catch{setKeep('');}
  },[keepKey]);
  function save(k:string,value:string){
    try{localStorage.setItem(k,value);setWarning('');}
    catch{setWarning('Changes are active in this window only. Browser storage is unavailable.');}
  }
  const changeSpans=(spans:VideoRange[])=>{
    const merged=mergeRemovalRanges(spans);
    setProtected(merged);save(key,JSON.stringify(merged));
  };
  const changeWords=(value:string)=>{setKeep(value);save(keepKey,value);};
  return {protectedSpans,keepWords,warning,changeSpans,changeWords};
}

export function SpeechProtection({settings,selection,duration,busy,onPreview}:{
  settings:ReturnType<typeof useSpeechProtection>;selection?:VideoRange;duration:number;busy:boolean;onPreview:(range:VideoRange)=>void;
}){
  const {protectedSpans,keepWords,warning,changeSpans,changeWords}=settings;
  const valid=selection&&!rangeProblem(selection,duration);
  const already=selection&&protectedSpans.some(r=>containsSpeech(r,selection));
  return <details className="sve-disclosure sve-speech-action">
    <summary>Protect words and moments <span>{protectedSpans.length||''}</span></summary>
    <p className="sve-field-help">Mark a range in the monitor to protect a product action or an important pause from transcript edits across all uses.</p>
    <button type="button" className="button small" disabled={busy||!valid||already} onClick={()=>{if(valid)changeSpans([...protectedSpans,selection]);}}>
      <Lock size={13}/>{already?'Already protected':valid?'Protect '+stamp(selection):'Mark a range first'}</button>
    {protectedSpans.length>0&&<ul className="sve-suggestions">{protectedSpans.map(range=><li key={range.start}>
      <button type="button" className="sve-text-button" onClick={()=>onPreview(range)}><Play size={12}/>{stamp(range)}</button>
      <button type="button" className="icon-button" disabled={busy} aria-label={'Unprotect '+stamp(range)} onClick={()=>changeSpans(protectedSpans.filter(r=>r!==range))}><Unlock size={13}/></button>
    </li>)}</ul>}
    <label className="sve-speech-field">Skip these words in automatic cleanup
      <input value={keepWords} maxLength={512} placeholder="Separate words with commas" onChange={e=>changeWords(e.target.value)}/>
    </label>
    <p className="sve-field-help">This list applies to this language on this device. Ranges belong to this recording.</p>
    {warning&&<p role="alert">{warning}</p>}
  </details>;
}

export function SpeechScope({cuts,chosen,onChange,allowAll=true}:{cuts:VideoCut[];chosen:string;onChange:(key:string)=>void;allowAll?:boolean}){
  if(cuts.length<2)return null;
  return <label className="sve-speech-field">Edit occurrence
    <select value={chosen} onChange={event=>onChange(event.target.value)}>
      {cuts.map((cut,index)=><option key={cut.key} value={cut.key}>Use {index+1} · {cut.title} ({stamp(cut)})</option>)}
      {allowAll&&<option value="">All uses in the edit</option>}
    </select></label>;
}

function TakeComparison({pair,draft,busy,onPreview,onRemoveSpeech,protectedSpans,selectedCut}:Context&{
  pair:TakePair;onRemoveSpeech:SpeechCutter;selectedCut?:string|null;
}){
  const {first,second}=pair;
  const [requested,setRequested]=useState<string|null>(null);
  const [reject,setReject]=useState<1|2|null>(null);
  const [advice,setAdvice]=useState(''),[thinking,setThinking]=useState(false);
  const current=useRef<AbortController|null>(null);
  useEffect(()=>()=>current.current?.abort(),[]);
  const cuts=draft.cuts.filter(c=>containsSpeech(c,{start:first.start,end:second.end}));
  const cut=cuts.find(c=>c.key===(requested??selectedCut))??cuts[0];
  const rejected=reject===1?first:reject===2?second:null;
  const protectedTake=(range:VideoRange)=>protectedSpans.some(r=>intersects(r,range));
  const total={start:Math.max(cut?.start??0,first.start-.35),end:Math.min(cut?.end??second.end,second.end+.35)};
  const removal=rejected?[{start:rejected.start,end:rejected.end,cutKey:cut?.key}]:[];
  async function advise(){
    if(thinking)return;
    const request=new AbortController();current.current=request;
    setThinking(true);setAdvice('');
    try{
      const value=await api<{keep:null|1|2}>('/api/studio/video/retake-advice',{method:'POST',signal:request.signal,
        body:JSON.stringify({takes:[first,second].map(({start,end,text})=>({start,end,text})),language:draft.language||'auto'})});
      if(request.signal.aborted)return;
      setAdvice(value.keep===1||value.keep===2?'Local AI prefers take '+(value.keep===1?'A':'B')+' based on the transcript. Check both recordings before cutting.':'No clear winner. Listen to both takes.');
    }catch(e){
      if(!request.signal.aborted)setAdvice(e instanceof Error?e.message:'Could not compare these takes. Listen to both recordings.');
    }finally{if(!request.signal.aborted){setThinking(false);current.current=null;}}
  }
  return <div className="sve-take-compare">
    <p className="sve-field-help">{pair.suggested?'Try take '+(pair.suggested===1?'A':'B')+' first. ':''}{pair.reason}</p>
    <SpeechScope cuts={cuts} chosen={cut?.key??''} onChange={key=>{setRequested(key);setReject(null);}} allowAll={false}/>
    {([1,2] as const).map(number=>{
      const take=number===1?first:second,label=number===1?'A':'B',locked=protectedTake(take);
      return <div className="sve-take" key={number} data-removed={reject===number}>
        <div className="sve-actions">
          <button type="button" className="sve-text-button" onClick={()=>onPreview(take)}><Play size={12}/>Take {label} · {videoTime(take.start,true)}</button>
          <button type="button" className="button small" aria-pressed={reject===number} disabled={busy||locked}
            onClick={()=>setReject(reject===number?null:number)}>{locked?'Protected':reject===number?'Restore '+label:'Remove '+label}</button>
        </div>
        <p>{take.text}</p>
      </div>;
    })}
    {!pair.conflict&&<div className="sve-actions">
      <button type="button" className="sve-text-button" disabled={busy} onClick={()=>{if(thinking){current.current?.abort();current.current=null;setThinking(false);}else void advise();}}>
        {thinking?'Stop comparison':'Compare wording with local AI'}
      </button>
    </div>}
    {advice&&<p role="status" className="sve-field-help">{advice}</p>}
    <div className="sve-actions">
      <button type="button" className="button small" onClick={()=>onPreview(total)}>Original</button>
      <button type="button" className="button small" disabled={busy||!rejected||protectedTake(rejected)} onClick={()=>onRemoveSpeech(removal,true)}>Preview join</button>
      <button type="button" className="button small primary" disabled={busy||!rejected||protectedTake(rejected)}
        onClick={()=>{if(onRemoveSpeech(removal))setReject(null);}}>Apply take edit</button>
    </div>
  </div>;
}

export function StudioRetakes(props:Context&{onRemoveSpeech:SpeechCutter;selectedCut?:string|null}){
  const [open,setOpen]=useState(false),[page,setPage]=useState(0);
  const {draft}=props;
  const pairs=useMemo(()=>open?findRetakes(draft.cues,draft.cuts,draft.windows):[],[open,draft.cues,draft.cuts,draft.windows]);
  const index=Math.min(page,Math.max(0,pairs.length-1)),pair=pairs[index];
  return <details className="sve-disclosure sve-speech-action" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Compare retakes {pairs.length>0&&<span>{pairs.length}</span>}</summary>
    {open&&(pair?<>{pairs.length>1&&<div className="sve-paging">
      <button className="button small" disabled={!index} onClick={()=>setPage(index-1)}>Previous</button><span>{index+1} / {pairs.length}</span>
      <button className="button small" disabled={index>=pairs.length-1} onClick={()=>setPage(index+1)}>Next</button>
    </div>}
    <TakeComparison key={JSON.stringify([pair,draft.language,props.selectedCut,props.protectedSpans])} {...props} pair={pair}/></>:
    <p className="sve-field-help">No neighboring repeated lines or corrections in this edit. You can still cut words directly in the transcript.</p>)}
  </details>;
}

export function StudioParagraphs({draft,source,busy,onPreview,onResequence,protectedSpans}:Context&{
  source:VideoSource;onResequence:SpeechSequence;
}){
  const [open,setOpen]=useState(false);
  const [pending,setPending]=useState<{base:Paragraph[];order:Paragraph[]}|null>(null);
  const [page,setPage]=useState(0);
  const sourceCuts=useMemo(()=>draft.cuts.length?draft.cuts:[{key:'recording-'+source.id,title:'Recording',start:0,end:source.duration}],
    [draft.cuts,source.id,source.duration]);
  const base=useMemo(()=>open?paragraphs(sourceCuts,draft.cues,protectedSpans):[],[open,sourceCuts,draft.cues,protectedSpans]);
  const key=source.id+':paragraphs:'+(draft.analysisTrack??0);
  const fingerprint=useMemo(()=>JSON.stringify(base.map(p=>[p.key,p.start,p.end,p.locked,p.title])),[base]);
  const restored=useMemo(()=>{
    if(!open)return base;
    const cached=readWork(key,{fingerprint,positions:[] as number[]},v=>v?.fingerprint===fingerprint&&Array.isArray(v.positions));
    const ids=cached.positions;
    if(ids.length!==base.length||new Set(ids).size!==base.length||ids.some(i=>!Number.isInteger(i)||!base[i]))return base;
    // A saved reorder cannot move a protected paragraph or cross its boundary.
    let group=0;
    const zone=base.map(p=>p.locked?-(++group):group);
    if(ids.some((i,index)=>zone[i]!==zone[index]))return base;
    return ids.map(i=>base[i]);
  },[base,open,fingerprint,key]);
  const order=pending?.base===base?pending.order:restored;
  const perPage=10,total=Math.ceil(order.length/perPage),active=Math.min(page,Math.max(0,total-1));
  const changed=order.some((r,i)=>base[i]!==r);
  function move(from:number,to:number){
    const reordered=reorderParagraphs(order,from,to);
    if(reordered===order)return;
    const indices=new Map(base.map((p,i)=>[p,i]));
    writeWork(key,{fingerprint,positions:reordered.map(p=>indices.get(p))});
    setPending({base,order:reordered});setPage(Math.floor(to/perPage));
  }
  return <details className="sve-disclosure sve-speech-action" onToggle={e=>{if(e.currentTarget.open)setOpen(true);}}>
    <summary>Arrange by paragraph {changed&&<span>Unapplied order</span>}</summary>
    {open&&(base.length<2?<p className="sve-field-help">This edit has no separate paragraphs yet. Split a cut or include more speech.</p>:<>
      <p className="sve-field-help">Move a passage with its picture, audio and pauses. Drag or use the arrows. Protected passages stay in place.</p>
      <ol aria-label="Passages in playback order" className="sve-suggestions sve-paragraphs">
        {order.slice(active*perPage,(active+1)*perPage).map((part,k)=>{
          const i=active*perPage+k;
          return <li key={part.key} draggable={!busy&&!part.locked}
            onDragStart={e=>e.dataTransfer.setData('application/x-yap-passage',part.key)}
            onDragOver={event=>{if(!busy&&!part.locked)event.preventDefault();}}
            onDrop={event=>{event.preventDefault();const key=event.dataTransfer.getData('application/x-yap-passage');if(!busy&&key)move(order.findIndex(row=>row.key===key),i);}}>
            <div><button type="button" className="sve-text-button" onClick={()=>onPreview(part)}><Play size={12}/>{i+1} · {videoTime(part.start,true)}</button>
              <p>{part.title}</p></div>
            {part.locked?<Lock size={15} aria-label="Protected"/>:<div className="sve-move">
              <button type="button" className="icon-button" aria-label={'Move passage '+(i+1)+' earlier'} disabled={busy||!i||order[i-1].locked} onClick={()=>move(i,i-1)}><ArrowUp size={15}/></button>
              <button type="button" className="icon-button" aria-label={'Move passage '+(i+1)+' later'} disabled={busy||i===order.length-1||order[i+1].locked} onClick={()=>move(i,i+1)}><ArrowDown size={15}/></button>
            </div>}
          </li>;
        })}
      </ol>
      {total>1&&<div className="sve-paging"><button className="button small" disabled={!active} onClick={()=>setPage(active-1)}>Previous</button><span>{active+1} / {total}</span>
        <button className="button small" disabled={active===total-1} onClick={()=>setPage(active+1)}>Next</button></div>}
      <div className="sve-actions">
        <button type="button" className="button small" disabled={!changed} onClick={()=>{writeWork(key,undefined);setPending({base,order:base})}}>Discard changes</button>
        <button type="button" className="button small primary" disabled={busy||!changed} onClick={()=>{
          if(onResequence(compileParagraphs(order,sourceCuts,()=>crypto.randomUUID()))){writeWork(key,undefined);setPending(null);}
        }}>Apply paragraph order</button>
      </div>
    </>)}
  </details>;
}
