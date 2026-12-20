'use client';

import {useEffect,useMemo,useRef,useState} from 'react';
import {mediaUrl} from '@/lib/api';
import {videoTime,type VideoDraft,type VideoRange,type VideoSource} from '@/lib/studio-video';
import {applyRoomTone,restoreRoomTone,tonePatches} from '@/lib/studio-room-tone';
import {containsSpeech,type SpeechRange} from '@/lib/studio-transcript-cuts';
import type {SpeechSequence} from './studio-speech-actions';

type Context={
  source:VideoSource;draft:VideoDraft;busy:boolean;onResequence:SpeechSequence;
};
const stamp=(r:VideoRange)=>videoTime(r.start,true)+'–'+videoTime(r.end,true);

function Listen({sourceId,track,span,cut,busy,action}:{
  sourceId:string;track:number;span:VideoRange;cut:VideoRange;busy:boolean;
  action?:()=>void;
}){
  const [url,setUrl]=useState(''),[loading,setLoading]=useState(false),[error,setError]=useState('');
  const [original,setOriginal]=useState(false);
  const [bed,setBed]=useState(false);
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>{request.current?.abort();},[]);
  useEffect(()=>()=>{if(url)URL.revokeObjectURL(url);},[url]);
  async function load(useOriginal=false){
    if(loading)return;
    const abort=new AbortController();request.current=abort;
    setLoading(true);setError('');
    const query=new URLSearchParams({track:String(track),start:String(span.start),end:String(span.end),
      cut_start:String(cut.start),cut_end:String(cut.end)});
    try{
      if(useOriginal)query.set('original','true');
      const response=await fetch(mediaUrl('/api/studio/video/sources/'+sourceId+'/room-tone?'+query),{signal:abort.signal});
      if(!response.ok){
        const data=await response.json().catch(()=>null);
        throw new Error(typeof data?.detail==='string'?data.detail:'Could not preview this recording. Select a shorter word and try again.');
      }
      const blob=await response.blob();
      if(!blob.type.startsWith('audio/'))throw new Error('No audio received. Check that Studio is up to date.');
      if(!abort.signal.aborted){
        setUrl(URL.createObjectURL(blob));setOriginal(useOriginal);
        if(!useOriginal)setBed(true);
      }
    }catch(e){
      if(!abort.signal.aborted)setError(e instanceof Error?e.message:'Could not preview room tone. Try again.');
    }finally{if(!abort.signal.aborted)setLoading(false);}
  }
  return <div className="sve-tone-listen">
    <div className="sve-actions">
      <button type="button" className="button small" aria-pressed={!!url&&original} disabled={loading||busy}
        onClick={()=>void load(true)}>Hear original</button>
      <button type="button" className="button small" aria-pressed={!!url&&!original} disabled={loading||busy}
        onClick={()=>void load()}>Preview room tone</button>
    </div>
    {loading&&<p role="status" className="sve-field-help">Preparing audio…</p>}
    {url&&<audio key={url} controls autoPlay src={url} aria-label={original?'Original preview':'Room-tone preview'}/>}
    {error&&<p role="alert" className="sve-warning">{error}</p>}
    {bed&&action&&<button type="button" className="button small primary" disabled={busy||loading} onClick={action}>Apply room tone</button>}
  </div>;
}

export function RoomToneChoice({source,draft,busy,onResequence,span}:Context&{span:SpeechRange}){
  const track=draft.exportTrack??0;
  const cuts=draft.cuts.length?draft.cuts:[{start:0,end:source.duration,key:'recording-'+source.id,title:'Recording'}];
  const clip=cuts.find(c=>(!span.cutKey||span.cutKey===c.key)&&containsSpeech(c,span));
  if(!clip)return null;
  const next=applyRoomTone(cuts,span,track);
  const issue=draft.episode?'Guest mixes use several microphones. Use a single recording for this edit.':
    (draft.analysisTrack??0)!==track?'Select the same track for transcription and export before replacing speech.':
    span.end-span.start>4||span.end-span.start<.04?'Choose between 0.04 and 4 seconds of speech.':
    next===cuts?'This selection already contains room tone. Restore it first.':
    tonePatches({...draft,cuts:next}).length>128?'Each export supports up to 128 replacements. Restore an earlier one first.':'';
  return <details className="sve-tone-choice">
    <summary>Keep picture timing</summary>
    {issue?<p className="sve-field-help">{issue}</p>:<>
      <p className="sve-field-help">Replace this sound with a nearby quiet moment. Useful off camera. Every sound on this track is replaced here, including music. Check corrected captions by hand.</p>
      <Listen key={[source.id,track,span.start,span.end,clip.key,clip.start,clip.end].join('/')}
        sourceId={source.id} track={track} span={span} cut={clip} busy={busy}
        action={()=>onResequence(next,'Room tone applied. Picture timing is unchanged. Use Undo to restore the original audio.')}/>
    </>}
  </details>;
}

export function RoomToneReview({source,draft,busy,onResequence}:Context){
  const patches=useMemo(()=>tonePatches(draft),[draft]),track=draft.exportTrack??0;
  if(!patches.length)return null;
  return <details className="sve-disclosure sve-speech-action">
    <summary>Room-tone edits <span>{patches.length}</span></summary>
    <p className="sve-field-help">These changes apply to the exported audio. The source monitor keeps the original sound.</p>
    {patches.map(span=>{
      const clip=draft.cuts[span.cut];
      return <details className="sve-tone-choice" key={[source.id,track,span.cut,span.start,span.end,clip.key,clip.start,clip.end].join('/')}>
        <summary>Cut {span.cut+1} · {stamp(span)}</summary>
        <Listen sourceId={source.id} track={track} span={span} cut={clip} busy={busy}/>
        <button type="button" className="button small" disabled={busy} onClick={()=>onResequence(
          restoreRoomTone(draft.cuts,span.cut,span,track),'Original sound restored. Use Undo to restore room tone.')}>Restore original sound</button>
      </details>;
    })}
  </details>;
}
