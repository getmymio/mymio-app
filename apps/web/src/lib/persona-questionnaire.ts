import type {PersonaQuestion} from './live-chat';
import {API,api} from './api';
import type {PersonaCharacterSettings} from '@/components/persona-character-controls';

export const MAX_QUESTIONNAIRE_BYTES=64*1024;
export async function personaAssistanceApi<T>(path:string,init:RequestInit={}):Promise<T>{
  const controller=new AbortController(),parent=init.signal;let expired=false;
  const abort=()=>controller.abort();if(parent?.aborted)abort();else parent?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(()=>{expired=true;controller.abort();},20000);
  try{return await api<T>(path,{...init,signal:controller.signal});}
  catch(failure){if(expired)throw new Error('Heart did not confirm this action in time. Your answers are kept. Check task status before retrying generation.');throw failure;}
  finally{clearTimeout(timer);parent?.removeEventListener('abort',abort);}
}

export type PersonaDraft={name:string;language:string;answers:Record<string,string>;answer_languages:Record<string,string>;character_controls?:PersonaCharacterSettings};
export type PersonaAssistanceStatus={model_id:string;model_name:string;model_ready:boolean;runtime_available:boolean;busy:boolean;downloadable:boolean;size_bytes:number|null;message:string|null};
export type SpeakingGuide={voice:string;perspective:string;reply_habits:string;boundaries:string;question_ids:string[]};
export type SavedSpeakingGuide=SpeakingGuide&{model_id:string;source_fingerprint:string};
export type SpeakingGuideChoice={fingerprint:string;jobId:string|null};
export const speakingGuideKey=(id:string)=>`mymio:persona-speaking-guide:v1:${API}:${id||'new'}`;
export type AnswerLanguageReviews=Record<string,{expected:string[];detected:string}>;
export type PersonaAssistanceResult={draft:PersonaDraft;document?:unknown;original_draft?:PersonaDraft;inferred_question_ids?:string[];changed_question_ids?:string[];over_budget_question_ids?:string[];unprocessed_question_ids?:string[];suggestions?:unknown;language_reviews?:AnswerLanguageReviews;message?:string};
export function validPersonaDraft(value:unknown):value is PersonaDraft{
  const object=(item:unknown):item is Record<string,unknown>=>Boolean(item)&&typeof item==='object'&&!Array.isArray(item);
  if(!object(value)||typeof value.name!=='string'||value.name.length>80||typeof value.language!=='string'||!['en','pl','sv','fr','it','es','de'].includes(value.language)||!object(value.answers)||!object(value.answer_languages))return false;
  const entries=Object.entries(value.answers),languages=Object.entries(value.answer_languages);
  if(entries.length>20||languages.length>20||!entries.every(([id,answer])=>/^[a-z][a-z0-9_]{0,39}$/.test(id)&&typeof answer==='string'&&!answer.includes('\0')&&Array.from(answer).length<=400))return false;
  if(entries.reduce((total,[,answer])=>total+Array.from(answer as string).length,0)>6000)return false;
  const controls=value.character_controls;
  if(controls!==undefined){
    if(!object(controls))return false;
    const valid=(key:string,min:number,max:number)=>typeof controls[key]==='number'&&Number.isInteger(controls[key])&&controls[key]>=min&&controls[key]<=max;
    if(!valid('fidelity',0,100)||!valid('attitude',-100,100)||!valid('energy',-100,100))return false;
  }
  return languages.every(([id,language])=>/^[a-z][a-z0-9_]{0,39}$/.test(id)&&typeof language==='string'&&['en','pl','sv','fr','it','es','de'].includes(language));
}
export const questionnaireRequestId=()=>crypto.randomUUID().replaceAll('-','');
export function personaAssistanceKey(personaId=''){
  const key=`mymio:persona-answer-assistance:v1:${API}`;
  return personaId?`${key}:${personaId}`:key;
}
// A newly saved questionnaire receives a permanent persona id while its local job may still run.
export function moveDraftAssistance(savedPersonaId?:string){
  try{
    const from=personaAssistanceKey(),raw=sessionStorage.getItem(from);
    if(!raw)return;
    if(savedPersonaId)sessionStorage.setItem(personaAssistanceKey(savedPersonaId),raw);
    sessionStorage.removeItem(from);
  }catch{/* Assistance recovery is optional when tab storage is unavailable. */}
}
export const questionnaireFingerprint=(draft:PersonaDraft)=>JSON.stringify([draft.name,draft.language,
  Object.entries(draft.answers).sort(([a],[b])=>a.localeCompare(b)),Object.entries(draft.answer_languages).sort(([a],[b])=>a.localeCompare(b))]);
export function questionnaireDraft(name:string,language:string,answers:Record<string,string>,answerLanguages:Record<string,string>,questions:PersonaQuestion[],defaultAnswerLanguage=language):PersonaDraft{
  return {name,language,answers:Object.fromEntries(questions.map(question=>[question.id,answers[question.id]??''])),
    answer_languages:Object.fromEntries(questions.map(question=>[question.id,answerLanguages[question.id]??defaultAnswerLanguage]))};
}
export function questionnaireProblem(error:unknown){
  if(error&&typeof error==='object'&&'name' in error){
    const problems:Record<string,string>={
      NotAllowedError:'The browser could not access that save location. Choose another folder or allow file access when asked.',
      SecurityError:'The browser did not allow the Save dialog. Open Mymio in Chrome or Edge on this computer and try again.',
      NotFoundError:'The chosen file or folder is no longer available. Choose a save location again.',
      QuotaExceededError:'There is not enough free space for this JSON file. Free some space or choose another drive.',
      NoModificationAllowedError:'The chosen location is read-only or the file is in use. Close the file or choose another folder.',
    };
    if(problems[String(error.name)])return problems[String(error.name)];
  }
  return error instanceof Error?error.message:'Mymio could not finish this questionnaire action. Your answers are kept.';
}
export function questionnaireFilename(name:string){
  const base=name.normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1f]/g,'').trim().slice(0,60);
  return `${base||'mymio-persona'}-answers.json`;
}
