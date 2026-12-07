import type {Job,SpeechType,VoiceEmotion} from './api';
import {voicePreviewSentences} from './speech-sandbox';
import type {ImportVoiceReadiness,VoiceCompletion,VoiceReadinessScore} from './voice-completion';

export type ImportOptions={language:string;asr_model:'tiny'|'base'|'small';music_sensitivity:number;contamination_margin:number;reference_seconds:number;sentence_seconds:number;speaker_backend:'sherpa'|'pyannote';allow_voice_effects:boolean;quality_mode:'fast'|'balanced';cpu_threads:number;speaker_threshold:number;language_confidence:number};
export const defaultImportOptions:ImportOptions={language:'auto',asr_model:'base',music_sensitivity:.35,contamination_margin:.15,reference_seconds:8,sentence_seconds:10,speaker_backend:'sherpa',allow_voice_effects:true,quality_mode:'fast',cpu_threads:2,speaker_threshold:.55,language_confidence:.65};
export type ImportModel={id:string;name:string;description?:string;ready:boolean;bytes?:number;size_bytes?:number;optional:boolean;license?:string;revision?:string;source_url?:string;reason?:string};
export type YouTubeDownloader={version:string;available_version:string;update_installed:boolean};
export type ImportRuntime={ready:boolean;python_ready?:boolean;packages_ready?:boolean;installing?:boolean;issues:string[];models:ImportModel[];baseline_model_ids?:string[];downloader?:YouTubeDownloader};
export const requiredImportModelIds=(asr:ImportOptions['asr_model'])=>['silero-vad','yamnet','sherpa-diarization',`whisper-${asr}`];
export function selectedImportReady(runtime:ImportRuntime|null|undefined,asr:ImportOptions['asr_model']):boolean{return Boolean(runtime&&(runtime.python_ready??runtime.ready)&&(runtime.packages_ready??runtime.ready)&&requiredImportModelIds(asr).every(id=>runtime.models.some(model=>model.id===id&&model.ready)));}
export type ImportConfig={defaults?:ImportOptions;runtime:ImportRuntime;limits:{recommended_seconds:number;max_seconds:number;max_upload_bytes:number;reference_min_seconds:number;reference_max_seconds:number;vocal_reference_max_seconds?:number};languages:Array<{id:string;name:string}>};
export type AudioChannel='left'|'right'|'center';
export type AudioTrack={index:number;channels:number;sample_rate:number;codec?:string;language?:string;title?:string;role?:string;format_id?:string;selection_key?:string|null;channels_available?:AudioChannel[];start_time?:number;end_time?:number};
export type ImportSource={id:string;in_use?:boolean;size_bytes?:number;kind:'youtube'|'upload';title:string;duration:number;url?:string;video_id?:string;created_at?:string;audio_tracks?:AudioTrack[];audio_track?:number;audio_track_version?:number;audio_channel?:AudioChannel|null;suggested_start?:number;audio_start?:number;audio_end?:number};
export type ImportPersona={id:string;name:string};
export type ImportSpeakerPurity={version:1;status:'single_speaker'|'multiple_speakers'|'uncertain';verified_file_sha256?:string;[key:string]:unknown};
export type ImportDeliverySuggestion = {
  kind: 'everyday'|'projected'|'chant'|'soft'|'narration'|'conversation'|'laughter'|'uncertain'|'group';
  label: string;
  status: 'suggested'|'inconclusive'|'excluded';
  reasons: string[];
  speech_type: SpeechType|null;
  emotion: null;
  context_start?: number|null;
  context_end?: number|null;
  baseline_count?: number;
  everyday_eligible?: boolean;
};
export type ImportDeliveryScene = {
  kind:string;label:string;start:number;end:number;source_start:number;source_end:number;reasons:string[];reference_allowed:false;experimental?:boolean;
};
export type ImportSpan={kind?:string;id?:string;start:number;end:number;source_start?:number;source_end?:number;persona_id?:string|null;classification?:string;status?:string;reason?:string;text?:string;transcript?:string;audio_url?:string;language_id?:string|null;reasons?:string[];label?:string};
export type ImportCandidate={vocal_reference?:boolean;passage_id?:string;recovered_from_passage?:boolean;speaker_purity?:ImportSpeakerPurity;_speaker_evidence_stale?:boolean;rank?:number;speaker_support?:{adequate_support?:boolean;support_seconds?:number;nonoverlapping_phrase_count?:number;source_speech_ratio?:number};automatic_reviewability?:'ready'|'needs_review'|'unused';id:string;persona_id:string|null;start:number;end:number;source_start:number;source_end:number;duration:number;transcript:string;language_id:string|null;language_confidence?:number|null;language_mixed?:boolean;language_possible_switch?:boolean;quality:Record<string,unknown>;classification:'suggested_clean'|'needs_review'|'contaminated'|'mixed'|'enhanced';reasons:string[];selected:boolean;reviewed:boolean;emotion:VoiceEmotion;speech_type:SpeechType;louder_reference?:boolean;variant:'original'|'enhanced';voice_effects?:boolean;parent_start?:number;parent_end?:number;audio_url?:string;enhanced_url?:string;enhancement?:{evidence?:{transcript_comparison?:{reviewed_text?:string;before:string;after:string;model_id:string;same_words:boolean}};comparison_gain?:number;[key:string]:unknown};language_spans?:Array<{start:number;end:number;language_id:string|null;resolution?:string}>};
export type ImportSourceCleanup={parent_import_id:string;model_id:string;original_url?:string};
export type ImportFinalistTranscription={status:'not_requested'|'no_finalists'|'optional_model_unavailable'|'optional_memory_unavailable'|'partially_available'|'complete';checked:number;attempted?:number};
export type VoiceImport={finalist_transcription?:ImportFinalistTranscription;source_cleanup?:ImportSourceCleanup;export_estimate?:{wav_files:number;wav_bytes:number};capabilities?:{speaker_purity?:boolean;[key:string]:unknown};id:string;request_id?:string;source_id:string;source?:ImportSource;job_id?:string;status:'queued'|'running'|'complete'|'failed'|'cancelling'|'cancelled';stage:string;acquisition?:{strategy?:string;range_origin?:string};progress_completed?:number|null;progress_total?:number|null;progress:number|null;eta_seconds:number|null;message:string;source_offset:number;duration?:number;options:ImportOptions;revision:number;personas:ImportPersona[];passages:ImportSpan[];gaps:ImportSpan[];events?:ImportSpan[];overlaps?:ImportSpan[];sentences?:ImportSpan[];unreferenced_fragments?:Array<ImportSpan&{parent_id?:string;reason_code?:string}>;candidates:ImportCandidate[];waveform:number[]|{peaks:number[];duration?:number};warnings:string[];whole_source_clean?:boolean;master_url?:string;published?:{profiles:Array<{id:string;name:string}>;references?:unknown[]};publication?:{request_id:string;profile_ids:string[];candidate_ids?:string[];batches?:Array<{request_id:string;profile_ids:string[];candidate_ids?:string[];verification_source?:string}>;created_at?:string;verification_source?:string;human_reviewed?:boolean};assessment?:ImportAssessment;failure?:{reason_code:string;stage:string;message:string};error?:string;created_at?:string};
export type ImportReview={revision:number;personas:ImportPersona[];candidates:ImportCandidate[]};
export type ImportNextAction={acceptance?:'manual'|'automated';code:string;message:string;candidate_id?:string|null;persona_id?:string|null};
export type ImportIssue={code:string;message:string;action:string;action_label:string;blocking_for_auto:boolean;evidence?:Record<string,unknown>};
export type ImportAssessmentCandidate={delivery_suggestion?:ImportDeliverySuggestion;speaker_purity_required?:boolean;speaker_purity_status?:ImportSpeakerPurity['status']|'not_checked';speaker_purity_current?:boolean;speaker_purity_allowed?:boolean;speaker_purity_passed?:boolean|null;completion?:VoiceCompletion;readiness_score?:VoiceReadinessScore;ready_to_save_manually?:boolean;id:string;ready:boolean;ready_to_test:boolean;persona_id?:string|null;language_id?:string|null;saved?:boolean;reasons?:string[];issues?:ImportIssue[];blocking_issue_count?:number;next_action?:ImportNextAction};
export type ImportAssessment={delivery_scenes?:ImportDeliveryScene[];profile_completions?:Record<string,{persona_id?:string|null;primary_candidate_id?:string|null;sample_candidate_ids?:string[]}>;version?:number;completion?:VoiceCompletion;per_voice?:ImportVoiceReadiness[];outcome?:'saved'|'ready'|'needs_review'|'no_usable_samples'|'failed'|'processing';counts?:{saved:number;ready:number;needs_review:number;unused:number;testable:number;candidates:number;personas:number;automatic_ready?:number;listening_checked?:number};next_action?:ImportNextAction;saved_profile_ids?:string[];manual_ready_ids?:string[];ready_to_save_ids?:string[];actionable_review_ids?:string[];unused_ids?:string[];candidates?:ImportAssessmentCandidate[];per_persona?:Array<{completion?:VoiceCompletion;readiness_score?:VoiceReadinessScore;voices?:ImportVoiceReadiness[];persona_id:string;name:string;ready:number;needs_review:number;unused:number;testable:number;candidates:number;saved:number;language_ids:string[];recommended_candidate_id:string|null;next_action:ImportNextAction}>;technical_complete:boolean;status:'ready_for_review'|'needs_review'|'no_usable_samples'|'failed';ready_ids:string[];ready_to_test_ids:string[];review_ids:string[];rejected_ids:string[];summary:string;reasons:string[];checks:Array<{id:string;passed:boolean;message:string}>};
export type ImportLogEvent={id:string;timestamp:string;level:string;event:string;stage:string;message:string;details?:Record<string,unknown>};
export type ImportPublication={profiles:Array<{id:string;name:string;pending_speaker_references?:string[]}>;references?:unknown[];request_id?:string};
export const importLanguages=[{id:'en',name:'English'},{id:'pl',name:'Polish'},{id:'de',name:'German'},{id:'fr',name:'French'},{id:'it',name:'Italian'},{id:'sv',name:'Swedish'},{id:'es',name:'Spanish'}];
export const classificationNames:Record<ImportCandidate['classification'],string>={suggested_clean:'Suggested clean',needs_review:'Needs review',contaminated:'Background sound detected',mixed:'Mixed / overlapping voices',enhanced:'Enhanced · review required'};
export const busyImport=(value:Pick<VoiceImport,'status'>|null)=>Boolean(value&&['queued','running','cancelling'].includes(value.status));
export const busyJob=(value:Job|null)=>Boolean(value&&['queued','running','cancelling'].includes(value.status));
export function importTime(seconds:number):string{if(!Number.isFinite(seconds))return '—';const minutes=Math.floor(seconds/60),remainder=seconds-minutes*60;return `${minutes}:${remainder.toFixed(2).padStart(5,'0')}`;}
export function importAudioBounds(source:ImportSource){
  const track=source.audio_tracks?.find(row=>row.index===(source.audio_track??0));
  const start=Math.max(0,track?.start_time??source.audio_start??0);
  const end=Math.min(source.duration,track?.end_time??source.audio_end??source.duration);
  return {start,end};
}
export function rangeProblem(source:ImportSource|null,start:string,end:string):string|null{
  if(!source)return 'Inspect a YouTube link or upload a file first.';
  if(!start.trim()||!end.trim())return 'Enter a start and end time in seconds.';
  const from=Number(start),to=Number(end);
  if(!Number.isFinite(from)||!Number.isFinite(to)||from<0||to<=from)return 'End time must be after the start time.';
  if(to>source.duration+.01)return 'Keep the selected range inside this recording.';
  const audio=importAudioBounds(source);
  if(from<audio.start-.000001||to>audio.end+.000001)return `This audio track runs from ${importTime(audio.start)} to ${importTime(audio.end)}. Choose a range within those times.`;
  if(to-from>360+.000001)return 'Select up to 6 minutes. A range under 90 seconds is recommended.';
  if(to-from<.3)return 'Choose at least 0.3 seconds of audio.';
  return null;
}
export function youtubeLink(value:string):string|null{
  const text=value.trim();let parsed:URL;
  try{parsed=new URL(/^https?:\/\//i.test(text)?text:`https://${text}`);}catch{return null;}
  const host=parsed.hostname.toLowerCase();
  if(parsed.protocol!=='https:'||!['youtube.com','www.youtube.com','m.youtube.com','music.youtube.com','youtu.be'].includes(host)||parsed.username||parsed.password||parsed.port)return null;
  const path=parsed.pathname.replace(/\/$/,'');
  const videoId=host==='youtu.be'?path.slice(1):path==='/watch'?parsed.searchParams.get('v'):/^\/(?:shorts|embed)\/([^/]+)$/.exec(path)?.[1];
  return videoId&&/^[A-Za-z0-9_-]{11}$/.test(videoId)?parsed.href:null;
}
export function linkedImportStart(input:string):number{
  const link=youtubeLink(input);if(!link)return 0;
  const parsed=new URL(link);
  for(const params of [parsed.searchParams,new URLSearchParams(parsed.hash.slice(1))]){
    for(const key of ['t','start']){
      const value=params.get(key)?.toLowerCase();if(!value)continue;
      if(/^[0-9]{1,9}(?:\.[0-9]{1,6})?s?$/.test(value))return Number(value.replace(/s$/,''));
      const parts=/^(?:(\d{1,6})h)?(?:(\d{1,6})m)?(?:(\d{1,6})s)?$/.exec(value);
      if(parts)return Number(parts[1]??0)*3600+Number(parts[2]??0)*60+Number(parts[3]??0);
    }
  }
  return 0;
}
export const copyImport=<T,>(value:T):T=>JSON.parse(JSON.stringify(value)) as T;
export function savedCandidateIds(value:VoiceImport|null):Set<string>{
  return new Set([...(value?.publication?.candidate_ids??[]),...(value?.assessment?.candidates??[]).filter(row=>row.saved).map(row=>row.id)]);
}
export function reviewOf(value:VoiceImport):ImportReview{
  const candidates=copyImport(value.candidates);
  const saved=savedCandidateIds(value);
  for(const candidate of candidates){
    candidate.louder_reference??=false;
    if(saved.has(candidate.id))candidate.selected=false;
  }
  return {revision:value.revision,personas:copyImport(value.personas),candidates};
}
/** Acoustic evidence remains server-owned; a review can edit only these fields. */
export function importReviewPayload(value:ImportReview){return {revision:value.revision,personas:copyImport(value.personas),candidates:value.candidates.map(row=>({id:row.id,start:row.start,end:row.end,persona_id:row.persona_id,transcript:row.transcript,language_id:row.language_id,selected:row.selected,reviewed:row.reviewed,emotion:row.emotion,speech_type:row.speech_type,voice_effects:row.voice_effects??false,variant:row.variant,...(row.louder_reference!==undefined?{louder_reference:row.louder_reference}:{})}))};}
export function sameReview(left:ImportReview|null,right:ImportReview|null):boolean{return Boolean(left&&right)&&JSON.stringify(left)===JSON.stringify(right);}
export function importDelivery(candidate:ImportCandidate,assessment?:ImportAssessment){
  return assessment?.candidates?.find(row=>row.id===candidate.id)?.delivery_suggestion;
}
export function isEverydayReference(candidate:ImportCandidate,assessment?:ImportAssessment):boolean{
  const suggestion=importDelivery(candidate,assessment);
  return candidate.emotion==='neutral'&&candidate.speech_type==='normal'&&candidate.classification!=='mixed'
    &&suggestion?.kind!=='group'&&suggestion?.status!=='excluded'
    &&(candidate.reviewed||(suggestion?.everyday_eligible??(suggestion?.status!=='suggested'||suggestion.kind==='everyday')));
}
export function importDefaultReferenceProblem(review:ImportReview,assessment:ImportAssessment|undefined,defaultLanguages:Record<string,string>):string|null{
  for(const persona of review.personas){
    const selected=review.candidates.filter(row=>row.selected&&row.persona_id===persona.id);
    if(assessment?.per_persona?.some(row=>row.persona_id===persona.id&&row.saved>0))continue;
    const language=defaultLanguages[persona.id];
    if(selected.length&&language&&!selected.some(row=>row.language_id===language&&isEverydayReference(row,assessment))){
      const name=importLanguages.find(row=>row.id===language)?.name??language;
      return `Choose an Everyday recording in ${name} for ${persona.name}. Listen and confirm a sample with Neutral emotion and Normal speech, or choose another default language.`;
    }
  }
  return null;
}
/** Client guidance follows server-owned checks; only the backend verifies WAV hashes. */
export function importSpeakerState(candidate:ImportCandidate,assessment?:ImportAssessment){
  const row=assessment?.candidates?.find(item=>item.id===candidate.id),proof=candidate.speaker_purity;
  const statuses=[proof?.status,row?.speaker_purity_status];
  const status=statuses.includes('multiple_speakers')?'multiple_speakers':statuses.includes('uncertain')?'uncertain':statuses.includes('single_speaker')?'single_speaker':'not_checked';
  const required=Boolean(proof||row?.speaker_purity_required||candidate._speaker_evidence_stale);
  const current=!candidate._speaker_evidence_stale&&(row?.speaker_purity_current??Boolean(proof?.version===1&&proof.verified_file_sha256&&/^[a-f0-9]{64}$/.test(proof.verified_file_sha256)));
  return {status,required,current};
}
export function importSpeakerProblem(candidate:ImportCandidate,assessment?:ImportAssessment):string|null{
  const speaker=importSpeakerState(candidate,assessment);
  if(speaker.status==='multiple_speakers')return 'Different voices detected — choose one speaking turn. Adjust the excerpt at the speaker change and check it again.';
  if(speaker.required&&!speaker.current)return 'The speaker check is missing or no longer matches this excerpt. Analyse it again before creating a voice.';
  if(candidate.vocal_reference&&speaker.status!=='single_speaker')return 'This longer take needs a confirmed single speaker. Choose a clearer passage or shorten it to one phrase.';
  if(speaker.status==='uncertain'&&!candidate.reviewed)return 'Listen for changing voices before accepting this excerpt. The speaker check is uncertain; choose a clearer speaking turn if needed.';
  return null;
}
export function candidateProblem(candidate:ImportCandidate,review:ImportReview,assessment?:ImportAssessment):string|null{
  if(!candidate.selected)return null;
  if(importDelivery(candidate,assessment)?.kind==='group')return 'This group scene contains multiple voices. Choose a single-speaker recording.';
  const speakerProblem=importSpeakerProblem(candidate,assessment);if(speakerProblem)return speakerProblem;
  if(candidate.classification==='mixed')return 'Mixed voices cannot create a single-person voice. Deselect this sample.';
  if(candidate.variant==='enhanced'&&candidate.enhancement?.timestamp_mapping_verified===false)return 'Use the original or try cleanup on a shorter excerpt. The cleaned copy could not keep the source timing.';
  if(candidate.variant==='original'&&(candidate.classification==='contaminated'||candidate.enhancement?.original_classification==='contaminated'))return 'Choose a clean passage or create and review a light-cleanup version before creating this voice.';
  if(review.candidates.filter(row=>row.selected&&row.persona_id===candidate.persona_id).length>12)return 'A voice can hold up to 12 recordings. Choose the best samples for each persona.';
  if(review.candidates.filter(row=>row.selected).length>120)return 'Create up to 120 checked recordings at a time.';
  if(new Set(review.candidates.filter(row=>row.selected&&row.persona_id).map(row=>row.persona_id)).size>20)return 'Create up to 20 voices at a time. Deselect the other speaker groups for this save.';
  if(!candidate.persona_id||!review.personas.some(row=>row.id===candidate.persona_id))return 'Assign each selected sample to a persona.';
  if(!Number.isFinite(candidate.start)||!Number.isFinite(candidate.end)||candidate.start<0||candidate.end<=candidate.start||candidate.end-candidate.start>30)return 'Keep each selected recording between 0.3 and 30 seconds.';
  if(candidate.end-candidate.start<.3)return 'Each selected recording needs at least 0.3 seconds.';
  if(candidate.vocal_reference&&(candidate.end-candidate.start<12||candidate.end-candidate.start>25))return 'Choose 12–25 seconds for a vocal take.';
  if(!candidate.transcript.trim())return 'Add the exact transcript to every selected sample.';
  if(!candidate.language_id||['unknown','mixed','auto'].includes(candidate.language_id))return 'Confirm the language of every selected sample.';
  if(!candidate.reviewed)return 'Listen and confirm the speaker and exact words for every selected sample.';
  return null;
}
export function importPreviewEligible(candidate:ImportCandidate,review:ImportReview,assessment?:ImportAssessment):boolean{
  if(importSpeakerProblem(candidate,assessment))return false;
  const machineChecked=Boolean(assessment?.ready_to_test_ids.includes(candidate.id));
  if(!candidate.reviewed&&!machineChecked)return false;
  const checked={...candidate,selected:true,reviewed:true};
  return candidateProblem(checked,{...review,candidates:[checked]},assessment)===null;
}
export function importCanUseAutomaticChecks(review:ImportReview|null,assessment?:ImportAssessment):boolean{
  const selected=review?.candidates.filter(candidate=>candidate.selected)??[];
  return Boolean(assessment&&selected.length&&selected.every(candidate=>assessment.ready_ids.includes(candidate.id)&&importDelivery(candidate,assessment)?.kind!=='group'&&!importSpeakerProblem(candidate,assessment)&&importSpeakerState(candidate,assessment).status!=='uncertain'));
}
/** The consent affects publication eligibility, never the stored listening review. */
export function importPublicationProblem(candidate:ImportCandidate,review:ImportReview,assessment:ImportAssessment|undefined,acceptAutomated:boolean):string|null{
  return candidateProblem(acceptAutomated&&importCanUseAutomaticChecks(review,assessment)?{...candidate,reviewed:true}:candidate,review,assessment);
}
/** Suggest only the selected reference's language and preserve every typed character. */
export function importPreviewPrompt(current:string,language:string|null):string{
  if(current.length)return current;
  return language&&Object.hasOwn(voicePreviewSentences,language)?voicePreviewSentences[language as keyof typeof voicePreviewSentences]:'';
}
export function groupedCandidates(review:ImportReview):Array<{persona:ImportPersona;languages:Array<{id:string;name:string;candidates:ImportCandidate[]}>}>{
  const personas=[...review.personas,...(review.candidates.some(row=>!row.persona_id||!review.personas.some(item=>item.id===row.persona_id))?[{id:'mixed-unassigned',name:'Mixed / unassigned'}]:[])];
  return personas.map(persona=>{const rows=review.candidates.filter(row=>persona.id==='mixed-unassigned'?!row.persona_id||!review.personas.some(item=>item.id===row.persona_id):row.persona_id===persona.id);const languages=[...new Set(rows.map(row=>row.language_id??'unknown'))].map(id=>({id,name:importLanguages.find(item=>item.id===id)?.name??(id==='unknown'?'Unknown':id==='mixed'?'Mixed languages':id),candidates:rows.filter(row=>(row.language_id??'unknown')===id)}));return {persona,languages};}).filter(row=>row.languages.length>0);
}
export function completeImport(value:unknown):VoiceImport{
  if(!value||typeof value!=='object')throw new Error('Heart returned incomplete import data. Refresh the import before making changes.');
  const row=value as VoiceImport;
  if(typeof row.id!=='string'||!Array.isArray(row.candidates)||!Array.isArray(row.personas)||!Number.isInteger(row.revision)||!['queued','running','complete','failed','cancelling','cancelled'].includes(row.status))throw new Error('Heart returned incomplete import data. Your review draft is kept; refresh to recover.');
  return row;
}
