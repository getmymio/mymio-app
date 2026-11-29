import {test,expect} from '@playwright/test';
import {completionFallback,completionAnchor,importCompletionLink,importVoiceReadiness,readinessValue,requestedImportFromSearch} from '../src/lib/voice-completion';
import {copyImport,defaultImportOptions,type VoiceImport} from '../src/lib/voice-import';
import {readiness,voice} from './voice-import-completion-fixture';

const record:VoiceImport={id:'older-import',source_id:'source',status:'complete',stage:'Complete',progress:100,eta_seconds:null,message:'Review',source_offset:0,options:copyImport(defaultImportOptions),revision:1,personas:[{id:'persona-1',name:'Person 1'}],candidates:[{id:'a',persona_id:'persona-1',start:0,end:8,source_start:0,source_end:8,duration:8,transcript:'Exact spoken words.',language_id:'pl',quality:{},classification:'suggested_clean',selected:true,reviewed:true,emotion:'neutral',speech_type:'normal',variant:'original',reasons:[]}],passages:[],gaps:[],waveform:[],warnings:[]};

test('a high score does not turn attention or automated extraction into listening approval',()=>{
  const row=voice({completion:{...voice().completion,status:'needs_attention',human_reviewed:false},readiness_score:readiness(95)});
  const data={...record,assessment:{technical_complete:true,status:'ready_for_review' as const,ready_ids:['a'],ready_to_test_ids:['a'],review_ids:[],rejected_ids:[],summary:'Extracted',reasons:[],checks:[],per_voice:[row]}};
  expect(importVoiceReadiness(data)[0].completion.status).toBe('needs_attention');expect(readinessValue(row.readiness_score)).toBe(95);expect(importVoiceReadiness(data)[0].completion.human_reviewed).toBe(false);
});
test('missing and malformed score values remain unscored rather than fabricated confidence',()=>{
  expect(readinessValue(undefined)).toBeNull();expect(readinessValue(readiness(null))).toBeNull();
  for(const value of [NaN,Infinity,-1,101])expect(readinessValue(readiness(value))).toBeNull();
  expect(readinessValue(readiness(0))).toBe(0);expect(readinessValue(readiness(100))).toBe(100);
});
test('older imports retain persona and language without inventing readiness or review',()=>{
  const snapshot=JSON.stringify(record),rows=importVoiceReadiness(record);
  expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({persona_id:'persona-1',language_id:'pl',readiness_score:{value:null},completion:{status:'needs_attention',human_reviewed:false}});
  expect(rows[0].candidate_ids).toEqual(['a']);expect(JSON.stringify(record)).toBe(snapshot);
});
test('failed and unfinished imports cannot acquire completed fallback status',()=>{
  expect(completionFallback({...record,status:'failed'}).status).toBe('failed');
  expect(completionFallback({...record,status:'running'}).status).toBe('processing');
  expect(completionFallback({...record,candidates:[]}).status).toBe('no_usable_voice');
});
test('two languages of one persona remain separate server-scored voice rows',()=>{
  const voices=[voice(),voice({language_id:'en',candidate_ids:['english'],readiness_score:readiness(95)})];
  const data={...record,assessment:{technical_complete:true,status:'ready_for_review' as const,ready_ids:[],ready_to_test_ids:[],review_ids:[],rejected_ids:[],summary:'Extracted',reasons:[],checks:[],per_voice:voices}};
  expect(importVoiceReadiness(data).map(row=>[row.persona_id,row.language_id,row.readiness_score.value])).toEqual([['persona-1','pl',100],['persona-1','en',95]]);
});
test('source links preserve persona/language and reject malformed import navigation',()=>{
  const value={import_id:'source-import',persona_id:'persona-2',language_id:'pl'};
  const url=importCompletionLink(value);expect(url).toBe('/voices/?section=create&source=media&import=source-import&persona=persona-2&language=pl');
  expect(requestedImportFromSearch(url.slice(url.indexOf('?')))).toEqual(value);
  expect(requestedImportFromSearch('?import=../../metadata')).toBeNull();expect(requestedImportFromSearch('?persona=p')).toBeNull();
  expect(requestedImportFromSearch('?import=safe&persona=%3Cscript%3E&language=bad%20language')).toEqual({import_id:'safe',persona_id:'',language_id:null});
  expect(completionAnchor('person/2','pl')).toBe('voice-extraction-person%2F2-pl');
});
