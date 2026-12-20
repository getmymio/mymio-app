'use client';
import {signature} from '@/lib/studio-video-recovery';
import {readWork,useWorkSnapshot,useWorkField,oneOf} from '@/lib/studio-progress';
import {useImperativeHandle,useLayoutEffect,useMemo,useRef,useState,type ReactNode,type Ref} from 'react';
import {AudioLines,ListVideo,Pencil,Play,Plus,Scissors,Search} from 'lucide-react';
import {parseVideoTime,rangeProblem,speechCuts,videoTime,type VideoCue,type VideoDraft,type VideoRange,type VideoSource} from '@/lib/studio-video';
import {partlyCutUntimed} from '@/lib/studio-captions';
import {containsSpeech,cuttableWords,intersects,removedTime,transcriptCleanup} from '@/lib/studio-transcript-cuts';
import {keepWordList,scopeSpeech} from '@/lib/studio-speech-plan';
import {SpeechProtection,SpeechScope,StudioParagraphs,StudioRetakes,useSpeechProtection,type SpeechCutter,type SpeechSequence} from './studio-speech-actions';
import {StudioCaptionDialog} from './studio-caption-dialog';
import {RoomToneChoice,RoomToneReview} from './studio-room-tone';
import './studio-transcript-review.css';

export type ProposedRange=VideoRange & {title?:string};
export type EditAssistantRenderer=(cues:VideoCue[],add:(ranges:ProposedRange[])=>boolean,workKey:string,language?:string)=>ReactNode;
type Props={source:VideoSource;draft:VideoDraft;busy:boolean;onAnalyze:(range:VideoRange,language:string|null)=>void;onAdd:(ranges:ProposedRange[])=>boolean;onPreview:(range:VideoRange)=>void;onCaption:(cue:VideoCue,text:string|null)=>void;onRemoveSpeech?:SpeechCutter;onResequence?:SpeechSequence;selectedCut?:string|null;renderEditAssistant?:EditAssistantRenderer;compact?:boolean;position?:number;selection?:VideoRange};
export type TranscriptReview={reviewCaptions:()=>void;focusCaption:(index:number)=>void};
const languages=[['','Detect automatically'],['en','English'],['pl','Polish'],['de','German'],['fr','French'],['it','Italian'],['sv','Swedish'],['es','Spanish']];
const linesPerPage=30;

function nextPass(windows:VideoRange[],duration:number){
  let start=0;
  const end=Math.floor(duration*1000)/1000;
  for(const finished of windows){
    if(finished.start-start>=.1)return {start,end:Math.min(start+600,finished.start)};
    start=Math.max(start,finished.end);
  }
  return end-start>=.1?{start,end:Math.min(start+600,end)}:null;
}
export function StudioVideoTranscript({source,draft,busy,onAnalyze,onAdd,onPreview,onCaption,onRemoveSpeech,onResequence,selectedCut,renderEditAssistant,compact=false,position,selection,reviewRef}:Props&{reviewRef?:Ref<TranscriptReview>}){
  const next=nextPass(draft.windows,source.duration);
  const automatic=next??{start:0,end:Math.min(600,Math.floor(source.duration*1000)/1000)};
  const workKey=source.id+':transcript:'+(draft.analysisTrack??0)+':';
  const [language,setLanguage]=useWorkField(workKey+'language',''),[custom,setCustom]=useWorkField<{from:string;to:string}|null>(workKey+'range',null,v=>!!v&&typeof v.from==='string'&&typeof v.to==='string');
  const from=custom?.from??videoTime(automatic.start,true),to=custom?.to??videoTime(automatic.end,true);
  const [filter,setFilter]=useWorkField(workKey+'filter',''),[page,setPage]=useWorkField(workKey+'page',0),[editing,setEditing]=useState<VideoCue|null>(null),[affectedOnly,setAffectedOnly]=useWorkField(workKey+'partial',false);
  const [feedback,setFeedback]=useState('');

  const protection=useSpeechProtection(source,draft.language);
  const {protectedSpans,keepWords}=protection;
  const [pauseSeconds,setPauseSeconds]=useWorkField(workKey+'pause',.9);
  const [cleanupType,setCleanupType]=useWorkField<'all'|'pause'|'filler'>(workKey+'cleanup','all',oneOf('all','pause','filler'));
  const [cleanupOpen,setCleanupOpen]=useWorkField(workKey+'reviews-open',false);
  const [cleanupPage,setCleanupPage]=useWorkField(workKey+'reviews-page',0,v=>Number.isSafeInteger(v)&&v>=0);
  // A selected word or suggested cut only belongs to this exact transcript and timeline.
  const textId=useMemo(()=>signature(JSON.stringify([draft.cues,draft.windows])),[draft.cues,draft.windows]);
  const revision=useMemo(()=>signature(JSON.stringify([textId,draft.cuts,selectedCut,protectedSpans,keepWords])),
    [textId,draft.cuts,selectedCut,protectedSpans,keepWords]);
  type Review={revision:string;index:number;words:{first:number;last:number}|null;use:string|null;uses:Record<string,string>;checked:string[]};
  const [saved]=useState(()=>readWork<Review|null>(workKey+'review',null,v=>!!v&&v.revision===revision&&Number.isInteger(v.index)&&
    (!v.words||[v.words.first,v.words.last].every(n=>Number.isSafeInteger(n)&&n>=0))&&
    (!v.use||typeof v.use==='string')&&!!v.uses&&Object.values(v.uses).every(x=>typeof x==='string')&&
    Array.isArray(v.checked)&&v.checked.every(id=>typeof id==='string')));
  const [wordLine,setWordLine]=useState<VideoCue|null>(()=>saved?draft.cues[saved.index]??null:null);
  const [wordSelection,setWordSelection]=useState<Review['words']>(saved?.words??null);
  const [wordUse,setWordUse]=useState<string|null>(saved?.use??null);
  const [cleanupUses,setCleanupUses]=useState<Record<string,string>>(saved?.uses??{});
  const [checkedCleanup,setCheckedCleanup]=useState<string[]>(saved?.checked??[]);
  const lastRevision=useRef(revision);
  useLayoutEffect(()=>{
    if(lastRevision.current===revision)return;
    lastRevision.current=revision;
    setCheckedCleanup([]);setCleanupUses({});setWordUse(null);setWordSelection(null);
  },[revision]);
  const review=useMemo(()=>({revision,index:wordLine?draft.cues.indexOf(wordLine):-1,words:wordSelection,use:wordUse,uses:cleanupUses,checked:checkedCleanup}),
    [revision,draft.cues,wordLine,wordSelection,wordUse,cleanupUses,checkedCleanup]);
  useWorkSnapshot(workKey+'review',review);
  const [expanded,setExpanded]=useWorkField(workKey+'expanded',compact);
  const [focusRequest,setFocusRequest]=useState<{index?:number}|null>(null);
  const disclosure=useRef<HTMLDetailsElement>(null);
  const lineList=useRef<HTMLOListElement>(null);
  const affected=useMemo(()=>new Set(draft.cues.filter(c=>c.text.trim()&&partlyCutUntimed(c,draft.cuts))),[draft.cues,draft.cuts]);
  const onlyAffected=affectedOnly&&affected.size>0;
  useImperativeHandle(reviewRef,()=>({
    reviewCaptions(){
      setAffectedOnly(true);setPage(0);setFilter('');setExpanded(true);setFocusRequest({});
    },
    focusCaption(index){
      setAffectedOnly(false);setFilter('');setPage(Math.floor(index/linesPerPage));setExpanded(true);setFocusRequest({index});
    },
  }),[]);
  useLayoutEffect(()=>{
    if(!focusRequest)return;
    const list=lineList.current;
    const line=focusRequest.index===undefined?null:list?.querySelector<HTMLElement>(`[data-caption-index="${focusRequest.index}"]`);
    if(line&&list){
      const bounds=list.getBoundingClientRect(),row=line.getBoundingClientRect();
      if(row.top<bounds.top)list.scrollTop+=row.top-bounds.top;
      else if(row.bottom>bounds.bottom)list.scrollTop+=row.bottom-bounds.bottom;
      line.scrollIntoView({block:'nearest',inline:'nearest'});
      line.querySelector('button')?.focus({preventScroll:true});
    }else{
      disclosure.current?.scrollIntoView({block:'nearest'});
      disclosure.current?.querySelector('summary')?.focus({preventScroll:true});
    }
  },[focusRequest]);
  const visible=useMemo(()=>{
    const query=filter.trim().toLocaleLowerCase();
    return draft.cues.map((cue,index)=>({cue,index})).filter(({cue})=>(!onlyAffected||affected.has(cue))&&(!query||cue.text.toLocaleLowerCase().includes(query)));
  },[draft.cues,filter,onlyAffected,affected]);
  const pages=Math.max(1,Math.ceil(visible.length/linesPerPage)),shownPage=Math.min(pages-1,page);
  const range={start:parseVideoTime(from),end:parseVideoTime(to)};
  const rangeError=rangeProblem(range,source.duration)||(range.end-range.start>600?'Choose up to ten minutes per analysis.':'');
  const canUseSelection=selection&&!rangeProblem(selection,source.duration)&&selection.end-selection.start<=600;
  const analyzed=draft.windows.length>0||draft.cues.length>0;
  const editingIndex=editing?draft.cues.indexOf(editing):-1;
  const track=source.audio_tracks?.find(t=>t.index===(draft.analysisTrack??0));
  const recognized=languages.find(([id])=>id===draft.language)?.[1]??draft.language?.toUpperCase();
  const timed=wordLine?cuttableWords(wordLine):[];
  const markedWords=wordSelection?timed.slice(Math.min(wordSelection.first,wordSelection.last),Math.max(wordSelection.first,wordSelection.last)+1):[];
  const chosenWords=markedWords.length?{start:markedWords[0].start,end:Math.max(...markedWords.map(word=>word.end))}:null;
  const matchingCuts=chosenWords?draft.cuts.filter(c=>containsSpeech(c,chosenWords)):[];
  const noCut=!!chosenWords&&draft.cuts.length>0&&!matchingCuts.length;
  const protectedWords=chosenWords&&protectedSpans.some(r=>intersects(r,chosenWords));
  const selectedSpeech=chosenWords&&!noCut&&!protectedWords?scopeSpeech(chosenWords,draft.cuts,wordUse??selectedCut??null,
    wordUse===''&&matchingCuts.length>1):null;
  const cleanupReady=cleanupOpen&&!!onRemoveSpeech;
  const candidates=useMemo(()=>cleanupReady?transcriptCleanup(draft.cues,draft.windows,draft.language,
    draft.cuts.length?draft.cuts:[{start:0,end:source.duration}],pauseSeconds):[],[cleanupReady,draft.cues,draft.windows,draft.language,draft.cuts,source.duration,pauseSeconds]);
  const visibleCleanup=useMemo(()=>{
    const keep=keepWordList(keepWords),moments=(draft.scans??[]).flatMap(scan=>scan.moments.map(m=>m.time));
    return candidates.filter(item=>cleanupType==='all'||item.kind===cleanupType).map(item=>{
      const blocked=protectedSpans.some(range=>intersects(range,item))||
        (item.kind==='filler'&&Array.from(keepWordList(item.label)).some(t=>keep.has(t)));
      const action=moments.some(time=>time>=item.start-.25&&time<=item.end+.25);
      const clear=item.clear&&!blocked&&!action&&(draft.analysisTrack??0)===(draft.exportTrack??0)&&!source.episode_id;
      return {...item,blocked,clear,check:blocked?'Protected':action?'Check recorded action':!clear&&item.clear?'Check the mix':item.check};
    });
  },[candidates,cleanupType,keepWords,protectedSpans,draft.scans,draft.analysisTrack,draft.exportTrack,source.episode_id]);
  const chosenCleanup=useMemo(()=>{
    const checked=new Set(checkedCleanup);
    return visibleCleanup.filter(item=>!item.blocked&&checked.has(item.id)).map(item=>
      scopeSpeech(item,draft.cuts,cleanupUses[item.id]??selectedCut??null,cleanupUses[item.id]===''));
  },[visibleCleanup,checkedCleanup,cleanupUses,selectedCut,draft.cuts]);
  const savedSeconds=useMemo(()=>chosenCleanup.length?removedTime(draft.cuts,chosenCleanup):0,[chosenCleanup,draft.cuts]);
  const clearCount=visibleCleanup.filter(item=>item.clear).length;
  const shownCleanupPage=Math.min(cleanupPage,Math.max(0,Math.ceil(visibleCleanup.length/16)-1));
  return <section className={'sve-transcript'+(compact?' sve-inspector-analysis':'')} aria-labelledby="sve-transcript-heading">
    <div className="sve-panel-head"><h3 id="sve-transcript-heading" tabIndex={-1}><AudioLines size={17}/>{compact?'Transcript':'Edit with speech'}</h3>
      {(recognized||(source.audio_tracks?.length??0)>1)&&<span>{[recognized,track&&(source.audio_tracks?.length??0)>1&&(track.title||'Track '+(track.index+1))].filter(Boolean).join(' · ')}</span>}</div>
    <div className="sve-transcript-body">
      {!source.has_audio?<p className="sve-muted">This recording has no audio track. Mark ranges in the source monitor to cut the picture.</p>:<>
        <div className="sve-analyze-top"><p>{!analyzed?'Analyze the recording to create a timed transcript.':custom?'Analyze the selected range.':next?'Ready to analyze the next section.':'The whole recording has been analyzed.'}</p>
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
          {(selection||custom)&&<div className="sve-actions">
            {selection&&<button type="button" className="button small" disabled={!canUseSelection} onClick={()=>setCustom({from:videoTime(selection.start,true),to:videoTime(selection.end,true)})}>Use marked range</button>}
            {custom&&<button type="button" className="sve-text-button" onClick={()=>setCustom(null)}>Use suggested range</button>}
          </div>}
        </details>
        {onResequence&&<RoomToneReview {...{source,draft,busy,onResequence,onPreview}}/>}
        {analyzed&&<>
          {draft.windows.length>0&&<details className="sve-analysis-options"><summary>Analyzed ranges <span>{draft.windows.length}</span></summary><p className="sve-field-help">{draft.windows.map(w=>videoTime(w.start)+'–'+videoTime(w.end)).join(', ')}</p></details>}
          {!draft.cues.length&&<p className="sve-muted">No speech was recognized here. Choose another section or cut using the monitor.</p>}
          {draft.cues.length>0&&<>
            <details className="sve-disclosure" ref={disclosure} open={expanded} onToggle={event=>setExpanded(event.currentTarget.open)}><summary>Transcript and captions <span>{draft.cues.length} {draft.cues.length===1?'line':'lines'}</span></summary>
              <div className="sve-transcript-tools"><label className="sve-search"><Search size={14}/><input aria-label="Search transcript" placeholder="Find a word or phrase" value={filter} onChange={e=>{setFilter(e.target.value);setPage(0);}}/></label>
                <button className="button" disabled={busy||!visible.length} onClick={()=>onAdd(speechCuts(visible.map(row=>row.cue)).map(r=>({...r,title:'Spoken section'})))} title="Append these lines, joining nearby words into cuts"><ListVideo size={14}/>{filter.trim()||onlyAffected?'Keep matching lines':'Keep spoken sections'}</button></div>
              {affected.size>0&&<label className="sve-caption-filter"><input type="checkbox" checked={onlyAffected} onChange={e=>{setAffectedOnly(e.target.checked);setPage(0);}}/>Only lines cut mid-caption ({affected.size})</label>}
              {!visible.length?<p className="sve-muted">No lines match this search. <button className="sve-text-button" onClick={()=>{setFilter('');setAffectedOnly(false);setPage(0);}}>Show all lines</button></p>:<ol className="sve-lines" ref={lineList}>{visible.slice(shownPage*linesPerPage,(shownPage+1)*linesPerPage).map(({cue,index})=><li key={cue.start+':'+cue.end+':'+index} data-caption-index={index} aria-current={position!==undefined&&position>=cue.start&&position<cue.end?'true':undefined}>
                <button className="sve-cue-play" title="Preview line" aria-label={'Preview transcript line '+(index+1)} onClick={()=>onPreview(cue)}><Play size={12}/>{videoTime(cue.start,true)}</button>
                <p>{cue.text}{cue.editedFrom!==undefined&&<small className="sve-caption-status">Edited</small>}
                  {affected.has(cue)&&<small className="sve-caption-status">Cut mid-caption · partial text omitted from subtitles</small>}</p>
                <div className="sve-line-actions">{onRemoveSpeech&&cuttableWords(cue).length>0&&<button type="button" className="icon-button" title="Cut words from picture and sound" aria-label={'Cut words in line '+(index+1)} aria-expanded={wordLine===cue} onClick={()=>{setWordLine(wordLine===cue?null:cue);setWordSelection(null);setFeedback('');}} disabled={busy}><Scissors size={14}/></button>}<button className="icon-button" title="Correct caption" disabled={busy} aria-label={'Correct caption '+(index+1)} onClick={()=>{setFeedback('');setEditing(cue);}}><Pencil size={14}/></button><button className="icon-button" title="Add line to edit" aria-label={'Add transcript line '+(index+1)+' to edit'} disabled={busy} onClick={()=>onAdd([{...cue,title:cue.text}])}><Plus size={15}/></button></div>
                {wordLine===cue&&onRemoveSpeech&&<div className="sve-word-cut" aria-label="Choose words to cut">
                  <p className="sve-field-help">Select a word. Shift-click another word to include everything between them.{cue.editedFrom!==undefined?' Word times follow the original recording.':''}</p>
                  <div className="sve-word-list">{timed.map((word,wordIndex)=><button type="button" className="button small" key={wordIndex} aria-pressed={markedWords.includes(word)} disabled={busy} title={videoTime(word.start,true)}
                    onClick={event=>{setWordUse(null);setWordSelection(previous=>event.shiftKey&&previous?{...previous,last:wordIndex}:{first:wordIndex,last:wordIndex});}}>{word.text.trim()}</button>)}</div>
                  {chosenWords&&<p className="sve-field-help" role="status">{protectedWords?'This moment is protected.':noCut?'These words are outside a single cut in this edit. Choose a smaller selection.':
                    'Remove “'+markedWords.map(w=>w.text).join('').trim()+'” from picture and sound.'}</p>}
                  {selectedSpeech&&<SpeechScope cuts={matchingCuts} chosen={selectedSpeech.cutKey??''} onChange={setWordUse}/>}
                  <div className="sve-actions"><button type="button" className="button small" disabled={busy||!chosenWords} onClick={()=>{if(chosenWords)onPreview(chosenWords);}}>Listen to selection</button><button type="button" className="button small" disabled={busy||!selectedSpeech} onClick={()=>{if(selectedSpeech)onRemoveSpeech([selectedSpeech],true);}}>Preview cut</button><button type="button" className="button small primary" disabled={busy||!selectedSpeech} onClick={()=>{
                    if(selectedSpeech&&onRemoveSpeech([selectedSpeech]))setWordSelection(null);
                  }}>Cut from edit</button></div>
                  {selectedSpeech&&onResequence&&<RoomToneChoice span={selectedSpeech} {...{source,draft,busy,onResequence,onPreview}}/>}
                </div>}
              </li>)}</ol>}
              {pages>1&&<div className="sve-paging"><button className="button" disabled={!shownPage} onClick={()=>setPage(shownPage-1)}>Previous</button><span>{shownPage+1} / {pages}</span><button className="button" disabled={shownPage===pages-1} onClick={()=>setPage(shownPage+1)}>Next</button></div>}
            </details>
            {onRemoveSpeech&&<details className="sve-disclosure" open={cleanupOpen} onToggle={event=>setCleanupOpen(event.currentTarget.open)}><summary>Review pauses and filler words</summary>
              <p className="sve-field-help">Cuts remove picture and sound. Check for on-screen actions and other speakers. Protect important moments below.</p>
              <div className="sve-analysis-fields">
                <label>Suggestions<select value={cleanupType} onChange={event=>{setCleanupType(event.target.value as typeof cleanupType);setCheckedCleanup([]);setCleanupPage(0);}}><option value="all">Pauses and filler words</option><option value="pause">Pauses</option><option value="filler">Filler words</option></select></label>
                <label>Pauses longer than<select value={pauseSeconds} onChange={event=>{setPauseSeconds(Number(event.target.value));setCheckedCleanup([]);setCleanupPage(0);}}><option value={.6}>0.6 seconds</option><option value={.9}>0.9 seconds</option><option value={1.5}>1.5 seconds</option><option value={2.5}>2.5 seconds</option></select></label>
              </div>
              {clearCount>0&&<div className="sve-actions"><button type="button" className="button small" disabled={busy}
                onClick={()=>setCheckedCleanup(visibleCleanup.filter(item=>item.clear).map(item=>item.id))}>Select clean joins ({clearCount})</button>
                <small>Verified audio edges only</small></div>}
              {cleanupOpen&&(!visibleCleanup.length?<p className="sve-field-help">No matching suggestions in the current edit.</p>:<ul className="sve-suggestions">{visibleCleanup.slice(shownCleanupPage*16,(shownCleanupPage+1)*16).map(item=>{
                const selected=chosenCleanup.find(s=>s.id===item.id);
                return <li key={item.id}>
                  <div><label className="sve-check"><input type="checkbox" disabled={busy||item.blocked} checked={!!selected} onChange={event=>setCheckedCleanup(items=>event.target.checked?[...items,item.id]:items.filter(id=>id!==item.id))}/><span>{item.kind==='pause'?item.label:'Filler · '+item.label}<small>{videoTime(item.start,true)}–{videoTime(item.end,true)} · {item.check}</small></span></label>
                    {selected&&<SpeechScope cuts={draft.cuts.filter(c=>containsSpeech(c,item))} chosen={selected.cutKey??''} onChange={value=>setCleanupUses(items=>({...items,[item.id]:value}))}/>}
                    {selected&&chosenCleanup.length===1&&item.kind==='filler'&&onResequence&&<RoomToneChoice span={selected} {...{source,draft,busy,onResequence,onPreview}}/>}</div>
                  <button className="icon-button" type="button" title="Listen in context" aria-label={'Listen near '+videoTime(item.start,true)} onClick={()=>onPreview(item.context)}><Play size={14}/></button>
                </li>;
              })}</ul>)}
              {visibleCleanup.length>16&&<div className="sve-paging"><button className="button" type="button" disabled={!shownCleanupPage} onClick={()=>setCleanupPage(shownCleanupPage-1)}>Previous</button><span>{shownCleanupPage+1} / {Math.ceil(visibleCleanup.length/16)}</span><button className="button" type="button" disabled={(shownCleanupPage+1)*16>=visibleCleanup.length} onClick={()=>setCleanupPage(shownCleanupPage+1)}>Next</button></div>}
              {!!chosenCleanup.length&&<div className="sve-actions"><small role="status">Removes {videoTime(savedSeconds,true)} across all selected uses</small>
                <button className="sve-text-button" type="button" onClick={()=>setCheckedCleanup([])}>Clear selection</button></div>}
              <div className="sve-actions"><button type="button" className="button small" disabled={busy||!chosenCleanup.length} onClick={()=>onRemoveSpeech(chosenCleanup,true)}>Preview selected cuts</button><button type="button" className="button small primary" disabled={busy||!chosenCleanup.length} onClick={()=>{if(onRemoveSpeech(chosenCleanup))setCheckedCleanup([]);}}>Cut selected ({chosenCleanup.length})</button></div>
            </details>}
            {onRemoveSpeech&&<StudioRetakes {...{draft,busy,onPreview,onRemoveSpeech,selectedCut,protectedSpans}}/>}
            {onResequence&&<StudioParagraphs {...{draft,source,busy,onPreview,onResequence,protectedSpans}}/>}
            {onRemoveSpeech&&<SpeechProtection settings={protection} selection={selection} duration={source.duration} busy={busy} onPreview={onPreview}/>}
            {draft.suggestions.length>0&&<details className="sve-disclosure"><summary>Suggested highlights <span>{draft.suggestions.length}</span></summary><ul className="sve-suggestions">
              {draft.suggestions.map((s,i)=><li key={s.start+':'+i}><div><strong>{s.title}</strong><small>{videoTime(s.start)}–{videoTime(s.end)} · {s.reason}</small></div><button className="icon-button" aria-label={'Preview '+s.title} title="Preview" onClick={()=>onPreview(s)}><Play size={14}/></button><button className="button" disabled={busy} aria-label={'Add '+s.title+' to edit'} onClick={()=>onAdd([s])}><Plus size={14}/>Add</button></li>)}
            </ul></details>}
            {renderEditAssistant&&<div className="sve-brief" key={source.id}>{renderEditAssistant(draft.cues,busy?()=>false:onAdd,workKey,draft.language??undefined)}</div>}
            {feedback&&<p role="status" className="sve-field-help">{feedback}</p>}
            {editing&&editingIndex!==-1&&<StudioCaptionDialog workKey={workKey+'correction:'+editing.start+'-'+editing.end} cue={editing} index={editingIndex} onClose={()=>setEditing(null)} onSave={value=>{
              onCaption(editing,value);setFeedback(value!==null?'Caption saved.':editing.editedFrom!==undefined?'Original caption restored.':'This caption can be replaced on the next analysis.');setEditing(null);
            }}/>}
          </>}
        </>}
      </>}
    </div>
  </section>;
}
