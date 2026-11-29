'use client';
import {ArrowRight} from 'lucide-react';
import type {Profile} from '@/lib/api';

export function StudioSavedVoiceShortcut({profile,disabled,onChoose}:{profile:Profile|null;disabled:boolean;onChoose:(id:string)=>void}){
  if(!profile)return null;
  return <div className="studio-saved-voice-shortcut">
    <p>Custom settings use this project’s current reference and model. Your saved voice includes its matching recordings, model, pace and generation preferences.</p>
    <button type="button" className="button full" disabled={disabled} onClick={()=>onChoose(profile.id)}>Use saved voice: {profile.name}<ArrowRight size={15}/></button>
  </div>;
}
