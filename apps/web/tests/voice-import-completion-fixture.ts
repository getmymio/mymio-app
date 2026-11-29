import type {ImportVoiceReadiness,VoiceCompletion,VoiceCompletionStatus,VoiceReadinessScore} from '../src/lib/voice-completion';

export function completion(status:VoiceCompletionStatus='completed_pending_review'):VoiceCompletion{
  const pending=status==='completed_pending_review',ready=status==='ready_to_use';
  return {status,label:pending?'Voice completed — pending review':ready?'Reference checked':status==='needs_attention'?'Needs attention':status==='processing'?'Extraction in progress':status==='failed'?'Extraction did not finish':'No usable voice found',technical_complete:pending||ready,human_reviewed:ready,summary:pending?'The recording passed the technical checks. Listen and confirm the speaker and exact words.':ready?'You confirmed the speaker, words and language of this reference.':'A transcript check still needs attention.',next_action:{code:'edit_transcript',message:'Listen and check every spoken word.',candidate_id:'clip-a',persona_id:'persona-1'}};
}
export function readiness(value:number|null=100):VoiceReadinessScore{
  return {version:1,kind:'technical_readiness',value,max:100,passed_checks:value===null?0:value===95?19:20,total_checks:20,failed_checks:value===95?1:0,unknown_checks:value===null?20:0,components:[{id:'transcript',label:'Transcript and words',passed_checks:value===95?3:value===null?0:4,total_checks:4,failed_checks:value===95?1:0,unknown_checks:value===null?4:0,checks:[{id:'word_agreement',label:'Recognized words match the recording',status:value===null?'unknown':value===95?'failed':'passed'}]}],not_scored_reason:value===null?'Analysis has not finished.':null,qualification:'This score measures extraction checks. It does not establish identity, naturalness or emotion.'};
}
export function voice(patch:Partial<ImportVoiceReadiness>={}):ImportVoiceReadiness{
  return {persona_id:'persona-1',name:'Persona 1',language_id:'pl',candidate_ids:['clip-a'],profile_ids:[],recommended_candidate_id:'clip-a',completion:completion(),readiness_score:readiness(),blockers:[],next_action:{code:'edit_transcript',message:'Listen and check every spoken word.',candidate_id:'clip-a',persona_id:'persona-1'},...patch};
}
