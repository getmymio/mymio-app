import type {ImportIssue,ImportNextAction,VoiceImport} from './voice-import';

export type VoiceCompletionStatus='processing'|'failed'|'needs_attention'|'no_usable_voice'|'completed_pending_review'|'ready_to_use';
export type VoiceCompletion={status:VoiceCompletionStatus;label:string;technical_complete:boolean;human_reviewed:boolean;summary:string;next_action:ImportNextAction};
export type VoiceReadinessCheck={id:string;label:string;status:'passed'|'failed'|'unknown'};
export type VoiceReadinessComponent={id:string;label:string;passed_checks:number;total_checks:number;failed_checks:number;unknown_checks:number;checks:VoiceReadinessCheck[]};
export type VoiceReadinessScore={version:1;kind:'technical_readiness';value:number|null;max:100;passed_checks:number;total_checks:number;failed_checks:number;unknown_checks:number;components:VoiceReadinessComponent[];not_scored_reason:string|null;qualification:string};
export type ImportVoiceReadiness={persona_id:string;name:string;language_id:string|null;candidate_ids:string[];profile_ids:string[];recommended_candidate_id:string|null;completion:VoiceCompletion;readiness_score:VoiceReadinessScore;blockers:ImportIssue[];next_action:ImportNextAction};
export type ImportedProfileCompletion={import_id:string;source_available?:boolean;persona_id:string|null;language_id:string|null;completion:VoiceCompletion;readiness_score:VoiceReadinessScore;next_action:ImportNextAction;blockers:ImportIssue[];profile_ids:string[];review_token?:string|null;review_revision?:number;review?:{reviewed:boolean;confirmed_at?:string|null;valid:boolean};clone_review?:{auditioned:boolean;confirmed_at?:string|null}};

const names:Record<string,string>={en:'English',pl:'Polish',sv:'Swedish',fr:'French',it:'Italian',es:'Spanish',de:'German',mixed:'Mixed languages',unknown:'Language unknown',auto:'Language unknown'};
export const completionLanguage=(id:string|null)=>id?(names[id]??id):'Language unknown';
export const completionAnchor=(persona:string,language:string|null)=>`voice-extraction-${encodeURIComponent(persona)}-${encodeURIComponent(language??'unknown')}`;
export function importCompletionLink(value:Pick<ImportedProfileCompletion,'import_id'|'persona_id'|'language_id'>){
  const query=new URLSearchParams({section:'create',source:'media',import:value.import_id});if(value.persona_id)query.set('persona',value.persona_id);if(value.language_id)query.set('language',value.language_id);
  return `/voices/?${query}`;
}
/** A score is server-owned evidence. Missing or invalid evidence has no synthetic percentage. */
export function readinessValue(score:VoiceReadinessScore|undefined):number|null{
  return score?.kind==='technical_readiness'&&score.max===100&&typeof score.value==='number'&&Number.isFinite(score.value)&&score.value>=0&&score.value<=100?score.value:null;
}
/** Older imports remain reviewable without inventing an acoustic assessment. */
export function completionFallback(record:VoiceImport):VoiceCompletion{
  const status:VoiceCompletionStatus=['queued','running','cancelling'].includes(record.status)?'processing':['failed','cancelled'].includes(record.status)?'failed':record.candidates.length?'needs_attention':'no_usable_voice';
  const label={processing:'Extraction in progress',failed:'Extraction did not finish',needs_attention:'Review needed',no_usable_voice:'No usable voice found',completed_pending_review:'Voice completed — pending review',ready_to_use:'Reference checked'}[status];
  const next_action=record.assessment?.next_action??{code:status==='processing'?'wait':status==='failed'?'retry_import':'use_other_source',message:status==='processing'?'Wait for extraction to finish.':'Open the extracted samples and check the words, language and speaker.'};
  return {status,label,technical_complete:false,human_reviewed:false,summary:'This saved result has no current completion score. Its recordings and existing review remain available.',next_action};
}
export function importVoiceReadiness(record:VoiceImport):ImportVoiceReadiness[]{
  if(record.assessment?.per_voice)return record.assessment.per_voice;
  const groups=new Map<string,ImportVoiceReadiness>();
  for(const candidate of record.candidates){
    if(!candidate.persona_id)continue;
    const key=JSON.stringify([candidate.persona_id,candidate.language_id]),existing=groups.get(key);
    if(existing){existing.candidate_ids.push(candidate.id);continue;}
    const completion=completionFallback({...record,candidates:[candidate]});
    groups.set(key,{persona_id:candidate.persona_id,name:record.personas.find(row=>row.id===candidate.persona_id)?.name??'Unassigned speaker',language_id:candidate.language_id,candidate_ids:[candidate.id],profile_ids:[],recommended_candidate_id:null,completion,readiness_score:{version:1,kind:'technical_readiness',value:null,max:100,passed_checks:0,total_checks:0,failed_checks:0,unknown_checks:0,components:[],not_scored_reason:'No current technical score is available for this older result.',qualification:'Extraction checks do not measure voice identity, naturalness or emotion.'},blockers:[],next_action:completion.next_action});
  }
  return [...groups.values()];
}

export function requestedImportFromSearch(search:string):Pick<ImportedProfileCompletion,'import_id'|'persona_id'|'language_id'>|null{
  const query=new URLSearchParams(search),id=query.get('import');
  if(!id||! /^[A-Za-z0-9_-]{1,80}$/.test(id))return null;
  const persona=query.get('persona')??'',language=query.get('language');
  return {import_id:id,persona_id:/^[A-Za-z0-9_-]{1,80}$/.test(persona)?persona:'',language_id:language&&/^[A-Za-z0-9_-]{1,32}$/.test(language)?language:null};
}
