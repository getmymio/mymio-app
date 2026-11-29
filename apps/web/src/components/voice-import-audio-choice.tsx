'use client';

import {useState} from 'react';
import {mediaUrl} from '@/lib/api';
import {importLanguages,importTime,rangeProblem,type AudioChannel,type ImportSource} from '@/lib/voice-import';

const roleNames:Record<string,string>={original:'Original audio',description:'Audio description',commentary:'Commentary','auto-dubbed':'Automatic dub',dubbed:'Dubbed audio'};

export function ImportAudioChoice({source,start,end,disabled,onChange}:{source:ImportSource;start:number;end:number;disabled:boolean;onChange:(value:ImportSource)=>void}) {
  const [audition,setAudition]=useState('');
  const [failed,setFailed]=useState('');
  const [ready,setReady]=useState('');
  const tracks=source.audio_tracks??[];
  const selected=tracks.find(row=>row.index===(source.audio_track??(source.kind==='youtube'&&tracks.length>1?undefined:0)));
  const channels=selected?.channels_available??(selected?.channels===2?['left','right'] as AudioChannel[]:[]);
  if(!tracks.length)return null;
  const valid=!rangeProblem(source,String(start),String(end));
  const query=new URLSearchParams({start:String(start),end:String(end)});
  if(selected)query.set('audio_track',String(selected.index));
  if(source.audio_channel)query.set('audio_channel',source.audio_channel);
  if(selected?.format_id)query.set('audio_format',selected.format_id);
  if(selected?.selection_key)query.set('audio_track_key',selected.selection_key);
  const url=mediaUrl(`/api/voice-import/sources/${encodeURIComponent(source.id)}/audition?${query}`);
  return <section aria-label="Source audio" className="voice-import-source-card">
    <h3>Choose the speaker’s audio</h3>
    {tracks.length===1&&!channels.length&&<p>Select Listen to check the recording before continuing.</p>}
    <div className="voice-import-grid">
      {tracks.length>1&&<label>Audio track<select disabled={disabled} value={selected?.index??''} onChange={e=>onChange({...source,audio_track:Number(e.target.value),audio_channel:null,audio_start:undefined,audio_end:undefined})}>
        {!selected&&<option disabled value="">Choose the intended audio track</option>}
        {tracks.map(row=><option key={row.index} value={row.index}>{[`Track ${row.index+1}`,row.role&&roleNames[row.role],row.title,row.language&&row.language!=='und'?(importLanguages.find(language=>language.id===row.language)?.name??row.language):null,row.channels===1?'mono':row.channels===2?'stereo':null].filter(Boolean).join(' · ')}</option>)}
      </select></label>}
      {selected&&channels.length>0&&<label>Microphone channel<select disabled={disabled} value={source.audio_channel??''} onChange={e=>onChange({...source,audio_channel:channels.find(channel=>channel===e.target.value)??null})}>
        <option value="">{selected.channels===2?'Automatic stereo':'Automatic mix'}</option>{channels.map(channel=><option key={channel} value={channel}>{channel==='center'?'Centre dialogue only':channel==='left'?'Left microphone only':'Right microphone only'}</option>)}
      </select><small>Listen to the channel carrying the speaker you want to save.</small></label>}
    </div>
    {selected&&audition!==url&&<button type="button" className="button small" disabled={disabled||!valid} onClick={()=>{setFailed('');setReady('');setAudition(url)}}>Listen from {importTime(start)}</button>}
    {selected&&audition===url&&<>
      {ready!==url&&<div className="voice-import-inline-actions"><p role="status">Preparing a short excerpt…</p><button type="button" className="text-button" onClick={()=>setAudition('')}>Cancel listening</button></div>}
      <audio key={url} controls autoPlay aria-label="Selected source audio" src={url} onCanPlay={()=>setReady(url)} onError={()=>{setFailed(url);setAudition('')}}/>
    </>}
    {selected&&failed===url&&<p role="alert">This excerpt could not be played. Check the range and try listening again.</p>}
  </section>;
}
