'use client';

import {useEffect,useRef,useState} from 'react';
import {Volume2} from 'lucide-react';
import {api,type AlertSound} from '@/lib/api';
import {defaultRecordingCue,previewRecordingCue,readRecordingCue,saveRecordingCue,stopRecordingCue,type RecordingCue} from '@/lib/studio-recording-cue';

const soundsPath='/api/live/sounds';

export function StudioRecordingCueSettings({armed}:{armed:boolean}){
  const [open,setOpen]=useState(false);
  const [cue,setCue]=useState(defaultRecordingCue);
  const [sounds,setSounds]=useState<AlertSound[]>([]);
  const [loading,setLoading]=useState(false);
  const [uploading,setUploading]=useState(false);
  const [error,setError]=useState('');
  const input=useRef<HTMLInputElement>(null);

  useEffect(()=>{setCue(readRecordingCue());},[]);
  useEffect(()=>{
    if(!open)return;
    const request=new AbortController();
    setLoading(true);
    void api<AlertSound[]>(soundsPath,{signal:request.signal,cache:'no-store'})
      .then(value=>{if(!request.signal.aborted)setSounds(Array.isArray(value)?value:[]);})
      .catch(()=>{if(!request.signal.aborted)setError('Saved sounds could not be loaded. Reopen this section to try again.');})
      .finally(()=>{if(!request.signal.aborted)setLoading(false);});
    return ()=>request.abort();
  },[open]);

  function choose(next:RecordingCue){
    saveRecordingCue(next);
    setCue(next);
  }

  async function upload(file:File){
    if(armed||uploading)return;
    setError('');
    if(file.size>4*1024*1024){setError('Choose a WAV file no larger than 4 MB.');return;}
    const data=new FormData();
    data.append('file',file);
    setUploading(true);
    try{
      const saved=await api<AlertSound>(soundsPath,{method:'POST',body:data});
      setSounds(previous=>[...previous.filter(sound=>sound.id!==saved.id),saved]);
      choose({...readRecordingCue(),sound:saved.id});
    }catch(reason){
      setError(reason instanceof Error?reason.message:'Could not save this sound. Choose an uncompressed WAV up to 10 seconds.');
    }finally{setUploading(false);}
  }

  const chosen=sounds.find(sound=>sound.id===cue.sound);
  const isCustom=cue.sound!=='builtin'&&cue.sound!=='off';
  const name=cue.sound==='builtin'?'Record video':cue.sound==='off'?'Off':chosen?.name??'Custom sound';
  return <details className="studio-recording-cue" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Volume2 size={15}/>Confirmation sound <span>{name}</span></summary>
    {open&&<div className="studio-recording-cue-options">
      <p>Plays on this computer when the voice command starts an OBS recording.</p>
      <fieldset disabled={armed||uploading}>
        <label>Sound<select aria-label="Confirmation sound" value={cue.sound} onChange={event=>{
          stopRecordingCue();setError('');choose({...cue,sound:event.target.value});
        }}>
          <option value="builtin">Record video (built-in)</option>
          <option value="off">No sound</option>
          {isCustom&&!chosen&&<option value={cue.sound}>{loading?'Loading custom sound…':'Unavailable custom sound'}</option>}
          {sounds.map(sound=><option value={sound.id} key={sound.id}>{sound.name}</option>)}
        </select></label>
        <div className="studio-cue-volume">
          <label>Cue volume<input type="range" min={0} max={100} value={Math.round(cue.volume*100)} onChange={event=>choose({...cue,volume:Number(event.target.value)/100})}/></label>
          <output>{Math.round(cue.volume*100)}%</output>
        </div>
        <div className="studio-voice-actions">
          <button type="button" className="button small" disabled={cue.sound==='off'||cue.volume===0||isCustom&&!chosen}
            onClick={()=>{setError('');void previewRecordingCue(cue).catch(()=>setError('Could not play this sound. Check your audio output and try again.'));}}>Preview sound</button>
          <button type="button" className="button small" disabled={loading||sounds.length>=20} onClick={()=>input.current?.click()}>{uploading?'Uploading…':'Upload WAV'}</button>
          <input ref={input} type="file" accept=".wav,audio/wav" hidden onChange={event=>{
            const file=event.currentTarget.files?.[0];
            event.currentTarget.value='';
            if(file)void upload(file);
          }}/>
        </div>
      </fieldset>
      <small>{armed?'Disarm voice capture to preview or change the cue.':'Choose a saved sound or upload an uncompressed WAV of up to 10 seconds and 4 MB.'}</small>
      {error&&<p role="alert">{error}</p>}
    </div>}
  </details>;
}
