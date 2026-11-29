'use client';

import {Check,Mic2} from 'lucide-react';
import type {Reference,SpeechType,VoiceEmotion,VoiceSample} from '@/lib/api';
import {emotionName,speechTypeName,VOICE_EMOTIONS} from '@/lib/voice-samples';

export const PROMPT_LANGUAGES=[{id:'en',name:'English'},{id:'pl',name:'Polish'},{id:'de',name:'German'},{id:'fr',name:'French'},{id:'it',name:'Italian'},{id:'sv',name:'Swedish'},{id:'es',name:'Spanish'}] as const;
export type PromptLanguage=typeof PROMPT_LANGUAGES[number]['id'];
const prompts:Record<PromptLanguage,string>={
  en:"Welcome back. I'm glad you're here. Let's see what today brings.",
  pl:'Witaj ponownie. Cieszę się, że tu jesteś. Zobaczmy, co przyniesie dzisiejszy dzień.',
  de:'Willkommen zurück. Schön, dass du da bist. Mal sehen, was der heutige Tag bringt.',
  fr:"Bon retour parmi nous. Quel plaisir de te retrouver. Voyons ce que cette journée nous réserve.",
  it:'Bentornati. Mi fa piacere che siate qui. Vediamo cosa ci riserva questa giornata.',
  sv:'Välkommen tillbaka. Vad roligt att du är här. Vi får se vad den här dagen har att bjuda på.',
  es:'Te doy la bienvenida de nuevo. Me alegra que estés aquí. Vamos a ver qué nos trae el día de hoy.',
};
export const STARTER_STYLES:Array<{id:string;name:string;emotion:VoiceEmotion;speech_type:SpeechType;hint:string}>=[
  {id:'everyday',name:'Everyday',emotion:'neutral',speech_type:'normal',hint:'Use your relaxed, everyday voice. This makes a useful default recording.'},
  {id:'happy',name:'Happy',emotion:'happy',speech_type:'normal',hint:'Imagine greeting a friend. Let a natural smile come through without forcing it.'},
  {id:'excited',name:'Excited',emotion:'excited',speech_type:'normal',hint:'Imagine sharing good news. Add energy while keeping the words clear and your level comfortable.'},
  {id:'whisper',name:'Whisper',emotion:'neutral',speech_type:'whisper',hint:'Actually whisper the words softly and clearly. A normal recording with a Whisper label will not create that sound.'},
];
export type VoiceStyleRequest={id:string;emotion:VoiceEmotion;speech_type:SpeechType;prompt:string;name?:string;hint?:string;language?:PromptLanguage};
const chantPrompts:Record<PromptLanguage,string>={
  en:'One more time! All together! One more time! All together!',
  pl:'Jeszcze raz! Wszyscy razem! Jeszcze raz! Wszyscy razem!',
  de:'Noch einmal! Alle zusammen! Noch einmal! Alle zusammen!',
  fr:'Encore une fois ! Tous ensemble ! Encore une fois ! Tous ensemble !',
  it:'Ancora una volta! Tutti insieme! Ancora una volta! Tutti insieme!',
  sv:'En gång till! Alla tillsammans! En gång till! Alla tillsammans!',
  es:'¡Una vez más! ¡Todos juntos! ¡Una vez más! ¡Todos juntos!',
};
export function styleRequest(id:string,emotion:VoiceEmotion,speechType:SpeechType,language:PromptLanguage='en'):VoiceStyleRequest{
  if(speechType==='chant'){
    return {id,emotion,speech_type:speechType,prompt:chantPrompts[language],name:'Spoken chant take',
      hint:'Record just your voice. Speak both lines to a steady beat and repeat them. Keep the beat silent in the recording.',language};
  }
  const starter=STARTER_STYLES.find(style=>style.emotion===emotion&&style.speech_type===speechType);
  const hint=starter?.hint??`${VOICE_EMOTIONS.find(item=>item.id===emotion)?.hint??''} ${speechType==='shout'?'Project your voice comfortably; avoid clipping or straining.':speechType==='whisper'?'Whisper the words rather than only reducing the volume.':speechType==='narration'?'Read with a clear storytelling rhythm.':speechType==='conversation'?'Speak as if you are talking to one person.':'Keep the words clear and natural.'}`;
  return{id,emotion,speech_type:speechType,prompt:prompts[language],name:`${starter?.name??`${emotionName(emotion)} ${speechTypeName(speechType)}`} take`,hint,language};
}

export function VoiceStyleStarters({emotion,speechType,onChoose,disabled=false}:{emotion:VoiceEmotion;speechType:SpeechType;onChoose:(emotion:VoiceEmotion,speechType:SpeechType)=>void;disabled?:boolean}){
  return <div className="voice-style-starters" role="group" aria-label="Starter speaking styles">{STARTER_STYLES.map(style=><button key={style.id} type="button" disabled={disabled} aria-pressed={emotion===style.emotion&&speechType===style.speech_type} onClick={()=>onChoose(style.emotion,style.speech_type)}><strong>{style.name}</strong><small>{style.id==='everyday'?'Start with a default':style.id==='whisper'?'Record a real whisper':'Add a performed style'}</small></button>)}</div>;
}

export function VoiceStyleCoverage({samples,references,primaryId,saved,onCollect}:{samples:VoiceSample[];references:Reference[];primaryId:string;saved:boolean;onCollect?:(emotion:VoiceEmotion,speechType:SpeechType)=>void}){
  const found=STARTER_STYLES.map(style=>({style,sample:samples.find(sample=>sample.emotion===style.emotion&&sample.speech_type===style.speech_type)}));
  const usable=(sample:VoiceSample|undefined)=>sample?references.find(item=>item.id===sample.reference_id&&item.transcript.trim()):undefined;
  const count=found.filter(({sample})=>usable(sample)).length;
  return <section className={`voice-style-coverage ${saved?'is-saved':'is-draft'}`} aria-label={saved?'Saved speaking styles':'Draft speaking styles'}>
    <div className="voice-style-coverage-heading"><h3>{saved?'Saved speaking styles':'Speaking styles in this draft'}</h3><span>{count} of 4 starter styles have takes</span></div>
    <p>{saved?'These are the recordings in the saved profile.':'These choices are not available to Studio or Live until you save the profile.'} Starter styles are optional; use the emotion and speech type controls for more combinations.</p>
    <ul>{found.map(({style,sample})=>{const reference=usable(sample);return <li key={style.id} className={reference?'has-take':'needs-take'}><div><strong>{style.name}</strong><span>{reference?<><Check size={12}/>{saved?'Saved take':'Added to draft'}</>:sample?'Recording needs attention':'No matching take'}</span></div><small>{reference?reference.name:sample?'The recording or exact transcript is unavailable.':primaryId?'Another recording will be used as a fallback; this style is not guaranteed.':'Add a default recording, then collect this style if you need it.'}</small>{!reference&&onCollect&&<button type="button" className="text-button" onClick={()=>onCollect(style.emotion,style.speech_type)}><Mic2 size={12}/>Record {style.name.toLowerCase()} take</button>}</li>;})}</ul>
    {found.some(({style,sample})=>style.id==='whisper'&&!usable(sample))&&<p className="voice-style-gap">A normal take does not create a whisper. Record a performed whisper to give it a matching sample.</p>}
  </section>;
}
