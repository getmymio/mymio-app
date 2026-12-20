import type {Profile,SpeechType,Synthesis,VoiceEmotion,VoiceSample} from './api';
import {isFishActingCue,type DeliveryIntonation,type DeliveryPlan,type FishActingCue} from './speech-expression';
import {SPEECH_TYPES,VOICE_EMOTIONS} from './voice-samples';
import {maskSpeechBoundaries} from './speech-controls';
import {canonicalLanguageId} from './language-codes';

export type DeliveryMode='natural'|'automatic'|'manual';
export type DeliveryLanguage='auto'|'en'|'pl'|'de'|'fr'|'it'|'sv'|'es';
export type DeliveryPace='slow'|'normal'|'brisk';
export const MAX_DELIVERY_GROUPS=24;
export type DeliveryChoice={text:string;emotion:VoiceEmotion;speech_type:SpeechType;pace:DeliveryPace;intonation?:DeliveryIntonation;pause_after_ms?:number;acting_cue?:FishActingCue};
export type DeliveryDraft={mode:DeliveryMode;language:DeliveryLanguage;text:string;segments:DeliveryChoice[];prepared:boolean;analysis?:{source:DeliveryPlan['source'];reason:string|null;model_id:string|null;planner_version?:number}};
export type ExpressiveAudio=Synthesis&{delivery_plan?:DeliveryPlan};
export const DELIVERY_LANGUAGES:Array<{id:DeliveryLanguage;name:string}>=[{id:'auto',name:'Automatic / mixed languages'},{id:'en',name:'English'},{id:'pl',name:'Polish'},{id:'de',name:'German'},{id:'fr',name:'French'},{id:'it',name:'Italian'},{id:'sv',name:'Swedish'},{id:'es',name:'Spanish'}];

export function initialDeliveryDraft(text:string,mode:DeliveryMode='natural'):DeliveryDraft{
  return {mode,language:'auto',text,segments:mode==='manual'&&text.trim()?phraseDeliveryChoices(text):[],prepared:mode==='manual'&&Boolean(text.trim())};
}
export function punctuationDelivery(text:string):Pick<DeliveryChoice,'intonation'|'pause_after_ms'>{
  const ending=text.replace(/[\s"”’\)\]]+$/u,''),punctuation=ending.match(/[.!?…。！？,;:，；：]+$/u)?.[0]??'';
  const intonation=/[?？]/u.test(punctuation)?'question':/[!！]/u.test(punctuation)?'exclamation':'statement';
  const pause_after_ms=punctuation.includes('...')||punctuation.includes('…')?480:/[,，]$/u.test(punctuation)?180:/[;；:：]$/u.test(punctuation)?260:intonation==='question'?240:punctuation?200:text.slice(-3).includes('\n')?240:0;
  return {intonation,pause_after_ms};
}
/** Keep every character, including the space after each clause, in its group. */
export function phraseDeliveryChoices(text:string):DeliveryChoice[]{
  if(!text.trim())return [];
  const clauses:string[]=[];let start=0;
  for(const match of maskSpeechBoundaries(text).matchAll(/[.!?。！？,，;；:：…]+(?:["'”’»\)\]]+)?(?:\s+|$)/gu)){
    const end=match.index!+match[0].length;
    if(text.slice(start,end).trim()){clauses.push(text.slice(start,end));start=end;}
  }
  if(start<text.length){const tail=text.slice(start);if(!tail.trim()&&clauses.length)clauses[clauses.length-1]+=tail;else clauses.push(tail);}
  const pieces:string[]=[];
  for(const clause of clauses){
    const words=Array.from(maskSpeechBoundaries(clause).matchAll(/\S+(?:\s+|$)/gu));let at=0,index=0;
    while(words.length-index>12){
      const group=words[index+7],end=group.index!+group[0].length;
      pieces.push(clause.slice(at,end));at=end;index+=8;
    }
    if(clause.slice(at).trim())pieces.push(clause.slice(at));
    else if(pieces.length)pieces[pieces.length-1]+=clause.slice(at);
  }
  // Balance very long scripts across the cap, without a discarded/huge tail.
  const groups=pieces.length>MAX_DELIVERY_GROUPS?Array.from({length:MAX_DELIVERY_GROUPS},(_,index)=>pieces.slice(Math.floor(index*pieces.length/MAX_DELIVERY_GROUPS),Math.floor((index+1)*pieces.length/MAX_DELIVERY_GROUPS)).join('')):pieces;
  return groups.map(text=>{
    const cue=punctuationDelivery(text);
    return {text,emotion:cue.intonation==='exclamation'?'excited':'neutral',speech_type:cue.intonation==='question'?'conversation':'normal',pace:cue.intonation==='exclamation'?'brisk':'normal',...cue};
  });
}
export function readDeliveryDraft(raw:unknown):DeliveryDraft|null{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const value=raw as Record<string,unknown>;
  if(!['natural','automatic','manual'].includes(String(value.mode))||!DELIVERY_LANGUAGES.some(language=>language.id===value.language)||typeof value.text!=='string'||value.text.length>20000||!Array.isArray(value.segments)||value.segments.length>MAX_DELIVERY_GROUPS)return null;
  const segments:DeliveryChoice[]=[];
  for(const item of value.segments){
    if(!item||typeof item!=='object'||typeof item.text!=='string'||!item.text.trim()||!VOICE_EMOTIONS.some(option=>option.id===item.emotion)||!SPEECH_TYPES.some(option=>option.id===item.speech_type)||!['slow','normal','brisk'].includes(item.pace))return null;
    if(item.intonation!==undefined&&!['statement','question','exclamation'].includes(item.intonation))return null;
    if(item.pause_after_ms!==undefined&&(!Number.isInteger(item.pause_after_ms)||item.pause_after_ms<0||item.pause_after_ms>1200))return null;
    segments.push({text:item.text,emotion:item.emotion,speech_type:item.speech_type,pace:item.pace,...(item.intonation!==undefined?{intonation:item.intonation}:{}),...(item.pause_after_ms!==undefined?{pause_after_ms:item.pause_after_ms}:{}),...(isFishActingCue(item.acting_cue)?{acting_cue:item.acting_cue}:{})});
  }
  const prepared=value.prepared===true&&segments.length>0&&segments.map(item=>item.text).join('')===value.text;
  const result:DeliveryDraft={mode:value.mode as DeliveryMode,language:value.language as DeliveryLanguage,text:value.text,segments,prepared};
  if(value.analysis&&typeof value.analysis==='object'){
    const analysis=value.analysis as Record<string,unknown>;
    if(['llm','punctuation','neutral','off','natural','manual'].includes(String(analysis.source)))result.analysis={source:analysis.source as DeliveryPlan['source'],reason:typeof analysis.reason==='string'?analysis.reason:null,model_id:typeof analysis.model_id==='string'?analysis.model_id:null,...(typeof analysis.planner_version==='number'&&Number.isInteger(analysis.planner_version)?{planner_version:analysis.planner_version}:{})};
  }
  return result;
}
export function deliveryReady(text:string,value:DeliveryDraft){
  return value.mode==='natural'||Boolean(value.prepared&&value.text===text&&value.segments.length>0&&value.segments.length<=MAX_DELIVERY_GROUPS&&value.segments.map(item=>item.text).join('')===text);
}
export function deliveryRequest(text:string,profileId:string,value:DeliveryDraft){
  // Reuse explicitly prepared suggestions as manual instructions. Rendering
  // must not run the language model again or silently change a chosen style.
  const ready=deliveryReady(text,value);
  return {text,profile_id:profileId,language:value.language,mode:value.mode==='natural'?'natural':ready?'manual':value.mode,
    ...(value.mode!=='natural'&&ready?{segments:value.segments.map(({text,emotion,speech_type,pace,intonation,pause_after_ms,acting_cue})=>({
      text,emotion,speech_type,pace,intonation,pause_after_ms,acting_cue,
    }))}:{})};
}
export function choicesFromPlan(plan:DeliveryPlan,text:string):DeliveryChoice[]{
  const choices=plan.segments.map(item=>({text:item.text,emotion:item.emotion,speech_type:item.speech_type,pace:item.pace??'normal',...(item.intonation!==undefined?{intonation:item.intonation}:{}),...(item.pause_after_ms!==undefined?{pause_after_ms:item.pause_after_ms}:{}),...(isFishActingCue(item.acting_cue)?{acting_cue:item.acting_cue}:{})}));
  if(!choices.length||choices.length>MAX_DELIVERY_GROUPS||choices.map(item=>item.text).join('')!==text)throw new Error('Heart returned sections that do not preserve the complete script. Your existing choices are kept.');
  return choices;
}
export function splitDeliverySection(text:string):[string,string]|null{
  const boundaries:number[]=[];
  const graphemeBoundaries=new Set(Array.from(new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(text),part=>part.index));
  graphemeBoundaries.add(text.length);
  const punctuation:number[]=[];
  for(const match of maskSpeechBoundaries(text).matchAll(/[.!?。！？,，;；:：…]+(?:["'”’»\)\]]+)?\s*|\s+/gu)){
    const boundary=match.index!+match[0].length;
    if(graphemeBoundaries.has(boundary)&&text.slice(0,boundary).trim()&&text.slice(boundary).trim()){boundaries.push(boundary);if(/[.!?。！？,，;；:：…]/u.test(match[0]))punctuation.push(boundary);}
  }
  if(!boundaries.length)return null;
  const boundary=(punctuation.length?punctuation:boundaries).sort((a,b)=>Math.abs(a-text.length/2)-Math.abs(b-text.length/2))[0];
  return [text.slice(0,boundary),text.slice(boundary)];
}
export function matchedDeliverySample(profile:Profile,emotion:VoiceEmotion,speechType:SpeechType,language?:string,natural=false){
  let samples=(profile.samples??[]).filter(take=>take.reference_id===profile.reference_id||!profile.pending_speaker_references?.includes(take.reference_id));
  const primary:VoiceSample=samples.find(item=>item.reference_id===profile.reference_id)??{reference_id:profile.reference_id,emotion:'neutral',speech_type:'normal'};
  const everyday=(item:VoiceSample)=>(item.emotion??'neutral')==='neutral'&&(item.speech_type??'normal')==='normal';
  if(!samples.some(item=>item.reference_id===primary.reference_id))samples.push(primary);
  if(natural&&everyday(primary))samples=[primary,...samples.filter(item=>item.reference_id!==primary.reference_id)];
  let fallback=primary;
  const target=canonicalLanguageId(language);
  if(target&&target!=='auto'){
    const matching=samples.filter(item=>canonicalLanguageId(item.language_id)===target);
    if(matching.length){samples=matching;fallback=matching.find(everyday)??primary;}
    else if(natural)return {sample:primary,fallback:true};
  }else if(natural)return {sample:primary,fallback:true};
  const exact=samples.find(item=>(item.emotion??'neutral')===emotion&&(item.speech_type??'normal')===speechType);
  if(exact)return {sample:exact,fallback:false};
  if(emotion==='neutral'&&speechType==='normal')return {sample:fallback,fallback:true};
  const ordinary=new Set<SpeechType>(['normal','conversation','narration']);
  const emotional=ordinary.has(speechType)?samples.find(item=>(item.emotion??'neutral')===emotion&&ordinary.has(item.speech_type??'normal')):undefined;
  const neutralDelivery=samples.find(item=>(item.emotion??'neutral')==='neutral'&&(item.speech_type??'normal')===speechType);
  const chant=speechType==='chant'?samples.find(item=>item.speech_type==='chant'):undefined;
  const mood=samples.find(item=>(item.emotion??'neutral')===emotion&&(item.speech_type??'normal')==='normal');
  return {sample:emotional??neutralDelivery??chant??mood??fallback,fallback:true};
}
