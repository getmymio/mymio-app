'use client';
import {ArrowRight,Check,Film} from 'lucide-react';
import {useInterfaceMode} from './interface-mode';

type Props={videoName:string|null;scriptLength:number;voiceName:string|null;checking:boolean;hasAudio:boolean;busy:boolean;ready:boolean;onChooseVideo:()=>void;onWriteScript:()=>void};

export function StudioWorkflow({videoName,scriptLength,voiceName,checking,hasAudio,busy,ready,onChooseVideo,onWriteScript}:Props){
  const {advanced}=useInterfaceMode();
  const current=!scriptLength?1:!voiceName?2:3;
  return <nav className="studio-workflow" aria-label="Project workflow" aria-busy={!ready}><ol>
    <li><button type="button" disabled={!ready} aria-current={current===1?'step':undefined} onClick={onWriteScript}><span className="studio-workflow-number">1</span><span><strong>Write your script</strong><small>{scriptLength?`${scriptLength.toLocaleString()} characters`:'Start with the words to speak'}</small></span><ArrowRight size={14}/></button></li>
    <li><a href="#studio-project-voice" aria-current={current===2?'step':undefined}><span className="studio-workflow-number">2</span><span><strong>Choose your voice</strong><small>{checking?'Checking saved voices…':voiceName||'Choose a profile or recording'}</small></span><ArrowRight size={14}/></a></li>
    <li><a href={advanced?hasAudio?'#studio-project-output':'#studio-quick-test':hasAudio?'#studio-listen-download':'#studio-simple-generate'} aria-current={current===3?'step':undefined}><span className="studio-workflow-number">3</span><span><strong>{advanced?'Preview & export':hasAudio?'Listen & download':'Generate voiceover'}</strong><small>{busy?'Generating your speech…':hasAudio?'Audio ready · press Play':advanced?'Quick test, then compile for captions':'Hear your words, then download'}</small></span><ArrowRight size={14}/></a></li>
  </ol><button type="button" className="studio-workflow-video" disabled={!ready} onClick={onChooseVideo}>{videoName?<Check size={16}/>:<Film size={16}/>}<strong>{videoName?'Video added':'Add a video'}</strong><span>{videoName||'Optional · MP4 or WebM'}</span><ArrowRight size={14}/></button></nav>;
}
