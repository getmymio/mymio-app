'use client';

import {useEffect,useRef,useState} from 'react';
import {ChatDialog} from './chat-dialog';
import {videoTime,type VideoCue} from '@/lib/studio-video';

export function StudioCaptionDialog({cue,index,onSave,onClose}:{cue:VideoCue;index:number;onSave:(text:string|null)=>void;onClose:()=>void}){
  const [text,setText]=useState(cue.text);
  const field=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>{field.current?.focus({preventScroll:true});},[]);
  const original=cue.editedFrom;
  const canSave=Boolean(text.trim())&&text.trim()!==cue.text;
  return <ChatDialog id="studio-caption-correction" title={'Correct caption '+(index+1)} eyebrow="STUDIO" size="compact"
    description={videoTime(cue.start,true)+' – '+videoTime(cue.end,true)+' in the recording'} closeLabel="Close caption editor" onClose={onClose}>
    <form className="sve-caption-form" onSubmit={event=>{event.preventDefault();if(canSave)onSave(text.trim());}}>
      <label>Caption text<textarea ref={field} rows={3} maxLength={500} value={text} onChange={event=>setText(event.target.value)}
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
