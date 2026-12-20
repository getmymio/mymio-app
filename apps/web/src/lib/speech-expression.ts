import type {VoiceEmotion,SpeechType} from './api';
export type DeliveryIntonation='statement'|'question'|'exclamation';
export type SpeechPreviewQuality='fast'|'balanced'|'profile';
export type SpeechRenderGrouping='precise'|'fluent';
export const FISH_MOODS={balanced:'Balanced',warm:'Warm',cheerful:'Cheerful',calm:'Calm',tense:'Tense',playful:'Playful',irritated:'Irritated',dramatic:'Dramatic'} as const;
export const DEFAULT_FISH_MOOD_INTENSITY=60;
export type FishMood=keyof typeof FISH_MOODS;
export type FishMoodSettings={mood?:FishMood;mood_intensity?:number};
export function isFishMood(value:unknown):value is FishMood{
  return typeof value==='string'&&Object.hasOwn(FISH_MOODS,value);
}
export function isFishMoodIntensity(value:unknown):value is number{
  return typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<=100;
}
export function fishMoodSummary(value?:FishMoodSettings|null):string{
  const mood=value?.mood??'balanced',intensity=value?.mood_intensity??DEFAULT_FISH_MOOD_INTENSITY;
  return mood==='balanced'?FISH_MOODS.balanced:`${FISH_MOODS[mood]} · ${intensity}%`;
}
export function withoutFishMood<T extends object>(value:T):Omit<T,keyof FishMoodSettings>{
  const {mood,mood_intensity,...rest}=value as T&FishMoodSettings;
  return rest;
}
export const FISH_ACTING_CUES={matter_of_fact:'Matter of fact',gentle_reassurance:'Gentle reassurance',warm_smile:'Warm smile',dry_teasing:'Dry teasing',bright_anticipation:'Bright anticipation',held_back_frustration:'Restrained frustration',quiet_tension:'Quiet tension',theatrical_build:'Theatrical build',curious_turn:'Curious inflection'} as const;
export type FishActingCue=keyof typeof FISH_ACTING_CUES;
export function isFishActingCue(value:unknown):value is FishActingCue{
  return typeof value==='string'&&Object.hasOwn(FISH_ACTING_CUES,value);
}
export type DeliverySegment={index:number;start_char:number;end_char:number;text:string;emotion:VoiceEmotion;speech_type:SpeechType;pace?:'slow'|'normal'|'brisk';intonation?:DeliveryIntonation;pause_after_ms?:number;label_source?:'llm'|'punctuation'|'neutral';acting_cue?:FishActingCue;speed?:number;reference_id?:string;reference_match?:string;reference_fallback?:boolean;reference_emotion?:VoiceEmotion;reference_speech_type?:SpeechType};
export type DeliveryReadiness={renderable:boolean;reasons:string[];warnings?:string[];runtime_state?:string;missing_model?:boolean;missing_vocabulary?:boolean;missing_references?:string[];missing_transcripts?:string[]};
export type DeliveryPlan=FishMoodSettings&{source:'llm'|'punctuation'|'neutral'|'off'|'natural'|'manual';available:boolean;reason:string|null;model_id:string|null;language:string;text_sha256:string;planner_version?:number;speech_traits?:import('./api').SpeechTraits;segments:DeliverySegment[];render_segments?:DeliverySegment[];timings?:{analysis_seconds:number};mode?:'natural'|'automatic'|'manual';profile_id?:string;checkpoint_id?:string;reference_id?:string;speed?:number;quality?:SpeechPreviewQuality;generation?:import('./api').GenerationOptions|null;readiness?:DeliveryReadiness;matched_count?:number;fallback_count?:number};
