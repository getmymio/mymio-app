'use client';
import {useEffect,useRef,useState} from 'react';
import {api,mediaUrl,type AlertSound} from '@/lib/api';
import {useHeart} from './workspace';
import {useStreamer} from '@/lib/streamer-context';
import './alert-sounds.css';

export function AlertSounds({sounds,onChange,loading,error,retry}:{sounds:AlertSound[];onChange:(sounds:AlertSound[])=>void;loading:boolean;error:string;retry:()=>void}){
  const {health,notify}=useHeart(),{settings,setSettings,savedSettings,loaded}=useStreamer();
  const [busy,setBusy]=useState(false),[issue,setIssue]=useState(''),[confirmDelete,setConfirmDelete]=useState(false);
  const [libraryId,setLibraryId]=useState('');
  const input=useRef<HTMLInputElement>(null);
  const current=sounds.find(sound=>sound.id===settings.alert_sound_id);
  const editing=sounds.find(sound=>sound.id===libraryId)??current??sounds[0];
  async function upload(file:File){
    if(busy)return;setIssue('');setBusy(true);
    try{
      if(file.size>4*1024*1024)throw new Error('Choose a WAV file smaller than 4 MB.');
      const form=new FormData();form.append('file',file);
      const sound=await api<AlertSound>('/api/live/sounds',{method:'POST',body:form});
      onChange([...sounds,sound]);setLibraryId(sound.id);setSettings(previous=>({...previous,alert_sound_id:sound.id}));
      notify('Sound uploaded. Save Streamer changes to use it for future donations.');
    }catch(failure){setIssue(failure instanceof Error?failure.message:'The sound could not be uploaded.');}
    finally{setBusy(false);if(input.current)input.current.value='';}
  }
  async function remove(sound:AlertSound){
    if(busy)return;setIssue('');setBusy(true);
    try{await api(`/api/live/sounds/${encodeURIComponent(sound.id)}`,{method:'DELETE'});onChange(sounds.filter(item=>item.id!==sound.id));setSettings(previous=>({...previous,alert_sound_id:previous.alert_sound_id===sound.id?null:previous.alert_sound_id}));setConfirmDelete(false);notify('Alert sound removed.');}
    catch(failure){setIssue(failure instanceof Error?failure.message:'The sound could not be removed.');}
    finally{setBusy(false);}
  }
  const savedInUse=editing&&(savedSettings.alert_sound_id===editing.id||[...savedSettings.rules,...settings.rules].some(rule=>rule.sound_id===editing.id));
  return <section className="alert-sounds" aria-label="Donation alert sound"><h3>Sound before speech</h3><p>Optional. Upload an uncompressed WAV up to 10 seconds and 4 MB. It plays once before a donation is read. Amount rules can choose a different sound.</p>
    {error&&<p className="notice error-text" role="alert">{error} <button type="button" className="text-button" onClick={retry}>Retry</button></p>}{issue&&<p className="notice error-text" role="alert">{issue}</p>}
    <div className="alert-sounds-controls"><label>Default alert sound<select aria-label="Default alert sound" disabled={!health||!loaded||loading||busy||Boolean(error)} value={settings.alert_sound_id??''} onChange={event=>{setConfirmDelete(false);setSettings(previous=>({...previous,alert_sound_id:event.target.value||null}));}}><option value="">No sound</option>{settings.alert_sound_id&&!current&&<option value={settings.alert_sound_id}>Unavailable sound</option>}{sounds.map(sound=><option key={sound.id} value={sound.id}>{sound.name} · {sound.duration.toFixed(1)} s</option>)}</select></label>
    <button type="button" className="button" disabled={!health||!loaded||loading||Boolean(error)||busy||sounds.length>=20} onClick={()=>input.current?.click()}>{busy?'Working…':'Upload WAV sound'}</button><input ref={input} type="file" accept=".wav,audio/wav" hidden onChange={event=>{const file=event.target.files?.[0];if(file)void upload(file);}}/></div>
    {editing&&<details className="spaced"><summary>Preview and manage sounds</summary>
      <label>Library sound<select aria-label="Library sound" disabled={busy} value={editing.id} onChange={event=>{setLibraryId(event.target.value);setConfirmDelete(false);setIssue('');}}>{sounds.map(sound=><option key={sound.id} value={sound.id}>{sound.name}</option>)}</select></label>
      <div className="alert-sounds-preview"><SoundLevel key={editing.id} sound={editing} disabled={!health||busy||loading} onBusy={setBusy} onSaved={updated=>onChange(sounds.map(sound=>sound.id===updated.id?updated:sound))}/>
      <button type="button" className="text-button" disabled={busy} onClick={()=>setConfirmDelete(true)}>Delete this sound</button>{confirmDelete&&<div role="group" aria-label="Confirm sound deletion"><p>{savedInUse?'Choose a different sound in each saved rule that uses this one and save your changes before deleting it.':'Delete '+editing.name+'? Pending alerts using this sound must finish first.'}</p><button type="button" className="button small" onClick={()=>setConfirmDelete(false)}>Cancel</button><button type="button" className="button small" disabled={busy||Boolean(savedInUse)} onClick={()=>void remove(editing)}>Delete sound</button></div>}</div>
    </details>}
    {loading&&<p role="status">Loading saved sounds…</p>}
  </section>;
}

function SoundLevel({sound,disabled,onBusy,onSaved}:{sound:AlertSound;disabled:boolean;onBusy:(value:boolean)=>void;onSaved:(value:AlertSound)=>void}){
  const saved=sound.volume??1;
  const [level,setLevel]=useState(saved),[message,setMessage]=useState(''),[error,setError]=useState('');
  const audio=useRef<HTMLAudioElement>(null);
  useEffect(()=>{if(audio.current)audio.current.volume=level;},[level]);
  async function save(){
    onBusy(true);setError('');setMessage('');
    try{
      const result=await api<AlertSound>(`/api/live/sounds/${encodeURIComponent(sound.id)}`,{method:'PATCH',body:JSON.stringify({volume:level})});
      onSaved(result);setLevel(result.volume??1);setMessage('Volume saved for future donations.');
    }catch(e){setError(e instanceof Error?e.message:'Could not save the sound volume. Try again.');}
    finally{onBusy(false);}
  }
  return <><audio ref={audio} controls preload="none" src={mediaUrl(sound.audio_url)} aria-label="Preview alert sound" onVolumeChange={event=>setLevel(event.currentTarget.volume)}/>
    <label>Intro volume<input type="range" min="0" max="100" step="1" value={Math.round(level*100)} disabled={disabled} onChange={event=>{setLevel(Number(event.target.value)/100);setMessage('');}}/><output>{Math.round(level*100)}%</output></label>
    <button type="button" className="button small" disabled={disabled||level===saved} onClick={()=>void save()}>Save sound volume</button>
    <p>At 0%, speech starts immediately. Queued donations keep the volume they received.</p>
    {error&&<p role="alert" className="field-error">{error}</p>}{message&&<p role="status">{message}</p>}
  </>;
}
