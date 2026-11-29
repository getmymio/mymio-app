import {test,expect} from '@playwright/test';
import {copyImport,defaultImportOptions,type ImportCandidate,type ImportReview,type VoiceImport} from '../src/lib/voice-import';
import {importBestByGroup,importOutcomeCounts,importReviewQueue,importSpeakerComparison,importStageName,importOutcomeState} from '../src/lib/voice-import-review';

const candidate=(id:string,patch:Partial<ImportCandidate>={}):ImportCandidate=>({id,persona_id:'persona-1',start:0,end:8,source_start:0,source_end:8,duration:8,parent_start:0,parent_end:10,transcript:'A real spoken reference.',language_id:'en',language_confidence:.9,quality:{},classification:'needs_review',reasons:['Words need checking.'],selected:false,reviewed:false,emotion:'neutral',speech_type:'normal',variant:'original',...patch});
function record(candidates:ImportCandidate[]):VoiceImport{return {id:'import',source_id:'source',status:'complete',stage:'Ready',progress:100,eta_seconds:0,message:'Review',source_offset:0,duration:90,options:copyImport(defaultImportOptions),revision:1,personas:Array.from({length:34},(_,index)=>({id:`persona-${index+1}`,name:`Persona ${index+1}`})),passages:[],gaps:[],candidates,waveform:[],warnings:[],assessment:{technical_complete:true,status:'needs_review',ready_ids:[],ready_to_test_ids:[],review_ids:candidates.map(row=>row.id),rejected_ids:[],summary:'Review',reasons:[],checks:[]}};}
const review=(value:VoiceImport):ImportReview=>({revision:value.revision,personas:value.personas,candidates:value.candidates});

test('short speech stays out of the actionable inbox even when the parent could be extended',()=>{
  const value=record([candidate('long'),...Array.from({length:208},(_,index)=>candidate(`short-${index}`,{end:1,duration:1,parent_end:12,language_id:null,automatic_reviewability:'unused'}))]);
  const snapshot=JSON.stringify(value);expect(importReviewQueue(value,review(value)).map(row=>row.candidate.id)).toEqual(['long']);expect(JSON.stringify(value)).toBe(snapshot);expect(value.candidates).toHaveLength(209);expect(value.personas).toHaveLength(34);
  expect(importOutcomeCounts(value,review(value),null).unused).toBe(208);
});

test('inbox prioritizes the server next action and then testable samples with fewer problems',()=>{
  const value=record([candidate('many'),candidate('one'),candidate('preferred')]);value.assessment!.ready_to_test_ids=['one'];value.assessment!.next_action={code:'edit_transcript',message:'Check these words.',candidate_id:'preferred'};
  value.assessment!.candidates=value.candidates.map(row=>({id:row.id,ready:false,ready_to_test:row.id==='one',issues:Array.from({length:row.id==='many'?3:1},(_,index)=>({code:`issue-${index}`,message:'Needs a check.',action:'edit_transcript',action_label:'Check transcript',blocking_for_auto:true}))}));
  expect(importReviewQueue(value,review(value)).map(row=>row.candidate.id)).toEqual(['preferred','one','many']);
});

test('one preferred reference per provisional group appears before its alternatives',()=>{
  const value=record([candidate('a'),candidate('b'),candidate('c',{persona_id:'persona-2'})]);value.assessment!.per_persona=[{persona_id:'persona-1',name:'Persona 1',ready:0,needs_review:2,unused:0,testable:0,candidates:2,saved:0,language_ids:['en'],recommended_candidate_id:'b',next_action:{code:'edit_transcript',message:'Check words.'}}];
  const queue=importReviewQueue(value,review(value));expect(importBestByGroup(value,queue).map(row=>row.candidate.id)).toEqual(['b','c']);expect(queue).toHaveLength(3);
});

test('manual readiness advances to creation without converting it into an automatic pass',()=>{
  const value=record([candidate('checked',{reviewed:true,selected:true})]);value.assessment!.manual_ready_ids=['checked'];value.assessment!.candidates=[{id:'checked',ready:false,ready_to_test:true,ready_to_save_manually:true,issues:[{code:'word_uncertainty',message:'Recognition was uncertain.',action:'edit_transcript',action_label:'Check words',blocking_for_auto:true}]}];
  const item=importReviewQueue(value,review(value))[0];expect(item.manualReady).toBe(true);expect(item.ready).toBe(false);expect(item.action.code).toBe('create_voice');expect(value.assessment!.ready_ids).toEqual([]);expect(item.issues).toHaveLength(1);
});

test('speaker comparison uses another supported group and never treats the current sample as its own counterpart',()=>{
  const current=candidate('current',{persona_id:'weak'}),value=record([current,candidate('same-id-old-group',{id:'current',persona_id:'old',speaker_support:{adequate_support:true,support_seconds:90}}),candidate('supported',{persona_id:'strong',speaker_support:{adequate_support:true,support_seconds:30}}),candidate('unsupported',{persona_id:'other',speaker_support:{adequate_support:false,support_seconds:100}})]);
  expect(importSpeakerComparison(value,current)?.id).toBe('supported');expect(importSpeakerComparison(record([current]),current)).toBeNull();
});

test('outcome keeps voice counts separate from reference counts and includes preserved tiny fragments',()=>{
  const value=record([candidate('mixed',{classification:'mixed'}),candidate('tiny',{end:1,duration:1})]);value.publication={request_id:'saved',profile_ids:['voice-a','voice-b']};value.unreferenced_fragments=[{start:3,end:3.2,text:'A'}];value.assessment!.ready_ids=['ref-a','ref-b','ref-c'];
  expect(importOutcomeCounts(value,review(value),null)).toEqual({saved:2,ready:3,review:2,unused:3});
});

test('native progress names describe the current step and preserve already friendly stage descriptions',()=>{
  expect(importStageName('speech')).toBe('Finding speech');expect(importStageName('events')).toBe('Checking background sounds');expect(importStageName('overlap')).toBe('Checking overlapping voices');expect(importStageName('speakers')).toBe('Grouping voices');expect(importStageName('transcription')).toBe('Transcribing samples');expect(importStageName('Downloading selected audio')).toBe('Downloading selected audio');
});

test('outcome appearance approves only saved or ready work and separates review from empty results',()=>{
  expect(importOutcomeState(1,0,11)).toBe('success');expect(importOutcomeState(0,1,11)).toBe('success');expect(importOutcomeState(0,0,11)).toBe('review');expect(importOutcomeState(0,0,0)).toBe('empty');
});
