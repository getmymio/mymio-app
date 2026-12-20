'use client';
import {MicOff,X} from 'lucide-react';
import {disarmVoiceCommand,dismissVoiceNotice,useStudioVoiceCommand} from '@/lib/studio-voice-command';

export function WorkspaceVoiceCommand(){
  const voice=useStudioVoiceCommand();
  if(voice.stage==='off'){
    if(!voice.problem&&!voice.message)return null;
    const text=voice.problem||voice.message;
    return <div className="workspace-voice-command" role="status">
      <span title={text}>{voice.problem?'Voice trigger stopped':'Recording confirmed'}</span>
      <button type="button" className="icon-button" title={text+' Dismiss.'} aria-label="Dismiss voice command notice" onClick={dismissVoiceNotice}><X size={13}/></button>
    </div>;
  }
  const label=voice.stage==='saving'?'Saving replay…':voice.stage==='listening'?
    (voice.mode==='captions'?'Live microphone on':voice.message.startsWith('Replay saved')?'Listening · replay saved':'Voice trigger on'):'Arming microphone…';
  return <div className="workspace-voice-command" title={voice.problem||voice.message}>
    <span role="status">{label}</span><button type="button" className="icon-button" title="Disarm microphone" aria-label="Disarm microphone" onClick={disarmVoiceCommand}><MicOff size={14}/></button>
  </div>;
}
