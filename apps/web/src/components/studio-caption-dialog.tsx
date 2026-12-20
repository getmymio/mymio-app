'use client';
import {readWork,writeWork} from '@/lib/studio-progress';

import {useEffect,useRef,useState} from 'react';
import {ChatDialog} from './chat-dialog';
import {videoTime,type VideoCue} from '@/lib/studio-video';

export function StudioCaptionDialog({cue,index,workKey,onSave:apply,onClose:close}:{workKey:string;cue:VideoCue;index:number;onSave:(text:string|null)=>void;onClose:()=>void}){
  const [text,setText]=useState(()=>readWork(workKey,{base:cue.text,text:cue.text},v=>v?.base===cue.text&&typeof v.text==='string').text);
  const onClose=()=>{writeWork(workKey,undefined);close()};
  const onSave=(value:string|null)=>{writeWork(workKey,undefined);apply(value)};
  const field=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>{field.current?.focus({preventScroll:true});},[]);
  const original=cue.editedFrom;
  const canSave=Boolean(text.trim())&&text.trim()!==cue.text;
  return <ChatDialog id="studio-caption-correction" title={'Correct caption '+(index+1)} eyebrow="STUDIO" size="compact"
    description={videoTime(cue.start,true)+' – '+videoTime(cue.end,true)+' in the recording'} closeLabel="Close caption editor" onClose={onClose}>
    <form className="sve-caption-form" onSubmit={event=>{event.preventDefault();if(canSave)onSave(text.trim());}}>
      <label>Caption text<textarea ref={field} rows={3} maxLength={500} value={text} onChange={event=>{const text=event.target.value;setText(text);writeWork(workKey,{base:cue.text,text})}}
        onKeyDown={event=>{if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();if(canSave)onSave(text.trim());}}}/></label>
      {original!==undefined&&<details><summary>Original transcript</summary><p>{original}</p>
        <button type="button" className="button small" onClick={()=>onSave(null)}>Restore original text</button></details>}
      {cue.savedBeforeWordTiming&&original===undefined&&<details><summary>Earlier caption</summary><p>This line was saved before word timing was available. Unlock it to let the next speech analysis replace it.</p>
        <button type="button" className="button small" onClick={()=>onSave(null)}>Allow reanalysis</button></details>}
      <div className="sve-actions"><button type="submit" className="button primary" aria-keyshortcuts="Control+Enter Meta+Enter" disabled={!canSave}>Save caption</button>
        <button type="button" className="button" aria-label="Cancel caption correction" onClick={onClose}>Cancel</button></div>
    </form>
  </ChatDialog>;
}
