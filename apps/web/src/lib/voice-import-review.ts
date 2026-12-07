import {importDelivery,isEverydayReference,importPreviewEligible,savedCandidateIds,type ImportCandidate,type ImportIssue,type ImportNextAction,type ImportPublication,type ImportReview,type VoiceImport} from './voice-import';

export type ImportReviewItem={candidate:ImportCandidate;issues:ImportIssue[];action:ImportNextAction;testable:boolean;ready:boolean;manualReady:boolean;saved:boolean;personaName:string;languageName:string};
const languageNames:Record<string,string>={pl:'Polish',en:'English',sv:'Swedish',de:'German',fr:'French',it:'Italian',es:'Spanish',mixed:'Mixed languages'};
const issue=(code:string,message:string,action:string,action_label:string):ImportIssue=>({code,message,action,action_label,blocking_for_auto:true});

/** Conservative fallbacks keep older saved imports useful without inventing an acoustic pass. */
export function importCandidateIssues(record:VoiceImport,candidate:ImportCandidate):ImportIssue[]{
  const checked=record.assessment?.candidates?.find(row=>row.id===candidate.id);
  if(checked?.issues)return checked.issues;
  const issues:ImportIssue[]=[];
  if(!candidate.persona_id||!record.personas.some(row=>row.id===candidate.persona_id))issues.push(issue('speaker_unknown','Choose the single speaker in this sample.','assign_speaker','Choose speaker'));
  if(!candidate.language_id||['auto','mixed','unknown'].includes(candidate.language_id))issues.push(issue('language_unknown','Confirm the language of the words actually spoken.','confirm_language','Confirm language'));
  if(!candidate.transcript.trim())issues.push(issue('transcript_missing','Add the exact words spoken in this recording.','edit_transcript','Check transcript'));
  if(candidate.vocal_reference&&!candidate.reviewed)issues.push(issue('vocal_reference_review','Listen to the full vocal take and confirm that it contains one speaker.','compare_audio','Listen and compare'));
  if(!candidate.vocal_reference&&(candidate.end-candidate.start<3||candidate.end-candidate.start>10))issues.push(issue('reference_length','A clear 3–10-second excerpt is recommended.','trim_reference','Adjust excerpt'));
  if(candidate.classification==='mixed')issues.push(issue('overlapping_speakers','Simultaneous voices cannot become a single-person reference.','use_other_source','Choose another passage'));
  else if(candidate.classification==='contaminated'&&candidate.variant!=='enhanced')issues.push(issue('background_sound','Background sound was detected. Compare the audio or choose a cleaner passage.','compare_audio','Check background sound'));
  if(!issues.length&&candidate.classification==='needs_review')issues.push(issue('audio_needs_review',candidate.reasons[0]??'Listen for changed or omitted words before using this reference.','edit_transcript','Check transcript'));
  if(!issues.length&&!candidate.reviewed)issues.push({...issue('listening_needed','Listen once and check the speaker, language and exact words.','confirm_review','Listen and check'),blocking_for_auto:false});
  return issues;
}

export function importReviewQueue(record:VoiceImport,review:ImportReview):ImportReviewItem[]{
  const assessments=new Map(record.assessment?.candidates?.map(row=>[row.id,row])??[]), saved=savedCandidateIds(record);
  const rows=review.candidates.filter(candidate=>candidate.classification!=='mixed'&&importDelivery(candidate,record.assessment)?.kind!=='group'&&(record.assessment?.manual_ready_ids?.includes(candidate.id)||assessments.get(candidate.id)?.ready_to_save_manually||candidate.automatic_reviewability!=='unused'&&!record.assessment?.unused_ids?.includes(candidate.id)&&candidate.end-candidate.start>=3)).map(candidate=>{
    const checked=assessments.get(candidate.id),issues=importCandidateIssues(record,candidate);
    const manualReady=Boolean(checked?.ready_to_save_manually||record.assessment?.manual_ready_ids?.includes(candidate.id));
    const action=manualReady?{code:'create_voice',message:'Your listening check is saved. Use this sample to create a voice.',candidate_id:candidate.id,persona_id:candidate.persona_id}:checked?.next_action??{code:issues[0]?.action??'confirm_review',message:issues[0]?.message??'Listen and check this sample.',candidate_id:candidate.id,persona_id:candidate.persona_id};
    return {candidate,issues,action,manualReady,testable:checked?.ready_to_test??importPreviewEligible(candidate,review,record.assessment),ready:checked?.ready??Boolean(record.assessment?.ready_ids.includes(candidate.id)),saved:Boolean(checked?.saved),personaName:review.personas.find(row=>row.id===candidate.persona_id)?.name??'Unassigned speaker',languageName:languageNames[candidate.language_id??'']??candidate.language_id??'Language unknown'};
  }).filter(row=>!saved.has(row.candidate.id));
  const preferred=record.assessment?.next_action?.candidate_id;
  return rows.sort((left,right)=>Number(right.candidate.id===preferred)-Number(left.candidate.id===preferred)||Number(right.manualReady)-Number(left.manualReady)||Number(right.testable)-Number(left.testable)||left.issues.filter(row=>row.blocking_for_auto).length-right.issues.filter(row=>row.blocking_for_auto).length||Number(right.ready)-Number(left.ready)||Number(right.candidate.selected)-Number(left.candidate.selected)||(right.candidate.language_confidence??0)-(left.candidate.language_confidence??0)||left.candidate.source_start-right.candidate.source_start||left.candidate.id.localeCompare(right.candidate.id));
}

/** Keep the active editor stable while a draft edit temporarily fails the inbox filter. */
export function importDraftReviewItem(record:VoiceImport,review:ImportReview,candidate:ImportCandidate):ImportReviewItem{
  const checked=record.assessment?.candidates?.find(row=>row.id===candidate.id),issues=importCandidateIssues(record,candidate);
  return {candidate,issues,action:checked?.next_action??{code:issues[0]?.action??'confirm_review',message:issues[0]?.message??'Check your edited sample.',candidate_id:candidate.id},testable:false,ready:false,manualReady:false,saved:Boolean(checked?.saved),personaName:review.personas.find(row=>row.id===candidate.persona_id)?.name??'Unassigned speaker',languageName:languageNames[candidate.language_id??'']??candidate.language_id??'Language unknown'};
}

/** Start with one useful reference per provisional group; alternatives remain in the inbox. */
export function importBestByGroup(record:VoiceImport,queue:ImportReviewItem[]):ImportReviewItem[]{
  const preferred=new Map(record.assessment?.per_persona?.map(row=>[row.persona_id,row.recommended_candidate_id])??[]);
  const groups=new Map<string,ImportReviewItem>();
  for(const item of queue){const key=item.candidate.persona_id??'unassigned';const existing=groups.get(key);if(!existing){groups.set(key,item);continue;}
    const everyday=isEverydayReference(item.candidate,record.assessment),previousEveryday=isEverydayReference(existing.candidate,record.assessment);
    if(everyday!==previousEveryday?everyday:!existing.manualReady&&preferred.get(key)===item.candidate.id)groups.set(key,item);}
  return [...groups.values()].sort((left,right)=>queue.indexOf(left)-queue.indexOf(right));
}

/** Comparison is a listening aid. Source support never establishes a person's identity. */
export function importSpeakerComparison(record:VoiceImport,current:ImportCandidate):ImportCandidate|null{
  return record.candidates.filter(candidate=>candidate.id!==current.id&&candidate.persona_id&&candidate.persona_id!==current.persona_id&&candidate.classification!=='mixed'&&candidate.end-candidate.start>=3&&candidate.transcript.trim()&&(candidate.speaker_support?.adequate_support||record.assessment?.ready_ids.includes(candidate.id)||record.assessment?.ready_to_test_ids.includes(candidate.id)))
    .sort((left,right)=>(right.speaker_support?.support_seconds??0)-(left.speaker_support?.support_seconds??0)||(right.rank??0)-(left.rank??0)||left.source_start-right.source_start)[0]??null;
}

export function importOutcomeCounts(record:VoiceImport,review:ImportReview,publication:ImportPublication|null){
  const assessment=record.assessment,counts=assessment?.counts;
  return {saved:publication?.profiles.length??record.publication?.profile_ids.length??record.published?.profiles.length??counts?.saved??0,
    ready:counts?.ready??assessment?.ready_ids.length??0,review:counts?.needs_review??assessment?.review_ids.length??review.candidates.filter(row=>!row.reviewed&&row.classification!=='mixed').length,
    unused:counts?.unused??(new Set([...(assessment?.rejected_ids??[]),...review.candidates.filter(row=>row.classification==='mixed'||row.end-row.start<3||row.automatic_reviewability==='unused').map(row=>row.id)]).size+(record.unreferenced_fragments?.length??0))};
}

export const importActionLabel=(code:string)=>({choose_everyday:'Choose an Everyday take',edit_transcript:'Check transcript',confirm_language:'Confirm language',assign_speaker:'Choose speaker',trim_reference:'Adjust excerpt',compare_audio:'Listen and compare',review_group:'Check speaker group',use_other_source:'Choose another recording',test_voice:'Test this voice',confirm_review:'Listen and check',select_sample:'Choose this checked sample',create_voice:'Continue to create voices',open_saved_voices:'Listen / test',retry_import:'Retry import',wait:'Continue processing'}[code]??'Check this sample');

export const importStageName=(stage:string)=>({speech:'Finding speech',events:'Checking background sounds',overlap:'Checking overlapping voices',speakers:'Grouping voices',transcription:'Transcribing samples',transcription_recovery:'Rechecking speech recognition',validate:'Checking analysis tools',enhance:'Cleaning up the reference',evaluate_speech:'Checking speech quality',evaluate_transcript:'Checking the transcript',evaluate_speaker:'Checking the speaker',evaluate_complete:'Checks complete'}[stage]??stage.replaceAll('_',' '));

export const importOutcomeState=(saved:number,ready:number,reviewable:number):'success'|'review'|'empty'=>saved>0||ready>0?'success':reviewable>0?'review':'empty';
