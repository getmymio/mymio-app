import {test,expect} from '@playwright/test';
import {candidateProblem,importCanUseAutomaticChecks,importPreviewEligible,importPublicationProblem,importReviewPayload,importSpeakerState,type ImportAssessment,type ImportCandidate,type ImportReview,type ImportSpeakerPurity} from '../src/lib/voice-import';

const proof=(status:ImportSpeakerPurity['status']):ImportSpeakerPurity=>({version:1,status,verified_file_sha256:'a'.repeat(64)});
const candidate=(patch:Partial<ImportCandidate>={}):ImportCandidate=>({id:'sample',persona_id:'persona-1',start:1,end:7,source_start:1,source_end:7,duration:6,transcript:'To jest jedno nagranie.',language_id:'pl',quality:{},classification:'suggested_clean',reasons:[],selected:true,reviewed:false,emotion:'neutral',speech_type:'normal',variant:'original',...patch});
const review=(row:ImportCandidate):ImportReview=>({revision:1,personas:[{id:'persona-1',name:'Persona 1'},{id:'persona-2',name:'Another name'}],candidates:[row]});
const assessment=(status:ImportSpeakerPurity['status']|'not_checked',current=true):ImportAssessment=>({technical_complete:true,status:'ready_for_review',ready_ids:['sample'],ready_to_test_ids:['sample'],review_ids:[],rejected_ids:[],summary:'Server assessment',reasons:[],checks:[],candidates:[{id:'sample',ready:status==='single_speaker',ready_to_test:status==='single_speaker',speaker_purity_required:true,speaker_purity_status:status,speaker_purity_current:current}]});

test('renaming and reviewing a multi-speaker sample cannot enable preview or any publication path',()=>{
  for(const reviewed of [false,true])for(const persona_id of ['persona-1','persona-2']){
    const row=candidate({speaker_purity:proof('multiple_speakers'),reviewed,persona_id}),draft=review(row),server=assessment('multiple_speakers');
    expect(candidateProblem(row,draft,server)).toContain('Different voices detected');
    expect(importPreviewEligible(row,draft,server)).toBe(false);
    expect(importCanUseAutomaticChecks(draft,server)).toBe(false);
    expect(importPublicationProblem(row,draft,server,false)).toContain('one speaking turn');
    expect(importPublicationProblem(row,draft,server,true)).toContain('one speaking turn');
  }
});

test('uncertain speaker evidence needs an explicit listening check and never permits automatic acceptance',()=>{
  const row=candidate({speaker_purity:proof('uncertain')}),draft=review(row),server=assessment('uncertain');
  expect(importPreviewEligible(row,draft,server)).toBe(false);
  expect(candidateProblem(row,draft,server)).toContain('Listen for changing voices');
  expect(importCanUseAutomaticChecks(draft,server)).toBe(false);
  row.reviewed=true;
  expect(candidateProblem(row,draft,server)).toBeNull();
  expect(importPreviewEligible(row,draft,server)).toBe(true);
  expect(importCanUseAutomaticChecks(draft,server)).toBe(false);
  expect(importSpeakerState(row,server).status).toBe('uncertain');
});

test('a missing or stale required check cannot be bypassed by the confirmation checkbox',()=>{
  for(const row of [candidate({reviewed:true}),candidate({reviewed:true,speaker_purity:proof('single_speaker'),_speaker_evidence_stale:true})]){
    const draft=review(row),server=assessment('not_checked',false);
    expect(candidateProblem(row,draft,server)).toContain('Analyse it again');
    expect(importPreviewEligible(row,draft,server)).toBe(false);
    expect(importPublicationProblem(row,draft,server,true)).toContain('Analyse it again');
  }
});

test('current single-speaker evidence permits a machine-checked preview without manufacturing listening consent',()=>{
  const row=candidate({speaker_purity:proof('single_speaker')}),draft=review(row),server=assessment('single_speaker');
  expect(importPreviewEligible(row,draft,server)).toBe(true);
  expect(importCanUseAutomaticChecks(draft,server)).toBe(true);
  expect(importPublicationProblem(row,draft,server,true)).toBeNull();
  expect(row.reviewed).toBe(false);
  row.transcript='Poprawione dokładne słowa.';
  expect(importSpeakerState(row,server).current).toBe(true);
});

test('speaker evidence is never sent as an editable review claim',()=>{
  const payload=importReviewPayload(review(candidate({speaker_purity:proof('single_speaker'),_speaker_evidence_stale:true})));
  expect(JSON.stringify(payload)).not.toContain('speaker_purity');
  expect(JSON.stringify(payload)).not.toContain('_speaker_evidence_stale');
});
