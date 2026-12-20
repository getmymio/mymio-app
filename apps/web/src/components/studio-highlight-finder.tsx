'use client';
import {useWorkField} from '@/lib/studio-progress';

import {useState} from 'react';
import {Clapperboard,Play,Plus,ScanSearch} from 'lucide-react';
import Link from './app-link';
import {contextAroundMoment,parseVideoTime,rangeProblem,videoTime,type VideoDraft,type VideoRange,type VideoSource} from '@/lib/studio-video';
import './studio-transcript-review.css';

type Props={
  source:VideoSource;draft:VideoDraft;busy:boolean;
  onScan:(range:VideoRange,reactions:boolean)=>void;
  onPreview:(range:VideoRange)=>void;
  onAdd:(ranges:(VideoRange&{title:string})[])=>boolean;
  compact?:boolean;
  selection?:VideoRange;
};

export function StudioHighlightFinder({source,draft,busy,onScan,onAdd,onPreview,compact=false,selection}:Props){
  const key=source.id+':highlights:'+(draft.analysisTrack??0)+':';
  const [from,setFrom]=useWorkField(key+'from','0:00'),[until,setUntil]=useWorkField(key+'until',videoTime(Math.min(600,source.duration),true));
  const [seconds,setSeconds]=useWorkField(key+'seconds',20),[reactions,setReactions]=useWorkField(key+'reactions',true);
  const [which,setWhich]=useState<string|null>(null);
  const scanKey=(s:VideoRange)=>s.start+'-'+s.end;
  const scans=draft.scans??[],result=scans.find(s=>scanKey(s)===which)??scans[0];
  const range={start:parseVideoTime(from),end:parseVideoTime(until)};
  // Cut container durations can end between milliseconds. Keep the UI and server interval identical.
  if(range.end===Math.round(source.duration*1000)/1000)range.end=source.duration;
  const problem=rangeProblem(range,source.duration)||(range.end-range.start>600?'Choose up to ten minutes per scan.':'');
  const canUseSelection=selection&&!rangeProblem(selection,source.duration)&&selection.end-selection.start<=600;
  const setWindow=(start:number)=>{setFrom(videoTime(start,true));setUntil(videoTime(Math.min(start+600,source.duration),true));};
  return <section className={'sve-transcript'+(compact?' sve-inspector-analysis':'')} aria-label="Find clip moments">
    <div className="sve-panel-head"><h3><ScanSearch size={17}/>Find clip moments</h3></div>
    <div className="sve-transcript-body">
      <div className="sve-analyze-top"><p>{source.has_audio?'Find reactions, sound spikes and scene changes.':'Find scene changes in this silent recording.'}</p>
        <button className={'button'+(!result?' primary':'')} disabled={busy||!!problem} onClick={()=>{setWhich(null);onScan(range,reactions);}}><Clapperboard size={15}/>Scan for moments</button></div>
      <details className="sve-analysis-options"><summary>Scan settings <span>{problem?'Check range':videoTime(range.start)+'–'+videoTime(range.end)}</span></summary>
        <div className="sve-analysis-fields"><label>Scan from<input aria-invalid={!!problem} value={from} onChange={e=>setFrom(e.target.value)}/></label>
          <label>Scan until<input aria-invalid={!!problem} value={until} onChange={e=>setUntil(e.target.value)}/></label>
          {source.has_audio&&<label>Sound analysis<select value={reactions?'reactions':'levels'} onChange={e=>setReactions(e.target.value==='reactions')}><option value="reactions">Detect reactions if available</option><option value="levels">Sound level only</option></select></label>}</div>
        <div className="sve-actions">
          {selection&&<button type="button" className="button small" disabled={!canUseSelection} onClick={()=>{setFrom(videoTime(selection.start,true));setUntil(videoTime(selection.end,true));}}>Use marked range</button>}
          {source.duration>600&&Number.isFinite(range.end)&&range.end>0&&range.end<source.duration&&<button type="button" className="sve-text-button" onClick={()=>setWindow(range.end)}>Select next ten minutes</button>}
        </div>
      </details>
      {problem&&<p role="alert" className="sve-warning">{problem}</p>}
      {result&&<div className="sve-scout-results">
        <div className="sve-scout-controls">{scans.length>1?<label>Scanned range<select value={scanKey(result)} onChange={e=>setWhich(e.target.value)}>{scans.map(s=><option value={scanKey(s)} key={scanKey(s)}>{videoTime(s.start)}–{videoTime(s.end)}</option>)}</select></label>:<strong>Scanned {videoTime(result.start)}–{videoTime(result.end)}</strong>}
          {result.moments.length>0&&<label>Clip length<select value={seconds} onChange={e=>setSeconds(Number(e.target.value))}>{[10,20,30,60].map(s=><option key={s} value={s}>{s} seconds</option>)}</select></label>}</div>
        <p className="sve-field-help">{result.methods.join(' · ')}</p>
        {result.notice&&<p className="sve-field-help">{result.notice} <Link href="/voices/import/" className="text-button">Media tools</Link></p>}
        {!result.moments.length?<p>No clear changes in this range. Try another section, or mark a moment in the monitor.</p>:
        <ul className="sve-suggestions">{result.moments.map(m=>{
          const cut=contextAroundMoment(m.time,seconds,source.duration);
          const cue=draft.cues.find(c=>c.end>=m.time-1&&c.start<=m.time+1);
          const title=m.evidence.join(' + ');
          const already=draft.cuts.some(c=>Math.abs(c.start-cut.start)<.001&&Math.abs(c.end-cut.end)<.001);
          return <li key={m.time}><div><strong>{videoTime(m.time,true)} · {title}</strong>
            <small>Clip {videoTime(cut.start,true)}–{videoTime(cut.end,true)}{cue?' · “'+cue.text+'”':''}</small></div>
            <button className="icon-button" title="Preview moment" aria-label={'Preview moment at '+videoTime(m.time,true)} onClick={()=>onPreview(cut)}><Play size={14}/></button>
            <button className="button" disabled={busy||already} onClick={()=>onAdd([{...cut,title}])}><Plus size={14}/>{already?'Added':'Add cut'}</button></li>;
        })}</ul>}
      </div>}
    </div>
  </section>;
}
