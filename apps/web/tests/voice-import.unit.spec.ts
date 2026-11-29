import {test,expect} from '@playwright/test';
import {candidateProblem,importDefaultReferenceProblem,importCanUseAutomaticChecks,importPublicationProblem,copyImport,defaultImportOptions,groupedCandidates,importLanguages,importPreviewEligible,importPreviewPrompt,importReviewPayload,rangeProblem,reviewOf,sameReview,selectedImportReady,youtubeLink,type ImportAssessment,type ImportCandidate,type ImportReview,type VoiceImport} from '../src/lib/voice-import';

const candidate=(patch:Partial<ImportCandidate>={}):ImportCandidate=>({id:'sample-a',persona_id:'persona-1',start:2,end:10,source_start:122,source_end:130,duration:8,transcript:'Cześć wszystkim!',language_id:'pl',language_confidence:.94,quality:{clipped_fraction:0},classification:'suggested_clean',reasons:[],selected:true,reviewed:true,emotion:'neutral',speech_type:'normal',variant:'original',...patch});
const review=(rows=[candidate()]):ImportReview=>({revision:4,personas:[{id:'persona-1',name:'Persona 1'},{id:'persona-2',name:'Persona 2'}],candidates:rows});

test('YouTube source links reject unrelated hosts, credentials, playlists and live streams',()=>{
  expect(youtubeLink('youtu.be/9L0HzzrE-ck?t=20')).toBe('https://youtu.be/9L0HzzrE-ck?t=20');
  expect(youtubeLink('https://www.youtube.com/shorts/9L0HzzrE-ck')).toContain('/shorts/');
  expect(youtubeLink('https://music.youtube.com/watch?v=9L0HzzrE-ck&list=one')).toContain('v=9L0HzzrE-ck');
  for(const value of ['youtu.be/abc123','youtube.com/@speaker','youtube.com/watch','youtube.com','youtu.be/9L0HzzrE-ck/extra'])expect(youtubeLink(value)).toBeNull();
  for(const value of ['https://youtube.com.evil.test/watch?v=a','http://youtube.com/watch?v=a','https://user@youtube.com/watch?v=a','https://youtube.com/playlist?list=a','https://youtube.com/live/abc','https://127.0.0.1:8765/api/settings'])expect(youtubeLink(value)).toBeNull();
});

test('range validation allows a six-minute excerpt from a longer source without silent truncation',()=>{
  const source={id:'source',kind:'youtube' as const,title:'Long interview',duration:3600};
  expect(rangeProblem(source,'120','480')).toBeNull();
  expect(rangeProblem(source,'120','480.01')).toContain('6 minutes');
  expect(rangeProblem(source,'','10')).toContain('start and end');
  expect(rangeProblem(source,'10','9')).toContain('after');
  expect(rangeProblem(source,'0','3601')).toContain('inside');
});

test('review payload projects only editable fields and cannot send client acoustic evidence',()=>{
  const current=review([candidate({quality:{fake_clean:true},classification:'mixed',reasons:['overlap'],voice_effects:true})]);
  const payload=importReviewPayload(current),serialized=JSON.stringify(payload);
  expect(payload.candidates[0]).toMatchObject({id:'sample-a',transcript:'Cześć wszystkim!',voice_effects:true});
  for(const field of ['classification','quality','reasons','source_start','source_end','language_confidence'])expect(serialized).not.toContain(field);
  payload.personas[0].name='Changed';expect(current.personas[0].name).toBe('Persona 1');
});

test('speaker identity stays grouped first across multiple languages while mixed audio remains unassigned',()=>{
  const current=review([candidate(),candidate({id:'b',language_id:'en'}),candidate({id:'c',persona_id:'persona-2',language_id:'sv'}),candidate({id:'crowd',persona_id:null,classification:'mixed',language_id:null,selected:false})]);
  const groups=groupedCandidates(current);
  expect(groups.map(row=>row.persona.id)).toEqual(['persona-1','persona-2','mixed-unassigned']);
  expect(groups[0].languages.map(row=>row.id)).toEqual(['pl','en']);
  expect(groups[2].languages[0].name).toBe('Unknown');
});

test('creating a reference requires an explicit checked single speaker, transcript and language',()=>{
  const current=review();expect(candidateProblem(current.candidates[0],current)).toBeNull();
  expect(candidateProblem(candidate({classification:'mixed'}),current)).toContain('Mixed voices');
  expect(candidateProblem(candidate({classification:'contaminated'}),current)).toContain('clean passage');
  expect(candidateProblem(candidate({language_id:'mixed'}),current)).toContain('language');
  expect(candidateProblem(candidate({reviewed:false}),current)).toContain('Listen');
  expect(candidateProblem(candidate({transcript:' '}),current)).toContain('transcript');
  expect(candidateProblem(candidate({persona_id:'missing'}),current)).toContain('persona');
});

test('review comparisons keep immutable snapshots and retain disabled processing preferences',()=>{
  const value={revision:4,personas:review().personas,candidates:review().candidates} as VoiceImport;
  const left=reviewOf(value),right=copyImport(left);expect(sameReview(left,right)).toBe(true);
  right.candidates[0].transcript='Dziękuję za wsparcie!';expect(sameReview(left,right)).toBe(false);expect(left.candidates[0].transcript).toBe('Cześć wszystkim!');
  expect(defaultImportOptions.asr_model).toBe('base');expect(defaultImportOptions.cpu_threads).toBe(2);
});

test('an explicitly installed Tiny model works without requiring the recommended Base asset',()=>{const runtime={ready:false,python_ready:true,packages_ready:true,issues:[],models:['silero-vad','yamnet','sherpa-diarization','whisper-tiny'].map(id=>({id,name:id,ready:true,optional:false}))};expect(selectedImportReady(runtime,'tiny')).toBe(true);expect(selectedImportReady(runtime,'base')).toBe(false);});

test('private preview choices require reviewed usable language and speaker evidence independently of final selection',()=>{
  const current=review();expect(importPreviewEligible(candidate({selected:false}),current)).toBe(true);
  for(const patch of [{reviewed:false},{language_id:null},{language_id:'mixed'},{classification:'contaminated' as const},{persona_id:null},{transcript:' '}])expect(importPreviewEligible(candidate(patch),current)).toBe(false);
});

test('preview examples cover seven reference languages without overwriting text or guessing an unknown language',()=>{
  for(const language of importLanguages){const text=importPreviewPrompt('',language.id);expect(text.length).toBeGreaterThan(10);expect(text.length).toBeLessThanOrEqual(500);}
  expect(importPreviewPrompt('','pl')).toContain('głos');expect(importPreviewPrompt('','pl')).not.toContain('Hello');
  expect(importPreviewPrompt('  My own cross-language test!  ','pl')).toBe('  My own cross-language test!  ');
  expect(importPreviewPrompt('',null)).toBe('');expect(importPreviewPrompt('','mixed')).toBe('');
});

const assessment:ImportAssessment={technical_complete:true,status:'ready_for_review',ready_ids:['sample-a'],ready_to_test_ids:['sample-a'],review_ids:[],rejected_ids:[],summary:'Ready',reasons:[],checks:[]};
test('machine-checked preview never implies a human listening check or permits mixed audio',()=>{
  const current=review([candidate({reviewed:false})]);expect(importPreviewEligible(current.candidates[0],current,assessment)).toBe(true);expect(current.candidates[0].reviewed).toBe(false);
  expect(importPreviewEligible(candidate({reviewed:false,classification:'mixed'}),current,assessment)).toBe(false);
  expect(importPreviewEligible(candidate({id:'unassessed',reviewed:false}),current,assessment)).toBe(false);
});
test('automatic publication eligibility requires explicit consent and all selected IDs in the server assessment',()=>{
  const current=review([candidate({reviewed:false})]);expect(importCanUseAutomaticChecks(current,assessment)).toBe(true);
  expect(importPublicationProblem(current.candidates[0],current,assessment,false)).toContain('Listen');expect(importPublicationProblem(current.candidates[0],current,assessment,true)).toBeNull();expect(current.candidates[0].reviewed).toBe(false);
  current.candidates.push(candidate({id:'unassessed',reviewed:false}));expect(importCanUseAutomaticChecks(current,assessment)).toBe(false);expect(importPublicationProblem(current.candidates[0],current,assessment,true)).toContain('Listen');
});


test('a default language needs its own Everyday sample and a group scene cannot be accepted by listening',()=>{
  const ordinary=candidate({id:'everyday',language_id:'pl',reviewed:false});
  const alternate=candidate({id:'style',language_id:'en',reviewed:false});
  const check:ImportAssessment={technical_complete:true,status:'ready_for_review',ready_ids:[],ready_to_test_ids:[],review_ids:[],rejected_ids:[],summary:'',reasons:[],checks:[],
    candidates:[{id:'style',ready:false,ready_to_test:false,delivery_suggestion:{kind:'chant',label:'Possible solo chant',speech_type:'chant',emotion:null,status:'suggested',everyday_eligible:false,reasons:[]}}]};
  const draft=review([ordinary,alternate]);
  expect(importDefaultReferenceProblem(draft,check,{'persona-1':'pl'})).toBeNull();
  expect(importDefaultReferenceProblem(draft,check,{'persona-1':'en'})).toContain('Everyday recording in English');
  alternate.reviewed=true;
  expect(importDefaultReferenceProblem(draft,check,{'persona-1':'en'})).toBeNull();
  alternate.speech_type='chant';
  expect(importDefaultReferenceProblem(draft,check,{'persona-1':'en'})).toContain('Everyday');
  const hint=check.candidates![0].delivery_suggestion!;
  hint.kind='group';hint.status='excluded';hint.speech_type=null;
  expect(candidateProblem(alternate,draft,check)).toContain('group scene');
  expect(importPreviewEligible(alternate,draft,check)).toBe(false);
});
