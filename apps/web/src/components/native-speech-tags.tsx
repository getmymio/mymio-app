'use client';
import {appendNativeSpeechTag,nativeSpeechTags} from '@/lib/native-speech-tags';

export function NativeSpeechTags({text,onChange,disabled=false,maximum=5000}:{text:string;onChange:(text:string)=>void;disabled?:boolean;maximum?:number}){
  return <details className="spaced native-speech-tags"><summary>Insert a vocal sound</summary>
    <p className="muted">These 13 native sounds can be added to your text. Emotions such as happy or sad use your recorded speaking styles, rather than emotion tags.</p>
    <div role="group" aria-label="Native speech sounds" style={{display:'flex',flexWrap:'wrap',gap:6}}>
      {nativeSpeechTags.map(([name,label])=>{const next=appendNativeSpeechTag(text,name,maximum);return <button key={name} type="button" className="button small" aria-label={`Insert ${name} sound`} title={`[${name}]`} disabled={disabled||next===text} onClick={()=>onChange(next)}>{label}</button>;})}
    </div><small>Sounds are appended to this draft only. Preview them with your selected voice.</small>
  </details>;
}
