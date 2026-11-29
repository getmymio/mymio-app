import type {Reference,SpeechType,VoiceEmotion,VoiceSample} from './api';

export const VOICE_EMOTIONS:Array<{id:VoiceEmotion;name:string;hint:string}>=[
  {id:'neutral',name:'Neutral',hint:'Your everyday voice, with a steady natural tone.'},
  {id:'happy',name:'Happy',hint:'Smile naturally and sound pleased.'},
  {id:'sad',name:'Sad',hint:'Use a soft, thoughtful tone without forcing it.'},
  {id:'angry',name:'Angry',hint:'Sound firm or frustrated; keep a comfortable recording level.'},
  {id:'excited',name:'Excited',hint:'Add energy and enthusiasm while keeping the words clear.'},
  {id:'calm',name:'Calm',hint:'Speak gently and reassuringly.'},
  {id:'tender',name:'Tender',hint:'Use a warm, affectionate tone.'},
];
export const SPEECH_TYPES:Array<{id:SpeechType;name:string}>=[
  {id:'normal',name:'Normal'},
  {id:'whisper',name:'Whisper'},
  {id:'shout',name:'Shout'},
  {id:'chant',name:'Spoken chant'},
  {id:'narration',name:'Narration'},
  {id:'conversation',name:'Conversation'},
];
export const MAX_VOICE_SAMPLES=12;
export function sampleFor(reference:Reference):VoiceSample{
  return {reference_id:reference.id,emotion:reference.emotion??'neutral',speech_type:reference.speech_type??'normal',label:reference.name,...(reference.language_id?{language_id:reference.language_id}:{})};
}
export const emotionName=(value:VoiceEmotion|undefined)=>VOICE_EMOTIONS.find(item=>item.id===value)?.name??'Neutral';
export const speechTypeName=(value:SpeechType|undefined)=>SPEECH_TYPES.find(item=>item.id===value)?.name??'Normal';
