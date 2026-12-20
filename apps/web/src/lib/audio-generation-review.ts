import {api,type GenerationOptions,type Job} from './api';

export type ReviewIssue={id:string;label:string;help:string;measurement:'signal'|'model'|'listening';suggestion?:string};
export type ReviewGroup={id:string;label:string;suggestion?:string;issues:ReviewIssue[]};
export type ReviewConfig={version:number;groups:ReviewGroup[];capabilities:Record<string,unknown>;upload_max_bytes?:number;max_seconds?:number;reference_max_seconds?:number;model:{id:string;name:string;status:string;size_bytes:number|null;source_url?:string;message?:string|null;runtime_available:boolean}};
export type ReviewContext={expected_text?:string;language?:string;profile_id?:string;checkpoint_id?:string;source_preview_id?:string;generation?:GenerationOptions;speed?:number;settings_known:boolean};
export type ReviewAnnotation={id:string;issue_id:string;start:number;end:number;severity:'minor'|'moderate'|'severe';note:string};
export type ReviewFlag={id:string;issue_id:string;start:number;end:number;message:string;evidence?:Record<string,unknown>|string;source:'signal'|'model';severity:'notice'|'review';confidence:'measured'|'possible';requires_listening?:boolean;target?:'generated'|'reference'};
export type ReviewTool={id:string;label:string;status:'complete'|'unavailable'|'skipped'|'failed';message:string;analysed_range?:{start:number;end:number}};
export type ReviewAnalysis={stage?:'signal'|'complete';waveform:{duration:number;peaks:number[];resolution_seconds?:number};flags:ReviewFlag[];reference_flags?:ReviewFlag[];tools:ReviewTool[];warnings?:string[];qualification?:string};
export type ReviewProposal={generation:GenerationOptions;checkpoint_id?:string;speed:number;speed_known?:boolean;changes:Array<{key:string;before:unknown;after:unknown;reason:string}>;actions:Array<{title:string;detail:string}>;warnings:string[];limitations?:string[]|string;source:'rules'|'model';base_settings_known:boolean;based_on_revision?:number;stale?:boolean;can_apply?:boolean;requires_confirmation?:boolean};
export type ReviewJob=Job&{signal_ready?:boolean};
export type ReviewSession={id:string;revision?:number;notes_revision?:number;notice?:string;generated:{audio_url:string;duration:number;name:string};reference?:{audio_url:string;duration:number;name:string}|null;context:ReviewContext;issues:ReviewAnnotation[];analysis:ReviewAnalysis|null;analysis_job?:ReviewJob|null;active_job?:ReviewJob|null;recommendation_job?:ReviewJob|null;recommendation:ReviewProposal|null};
export type ReviewPreview={id:string;origin?:'persona';review_id?:string;review_revision?:number;audio_url:string;duration:number;text:string;profile_id?:string|null;checkpoint_id?:string;generation?:GenerationOptions|null;speed?:number;language?:string;settings_known:boolean};

export function sameReviewGeneration(left:GenerationOptions,right:GenerationOptions,language?:string){
  const keys=new Set([...Object.keys(left),...Object.keys(right)] as Array<keyof GenerationOptions>);
  return [...keys].every(key=>{
    const fallback=key==='language_id'?language??null:null;
    return (left[key]??fallback)===(right[key]??fallback);
  });
}

export const REVIEW_UPLOAD_LIMIT=64*1024*1024;
export const reviewRequestId=()=>crypto.randomUUID().replaceAll('-','');
export const reviewRunning=(job:Job|null)=>Boolean(job&&['queued','running'].includes(job.status));
export const reviewProblem=(failure:unknown)=>failure instanceof Error?failure.message:'The speech review could not finish. Your audio and notes are kept.';
export async function reviewApi<T=unknown>(path:string,options:RequestInit={},timeout=25000):Promise<T>{
  const request=new AbortController();let timedOut=false;
  const cancel=()=>request.abort();options.signal?.addEventListener('abort',cancel,{once:true});if(options.signal?.aborted)request.abort();
  const timer=setTimeout(()=>{timedOut=true;request.abort();},timeout);
  try{return await api<T>(path,{...options,signal:request.signal});}
  catch(failure){if(timedOut)throw new Error('The review service took too long to respond. Your input is kept. Check the saved review status before retrying a task.');throw failure;}
  finally{clearTimeout(timer);options.signal?.removeEventListener('abort',cancel);}
}
export function reviewTimestamp(seconds:number){
  if(!Number.isFinite(seconds)||seconds<0)return '00:00.000';
  const milliseconds=Math.round(seconds*1000),minutes=Math.floor(milliseconds/60000),remainder=milliseconds%60000;
  return `${String(minutes).padStart(2,'0')}:${String(Math.floor(remainder/1000)).padStart(2,'0')}.${String(remainder%1000).padStart(3,'0')}`;
}
export function parseReviewTimestamp(value:string):number|null{
  const text=value.trim();if(!text)return null;
  if(/^\d+(?:\.\d{1,3})?$/.test(text))return Number(text);
  const match=/^(\d{1,4}):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(text);
  return match?Number(match[1])*60+Number(match[2])+Number((match[3]??'').padEnd(3,'0'))/1000:null;
}
export function annotationProblem(start:string,end:string,duration:number,selected:string[]){
  const left=parseReviewTimestamp(start),right=parseReviewTimestamp(end);
  if(left===null||right===null)return 'Enter a start and end as seconds or mm:ss.mmm, for example 00:03.250.';
  if(left<0||right<left)return 'The end must be at or after the start. Mark the moment or interval around the problem.';
  if(left>duration+.001||right>duration+.001)return `Keep the interval inside this ${reviewTimestamp(duration)} recording.`;
  if(!selected.length)return 'Choose at least one issue card before saving this timestamp.';
  return null;
}
export function evidenceText(evidence:ReviewFlag['evidence']){
  if(typeof evidence==='string')return evidence;
  if(!evidence)return '';
  return Object.entries(evidence).slice(0,8).map(([key,value])=>`${key.replaceAll('_',' ')}: ${typeof value==='number'?Number(value.toFixed(4)):typeof value==='string'||typeof value==='boolean'?String(value):JSON.stringify(value)}`).join(' · ');
}
export function reviewValue(value:unknown){return value===null||value===undefined?'Automatic':typeof value==='boolean'?value?'On':'Off':typeof value==='object'?JSON.stringify(value):String(value);}
