'use client';
import {useWorkField,oneOf,readWork,writeWork} from '@/lib/studio-progress';

import {useRef,useState,useLayoutEffect} from 'react';
import {Clapperboard, Play, Wand2} from 'lucide-react';
import {cutTime, videoTime, type AutoEditResult, type VideoFormat, type VideoRange, type VideoSource} from '@/lib/studio-video';
import {ChatDialog} from './chat-dialog';
import './studio-auto-edit.css';

type Props={
  source: VideoSource;
  range: VideoRange;
  currentFormat: VideoFormat;
  hasCuts: boolean;
  busy: boolean;
  autoEdit?: AutoEditResult;
  onStart: (settings:Record<string,unknown>)=>void;
  onPreview: (range:VideoRange[])=>void;
  onApply: (clips:AutoEditResult['clips'], format:VideoFormat, render:boolean, append:boolean)=>string|null;
  onSpeechSetup: ()=>void;
};

const formats: {id:VideoFormat;label:string}[]=[
  {id:'channel_pair',label:'Landscape clip and vertical Short'},
  {id:'source',label:'Original frame'},
  {id:'vertical',label:'Vertical Short · 9:16'},
  {id:'landscape',label:'Landscape clip · 16:9'},
  {id:'square',label:'Square video · 1:1'},
];

export function StudioAutoEdit({track,source, range, currentFormat, hasCuts, busy, autoEdit, onStart, onPreview, onApply, onSpeechSetup}:Props&{track:number}){
  const scopeId=source.id+':auto:'+track+':';
  const [dialog,setDialog]=useState<'settings'|'review'|null>(null);
  const [mode,setMode]=useWorkField<'highlights'|'speech'>(scopeId+'mode','highlights',oneOf('highlights','speech'));
  const [scope,setScope]=useWorkField<'recent'|'selected'>(scopeId+'scope','recent',oneOf('recent','selected'));
  const [target,setTarget]=useWorkField(scopeId+'target','30');
  const [count,setCount]=useWorkField(scopeId+'count','3');
  const [brief,setBrief]=useWorkField(scopeId+'brief','');
  const [excluded,setExcluded]=useState<number[]>([]);
  const [format,setFormat]=useState<VideoFormat>('channel_pair');
  const [placement,setPlacement]=useState<'append'|'replace'>('append');
  const [replace,setReplace]=useState(false);
  const [applyError,setApplyError]=useState('');
  const lastReviewed=useRef<AutoEditResult|undefined>(undefined);
  const selected=scope==='selected'?range:{start:Math.max(0,source.duration-600),end:source.duration};
  const valid=Number.isFinite(selected.start)&&Number.isFinite(selected.end)&&
    selected.start>=0&&selected.end<=source.duration&&selected.end-selected.start>=.1&&selected.end-selected.start<=600;
  const chosen=(autoEdit?.clips??[]).filter((_,index)=>!excluded.includes(index)).sort((a,b)=>a.start-b.start);
  const replaceConfirmation=hasCuts&&placement==='replace';

  const reviewKey=scopeId+'review';
  const clipsKey=autoEdit?JSON.stringify(autoEdit.clips.map(c=>[c.start,c.end,c.title])):'';
  useLayoutEffect(()=>{
    if(dialog==='review'&&autoEdit===lastReviewed.current)writeWork(reviewKey,{clipsKey,excluded,format,placement});
  },[dialog,autoEdit,excluded,format,placement,clipsKey,reviewKey]);
  function start(){
    if(!valid||busy)return;
    onStart({...selected,mode,target:Number(target),count:Number(count),brief:mode==='highlights'?brief.trim():''});
    writeWork(reviewKey,undefined);setExcluded([]);setDialog(null);
  }
  function review(){
    if(lastReviewed.current!==autoEdit){
      lastReviewed.current=autoEdit;
      const cached=readWork(reviewKey,{clipsKey,excluded:[] as number[],format:hasCuts||autoEdit?.mode==='speech'?currentFormat:'channel_pair' as VideoFormat,placement:'append'},
        v=>v?.clipsKey===clipsKey&&Array.isArray(v.excluded)&&formats.some(o=>o.id===v.format));
      setFormat(cached.format);setExcluded(cached.excluded);setPlacement(cached.placement==='replace'?'replace':'append');setReplace(false);
    }
    setApplyError('');setDialog('review');
  }
  function apply(render:boolean){
    if(!chosen.length||busy||replaceConfirmation&&!replace)return;
    const problem=onApply(chosen,format,render,hasCuts&&placement==='append');
    if(problem){setApplyError(problem);return;}
    setDialog(null);
  }

  return <>
    <button type="button" className="button" disabled={busy} aria-haspopup="dialog" onClick={()=>setDialog('settings')}><Wand2 size={15}/>Make an edit draft</button>
    {autoEdit&&<button type="button" className="button primary" disabled={busy} aria-haspopup="dialog" onClick={review}>
      <Clapperboard size={15}/>{autoEdit.clips.length?'Review suggested cuts':'See draft results'}
    </button>}
    <ChatDialog id="studio-auto-edit" title="Make an edit draft" eyebrow="STUDIO" size="compact" open={dialog==='settings'} onClose={()=>setDialog(null)}>
      <form className="sve-auto" onSubmit={event=>{event.preventDefault();start();}}>
        <label>What should Studio do?
          <select value={mode} onChange={event=>setMode(event.target.value==='speech'?'speech':'highlights')}>
            <option value="highlights">Find highlights</option>
            {source.has_audio&&<option value="speech">Tighten spoken sections</option>}
          </select>
        </label>
        <p>{mode==='highlights'?'Find moments from picture and sound changes. When installed, local models help spot reactions and add speech captions.':'Keep the spoken parts and short natural pauses. Local Whisper finds the words and their timestamps.'}</p>
        <label>Look in
          <select value={scope} onChange={event=>setScope(event.target.value==='selected'?'selected':'recent')}>
            <option value="recent">{source.duration>600?'Last 10 minutes':'Entire recording'}</option>
            <option value="selected">In and out points from the monitor</option>
          </select>
        </label>
        {valid?<p>{videoTime(selected.start,true)} to {videoTime(selected.end,true)} in the recording</p>:
          <p className="sve-range-error" role="status">Set an in and out point inside the recording, up to 10 minutes apart.</p>}
        {mode==='highlights'&&<details>
          <summary>Customize highlights</summary>
          <div className="sve-auto-fields">
            <label>Length per clip<select value={target} onChange={e=>setTarget(e.target.value)}><option value="15">Up to 15 seconds</option><option value="30">Up to 30 seconds</option><option value="60">Up to 60 seconds</option></select></label>
            <label>How many moments<select value={count} onChange={e=>setCount(e.target.value)}><option value="1">One</option><option value="2">Up to two</option><option value="3">Up to three</option></select></label>
          </div>
          {source.has_audio&&<label>What should the clips focus on? <small>Optional · Uses your installed reply model</small>
            <textarea rows={2} maxLength={320} value={brief} onChange={e=>setBrief(e.target.value)} placeholder="Example: The reaction after the final round"/>
          </label>}
        </details>}
        <footer><button type="submit" className="button primary" disabled={!valid||busy}><Wand2 size={15}/>Prepare draft</button></footer>
      </form>
    </ChatDialog>
    {autoEdit&&<ChatDialog id="studio-auto-review" title="Suggested edit" eyebrow="STUDIO" open={dialog==='review'} onClose={()=>setDialog(null)}>
      <div className="sve-auto">
        {autoEdit.methods.length>0&&<p>Analyzed with {autoEdit.methods.join(' · ')}</p>}
        {autoEdit.notices.map(notice=><p key={notice} className="sve-warning">{notice}</p>)}
        {autoEdit.needs_whisper&&<div><button type="button" className="button" onClick={()=>{setDialog(null);onSpeechSetup();}}>Set up speech analysis</button></div>}
        {autoEdit.clips.length===0?<><p>No suitable cuts were found in this range. Try another section or add a cut from the source monitor.</p>
          <footer><button type="button" className="button" onClick={()=>setDialog('settings')}>Try another draft</button></footer></>:
          <>
            <p>Choose which moments to keep. They’ll play in recording order.</p>
            <ol className="sve-auto-clips">{autoEdit.clips.map((clip,index)=>
              <li key={clip.start+'-'+clip.end}>
                <label className="sve-auto-pick"><input type="checkbox" checked={!excluded.includes(index)} onChange={event=>setExcluded(values=>event.target.checked?values.filter(value=>value!==index):[...values,index])}/>
                  <span><strong>{clip.title}</strong><small>{videoTime(clip.start,true)} to {videoTime(clip.end,true)} · {clip.reason}</small></span>
                </label>
                <button type="button" className="icon-button" aria-label={'Preview suggestion '+(index+1)} title="Preview in the source monitor" onClick={()=>{onPreview([clip]);setDialog(null);}}><Play size={16}/></button>
              </li>)}</ol>
            <label>Draft export framing<select value={format} onChange={event=>setFormat(event.target.value as VideoFormat)}>{formats.map(f=><option key={f.id} value={f.id}>{f.label}</option>)}</select></label>
            {hasCuts&&<label>Current cuts<select value={placement} onChange={event=>{setPlacement(event.target.value==='replace'?'replace':'append');setReplace(false);}}>
              <option value="append">Add after current cuts</option><option value="replace">Start with these suggested cuts</option>
            </select></label>}
            {replaceConfirmation&&<label className="sve-auto-pick"><input type="checkbox" checked={replace} onChange={e=>setReplace(e.target.checked)}/>
              Replace the current cuts. Undo can restore them.</label>}
            {applyError&&<p className="sve-range-error" role="alert">{applyError}</p>}
            <footer>
              <span>{chosen.length} of {autoEdit.clips.length} selected · {videoTime(chosen.reduce((sum,r)=>sum+cutTime(r),0),true)}</span>
              <button type="button" className="button" disabled={!chosen.length||busy||replaceConfirmation&&!replace} onClick={()=>apply(false)}>Use draft</button>
              <button type="button" className="button primary" disabled={!chosen.length||busy||replaceConfirmation&&!replace} onClick={()=>apply(true)}>Use draft and export</button>
            </footer>
          </>}
      </div>
    </ChatDialog>}
  </>;
}
