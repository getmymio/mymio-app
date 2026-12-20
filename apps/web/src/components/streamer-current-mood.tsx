'use client';

import {useEffect,useState,type FormEvent} from 'react';
import {api} from '@/lib/api';
import {DEFAULT_FISH_MOOD_INTENSITY,fishMoodSummary,type FishMoodSettings} from '@/lib/speech-expression';
import {FishMoodControls} from './fish-mood-controls';

const settingsPath='/api/speech-expression/settings';
const moodValues=(settings:FishMoodSettings):Required<FishMoodSettings>=>({mood:settings.mood??'balanced',mood_intensity:settings.mood_intensity??DEFAULT_FISH_MOOD_INTENSITY});
type MoodDraft={saved:Required<FishMoodSettings>;draft:Required<FishMoodSettings>};
const edited=({saved,draft}:MoodDraft)=>draft.mood!==saved.mood||draft.mood_intensity!==saved.mood_intensity;

export function StreamerCurrentMood({online}:{online:boolean}){
  const [open,setOpen]=useState(false),[settings,setSettings]=useState<MoodDraft|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [attempt,setAttempt]=useState(0);
  const {saved,draft}=settings??{};
  const changed=Boolean(settings&&edited(settings));

  useEffect(()=>{
    if(!open||!online)return;
    const request=new AbortController(),signal=AbortSignal.any([request.signal,AbortSignal.timeout(8000)]);
    setError('');
    void api<FishMoodSettings>(settingsPath,{signal}).then(value=>{
      const next=moodValues(value);
      if(!request.signal.aborted)setSettings(current=>({saved:next,draft:current&&edited(current)?current.draft:next}));
    }).catch(()=>{if(!request.signal.aborted)setError('Could not load the current mood. Try again.');});
    return()=>request.abort();
  },[open,online,attempt]);

  async function apply(event:FormEvent){
    event.preventDefault();
    if(!online||!draft||!changed||busy)return;
    setBusy(true);setError('');setNotice('');
    try{
      const result=moodValues(await api<FishMoodSettings>(settingsPath,{method:'PATCH',body:JSON.stringify(draft),signal:AbortSignal.timeout(8000)}));
      setSettings({saved:result,draft:result});setNotice('Mood applied to new alerts.');
    }catch(failure){setError(failure instanceof Error&&failure.name!=='TimeoutError'?failure.message:'Mymio could not confirm the mood change. Reopen Current mood to check the saved value.');}
    finally{setBusy(false);}
  }

  return <details className="streamer-fish-mood" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Current mood{saved?` · ${fishMoodSummary(saved)}`:''}</summary>
    <form onSubmit={event=>void apply(event)} aria-label="Live speech mood">
      {!online&&<p role="status">Connect to Mymio to change the stream mood.</p>}
      {online&&!draft&&!error&&<p role="status">Loading current mood…</p>}
      {draft&&<><FishMoodControls value={draft} onChange={next=>{setSettings(current=>current?{...current,draft:moodValues(next)}:null);setNotice('');}} disabled={!online||busy}/>
        <button className="button small" type="submit" disabled={!online||!changed||busy}>{busy?'Applying mood…':'Apply mood'}</button>
      </>}
      {error&&<p role="alert">{error} {!draft&&<button className="text-button" type="button" onClick={()=>setAttempt(current=>current+1)}>Retry loading mood</button>}</p>}
      {notice&&<p role="status">{notice}</p>}
    </form>
  </details>;
}
