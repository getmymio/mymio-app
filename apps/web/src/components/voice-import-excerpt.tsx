'use client';

import {useEffect,useRef,useState} from 'react';
import {api,mediaUrl} from '@/lib/api';
import {importLanguages,importTime,type ImportSpan,type VoiceImport} from '@/lib/voice-import';

type Props={record:VoiceImport;disabled:boolean;onSaved:(record:VoiceImport)=>void};
export function recoverablePassages(record:VoiceImport){
  return record.passages.filter(p=>p.id&&p.audio_url&&p.end-p.start>=.3&&
    !record.candidates.some(c=>(c.passage_id===p.id||(!c.passage_id&&c.start>=p.start-.001&&c.end<=p.end+.001))&&!c.recovered_from_passage));
}
export function PassageRecovery({record,disabled,onSaved}:Props){
  const passages=recoverablePassages(record);
  const [id,select]=useState('');
  const passage=passages.find(p=>p.id===id)??passages[0];
  if(!passage)return null;
  return <section id="retained-speech-recovery" tabIndex={-1} aria-label="Recover retained speech" className="voice-import-source-card">
    <h3>Choose an excerpt from retained speech</h3>
    <p>These passages contain speech. Pick a clear phrase and check its words to add a reference for review.</p>
    {passages.length>1&&<label>Passage<select disabled={disabled} value={passage.id} onChange={e=>select(e.target.value)}>
      {passages.map(p=><option key={p.id} value={p.id}>{importTime(record.source_offset+p.start)} – {importTime(record.source_offset+p.end)}</option>)}
    </select></label>}
    <ExcerptForm key={record.id+passage.id} {...{record,passage,disabled,onSaved}}/>
  </section>;
}

function ExcerptForm({record,passage,disabled,onSaved}:Props&{passage:ImportSpan}){
  const offset=record.source_offset;
  const [start,setStart]=useState(String(offset+passage.start)),[end,setEnd]=useState(String(offset+Math.min(passage.end,passage.start+8)));
  const [words,setWords]=useState(''),[language,setLanguage]=useState(record.options.language==='auto'?'':record.options.language),[message,setMessage]=useState(''),[busy,setBusy]=useState(false);
  const active=useRef<AbortController|null>(null),previous=useRef<{key:string;id:string}|null>(null);
  const player=useRef<HTMLAudioElement>(null),excerptEnd=useRef<number|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const from=Math.max(passage.start,Number(start)-offset),to=Math.min(passage.end,Number(end)-offset);
  const valid=start!==''&&end!==''&&Number(start)>=offset+passage.start-.000001&&Number(end)<=offset+passage.end+.000001&&to-from>=.3&&to-from<=30;
  async function save(recognize:boolean){
    if(!valid||busy||active.current)return;
    const controller=new AbortController();active.current=controller;setBusy(true);setMessage('');
    const fields={revision:record.revision,start:from,end:to,transcript:words,language_id:language||null,retry_transcription:recognize};
    const key=JSON.stringify(fields);
    const receipt=previous.current?.key===key?previous.current:{key,id:crypto.randomUUID().replaceAll('-','')};
    previous.current=receipt;
    try{
      const value=await api<VoiceImport>(`/api/voice-import/imports/${record.id}/passages/${passage.id}/excerpt`,{
        method:'POST',signal:controller.signal,body:JSON.stringify({...fields,request_id:receipt.id})});
      if(!controller.signal.aborted){onSaved(value);setMessage('Excerpt added. Listen to it in sample review and confirm its words.');}
    }catch(err){if(!controller.signal.aborted)setMessage(err instanceof Error?err.message:'The excerpt could not be added. Your source is still available.');}
    finally{if(!controller.signal.aborted){setBusy(false);active.current=null;}}
  }
  return <fieldset disabled={disabled||busy}>
    <legend>Source {importTime(offset+passage.start)} – {importTime(offset+passage.end)}</legend>
    <audio ref={player} controls preload="metadata" src={mediaUrl(passage.audio_url!)} aria-label="Listen to retained passage"
      onTimeUpdate={event=>{if(excerptEnd.current!==null&&event.currentTarget.currentTime>=excerptEnd.current){
        event.currentTarget.pause();excerptEnd.current=null;
      }}}/>
    <div className="voice-import-grid">
      <label>Excerpt start in source seconds<input type="number" step="any" value={start} onChange={e=>setStart(e.target.value)}/></label>
      <label>Excerpt end in source seconds<input type="number" step="any" value={end} onChange={e=>setEnd(e.target.value)}/></label>
      <label>Speech language<select value={language} onChange={e=>setLanguage(e.target.value)}><option value="">Detect or confirm later</option>
        {importLanguages.map(l=><option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
    </div>
    <button type="button" className="button small" disabled={!valid} onClick={async()=>{
      const audio=player.current;if(!audio)return;
      try{audio.currentTime=Math.max(0,from-passage.start);excerptEnd.current=to-passage.start;await audio.play();}
      catch{excerptEnd.current=null;setMessage('The passage could not be played. Refresh the import and try again.');}
    }}>Play selected phrase</button>
    <label>Words in this excerpt<textarea maxLength={5000} value={words} onChange={e=>setWords(e.target.value)}/></label>
    {!valid&&<p>Choose 0.3–30 seconds inside this passage. Aim for one complete phrase of 3–10 seconds.</p>}
    <div className="voice-import-inline-actions"><button type="button" className="button" disabled={!valid||!words.trim()} onClick={()=>void save(false)}>Add my transcribed excerpt</button>
      <button type="button" className="button" disabled={!valid||Boolean(words.trim())} onClick={()=>void save(true)}>Transcribe this excerpt locally</button></div>
    {busy&&<p role="status">Checking the excerpt…</p>}{message&&<p role="status">{message}</p>}
  </fieldset>;
}
