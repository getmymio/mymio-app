'use client';

import {FileAudio,Mic,Video} from 'lucide-react';

const sources=[
  {id:'record',label:'Record microphone',detail:'Make a new recording',icon:Mic},
  {id:'upload',label:'Upload WAV',detail:'Use a short, clean clip',icon:FileAudio},
  {id:'media',label:'YouTube / media',detail:'Find speakers in a video or audio file',icon:Video},
] as const;
export type VoiceSource=typeof sources[number]['id'];

export function VoiceSourceTabs({source,disabled,onSelect}:{source:VoiceSource;disabled:boolean;onSelect:(value:VoiceSource)=>void}){
  return <div id="add-voice-sources" className="add-voice-sources" role="tablist" aria-label="Voice source">
    {sources.map(({id,label,detail,icon:Icon},index)=><button key={id} type="button" role="tab"
      id={'voice-source-tab-'+id} aria-controls={'voice-source-panel-'+id} aria-selected={id===source}
      aria-label={label} aria-describedby={'voice-source-hint-'+id} tabIndex={id===source?0:-1} disabled={disabled}
      onClick={()=>onSelect(id)} onKeyDown={event=>{
        const target=event.key==='Home'?0:event.key==='End'?sources.length-1:
          event.key==='ArrowRight'?(index+1)%sources.length:event.key==='ArrowLeft'?(index+sources.length-1)%sources.length:null;
        if(target===null)return;
        event.preventDefault();
        onSelect(sources[target].id);
        document.getElementById('voice-source-tab-'+sources[target].id)?.focus();
      }}>
      <Icon size={19} aria-hidden="true"/><span><strong>{label}</strong><small id={'voice-source-hint-'+id}>{detail}</small></span>
    </button>)}
  </div>;
}
