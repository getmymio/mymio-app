'use client';
import {useImperativeHandle,useMemo,useRef,useState,type ReactNode,type Ref} from 'react';
import {AudioLines,ListVideo,Pencil,Play,Plus,Search} from 'lucide-react';
import {parseVideoTime,rangeProblem,speechCuts,videoTime,type VideoCue,type VideoDraft,type VideoRange,type VideoSource} from '@/lib/studio-video';
import {partlyCutUntimed} from '@/lib/studio-captions';
import {StudioCaptionDialog} from './studio-caption-dialog';
import './studio-transcript-review.css';

export type ProposedRange=VideoRange & {title?:string};
export type EditAssistantRenderer=(cues:VideoCue[],add:(ranges:ProposedRange[])=>boolean,language?:string)=>ReactNode;
type Props={source:VideoSource;draft:VideoDraft;busy:boolean;onAnalyze:(range:VideoRange,language:string|null)=>void;onAdd:(ranges:ProposedRange[])=>boolean;onPreview:(range:VideoRange)=>void;onCaption:(cue:VideoCue,text:string|null)=>void;renderEditAssistant?:EditAssistantRenderer};
export type TranscriptReview={reviewCaptions:()=>void};
const languages=[['','Detect automatically'],['en','English'],['pl','Polish'],['de','German'],['fr','French'],['it','Italian'],['sv','Swedish'],['es','Spanish']];

function nextPass(windows:VideoRange[],duration:number){
  let start=0;
  const end=Math.floor(duration*1000)/1000;
  for(const finished of windows){
    if(finished.start-start>=.1)return {start,end:Math.min(start+600,finished.start)};
    start=Math.max(start,finished.end);
  }
  return end-start>=.1?{start,end:Math.min(start+600,end)}:null;
}
export function StudioVideoTranscript({source,draft,busy,onAnalyze,onAdd,onPreview,onCaption,renderEditAssistant,reviewRef}:Props&{reviewRef?:Ref<TranscriptReview>}){
  const next=nextPass(draft.windows,source.duration);
  const automatic=next??{start:0,end:Math.min(600,Math.floor(source.duration*1000)/1000)};
  const [language,setLanguage]=useState(''),[custom,setCustom]=useState<{from:string;to:string}|null>(null);
  const from=custom?.from??videoTime(automatic.start,true),to=custom?.to??videoTime(automatic.end,true);
  const [filter,setFilter]=useState(''),[page,setPage]=useState(0),[editing,setEditing]=useState<VideoCue|null>(null),[affectedOnly,setAffectedOnly]=useState(false);
  const [feedback,setFeedback]=useState('');
  const disclosure=useRef<HTMLDetailsElement>(null);
  const affected=useMemo(()=>new Set(draft.cues.filter(c=>c.text.trim()&&partlyCutUntimed(c,draft.cuts))),[draft.cues,draft.cuts]);
  const onlyAffected=affectedOnly&&affected.size>0;
  useImperativeHandle(reviewRef,()=>({reviewCaptions(){
    setAffectedOnly(true);setPage(0);setFilter('');
    if(disclosure.current){
      disclosure.current.open=true;
      disclosure.current.scrollIntoView({block:'center'});
      disclosure.current.querySelector('summary')?.focus({preventScroll:true});
    }
  }}),[]);
  const visible=useMemo(()=>{
    const query=filter.trim().toLocaleLowerCase();
    return draft.cues.map((cue,index)=>({cue,index})).filter(({cue})=>(!onlyAffected||affected.has(cue))&&(!query||cue.text.toLocaleLowerCase().includes(query)));
  },[draft.cues,filter,onlyAffected,affected]);
  const pages=Math.max(1,Math.ceil(visible.length/30)),shownPage=Math.min(pages-1,page);
  const range={start:parseVideoTime(from),end:parseVideoTime(to)};
  const rangeError=rangeProblem(range,source.duration)||(range.end-range.start>600?'Choose up to ten minutes per analysis.':'');
  const analyzed=draft.windows.length>0||draft.cues.length>0;
  const editingIndex=editing?draft.cues.indexOf(editing):-1;
  const track=source.audio_tracks?.find(t=>t.index===(draft.analysisTrack??0));
  const recognized=languages.find(([id])=>id===draft.language)?.[1]??draft.language?.toUpperCase();
  return <section className="sve-transcript" aria-labelledby="sve-transcript-heading">
    <div className="sve-panel-head"><h3 id="sve-transcript-heading" tabIndex={-1}><AudioLines size={17}/>Edit with speech</h3>
      {(recognized||(source.audio_tracks?.length??0)>1)&&<span>{[recognized,track&&(source.audio_tracks?.length??0)>1&&(track.title||'Track '+(track.index+1))].filter(Boolean).join(' · ')}</span>}</div>
    <div className="sve-transcript-body">
      {!source.has_audio?<p className="sve-muted">This recording has no audio track. Mark ranges in the source monitor to cut the picture.</p>:<>
        <div className="sve-analyze-top"><p>{!analyzed?'Get a timed transcript and find moments worth clipping with local speech recognition.':!next?'Analysis covers the whole recording. Review the transcript below, or run the selected range again.':custom?'Analyze the selected range or build a cut from the transcript.':'The next unanalyzed section is selected. You can already build a cut from the transcript.'}</p>
          <button className={'button'+(analyzed?'':' primary')} onClick={()=>onAnalyze(range,language||null)} disabled={busy||!!rangeError||editingIndex!==-1}><AudioLines size={15}/>{analyzed&&!next?'Analyze speech again':'Analyze speech'}</button>
        </div>
        {rangeError&&<p className="sve-warning" role="status">{rangeError} Open the range settings below to adjust it.</p>}
        <details className="sve-analysis-options"><summary>Analysis range and language <span>{rangeError?'Check range':videoTime(range.start,true)+'–'+videoTime(range.end,true)}</span></summary>
          <div className="sve-analysis-fields">
            <label>Analyze from<input aria-label="Analyze from" aria-invalid={!!rangeError} value={from} onChange={e=>setCustom({from:e.target.value,to})}/></label>
            <label>Analyze until<input aria-label="Analyze until" aria-invalid={!!rangeError} value={to} onChange={e=>setCustom({from,to:e.target.value})}/></label>
            <label>Spoken language<select aria-label="Spoken language" value={language} onChange={e=>setLanguage(e.target.value)}>{languages.map(([id,n])=><option key={id} value={id}>{n}</option>)}</select></label>
          </div>
          <p className="sve-field-help">Analyze up to ten minutes at a time.{analyzed?' Existing caption corrections are kept.':''}</p>
          {custom&&<button className="sve-text-button" onClick={()=>setCustom(null)}>Use suggested range</button>}
        </details>
        {analyzed&&<>
          {draft.windows.length>0&&<p className="sve-field-help">Analyzed {draft.windows.map(w=>videoTime(w.start)+'–'+videoTime(w.end)).join(', ')}.</p>}
          {!draft.cues.length&&<p className="sve-muted">No speech was recognized here. Choose another section or cut using the monitor.</p>}
          {draft.cues.length>0&&<>
            {renderEditAssistant&&<div className="sve-brief" key={source.id}>{renderEditAssistant(draft.cues,onAdd,draft.language??undefined)}</div>}
            {draft.suggestions.length>0&&<details className="sve-disclosure" open={undefined}><summary>Suggested highlights <span>{draft.suggestions.length}</span></summary><ul className="sve-suggestions">
              {draft.suggestions.map((s,i)=><li key={s.start+':'+i}><div><strong>{s.title}</strong><small>{videoTime(s.start)}–{videoTime(s.end)} · {s.reason}</small></div><button className="icon-button" aria-label={'Preview '+s.title} title="Preview" onClick={()=>onPreview(s)}><Play size={14}/></button><button className="button" aria-label={'Add '+s.title+' to edit'} onClick={()=>onAdd([s])}><Plus size={14}/>Add</button></li>)}
            </ul></details>}
            <details className="sve-disclosure" ref={disclosure}><summary>Transcript and captions <span>{draft.cues.length} {draft.cues.length===1?'line':'lines'}</span></summary>
              <div className="sve-transcript-tools"><label className="sve-search"><Search size={14}/><input aria-label="Search transcript" placeholder="Find a word or phrase" value={filter} onChange={e=>{setFilter(e.target.value);setPage(0);}}/></label>
                <button className="button" disabled={!visible.length} onClick={()=>onAdd(speechCuts(visible.map(row=>row.cue)).map(r=>({...r,title:'Spoken section'})))} title="Append these lines, joining nearby words into cuts"><ListVideo size={14}/>{filter.trim()||onlyAffected?'Keep matching lines':'Keep spoken sections'}</button></div>
              {affected.size>0&&<label className="sve-caption-filter"><input type="checkbox" checked={onlyAffected} onChange={e=>{setAffectedOnly(e.target.checked);setPage(0);}}/>Only lines cut mid-caption ({affected.size})</label>}
              {!visible.length?<p className="sve-muted">No lines match this search. <button className="sve-text-button" onClick={()=>{setFilter('');setAffectedOnly(false);setPage(0);}}>Show all lines</button></p>:<ol className="sve-lines">{visible.slice(shownPage*30,shownPage*30+30).map(({cue,index})=><li key={cue.start+':'+cue.end+':'+index}>
                <button className="sve-cue-play" title="Preview line" aria-label={'Preview transcript line '+(index+1)} onClick={()=>onPreview(cue)}><Play size={12}/>{videoTime(cue.start,true)}</button>
                <p>{cue.text}{cue.editedFrom!==undefined&&<small className="sve-caption-status">Edited</small>}
                  {affected.has(cue)&&<small className="sve-caption-status">Cut mid-caption · partial text omitted from subtitles</small>}</p>
                <div className="sve-line-actions"><button className="icon-button" title="Correct caption" disabled={busy} aria-label={'Correct caption '+(index+1)} onClick={()=>{setFeedback('');setEditing(cue);}}><Pencil size={14}/></button><button className="icon-button" title="Add line to edit" aria-label={'Add transcript line '+(index+1)+' to edit'} onClick={()=>onAdd([{...cue,title:cue.text}])}><Plus size={15}/></button></div>
              </li>)}</ol>}
              {pages>1&&<div className="sve-paging"><button className="button" disabled={!shownPage} onClick={()=>setPage(shownPage-1)}>Previous</button><span>{shownPage+1} / {pages}</span><button className="button" disabled={shownPage===pages-1} onClick={()=>setPage(shownPage+1)}>Next</button></div>}
            </details>
            {feedback&&<p role="status" className="sve-field-help">{feedback}</p>}
            {editing&&editingIndex!==-1&&<StudioCaptionDialog cue={editing} index={editingIndex} onClose={()=>setEditing(null)} onSave={value=>{
              onCaption(editing,value);setFeedback(value!==null?'Caption saved.':editing.editedFrom!==undefined?'Original caption restored.':'This caption can be replaced on the next analysis.');setEditing(null);
            }}/>}
          </>}
        </>}
      </>}
    </div>
  </section>;
}
