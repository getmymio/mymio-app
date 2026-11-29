import {test,expect} from '@playwright/test';
import {captureProcessing,loadProcessing,processingOptionSections,processingSummary,sameProcessing} from '../src/lib/processing-presets';
import type {SandboxInput} from '../src/lib/speech-sandbox';
import {defaultAnalysis} from '../src/lib/donation-analysis';
import {defaultAppearance,defaultLiveSettings} from '../src/lib/streamer-defaults';
import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';

function draft():SandboxInput{return {kind:'question',text:'Private question',user:'Viewer',amount:21,currency:'PLN',tier:'vip',language:'sv',profile_id:'chosen-voice',routing:false,
  analysis:structuredClone(defaultAnalysis),filters:structuredClone(defaultLiveSettings),review:{mode:'manual',model_id:'review-model'},
  expression:{enabled:true,model_selection:'manual',model_id:'style-model',donation_language:'pl',max_segments:8,timeout_seconds:12},speech:{mode:'automatic',quality:'balanced',speed:1.1,generation:{...NATIVE_GENERATION_DEFAULTS,num_step:16,seed:42}},
  actions:{enabled:true,actions:[{id:'question',name:'Question',tags:['[q]'],prompt:'PRIVATE ACTION PROMPT',enabled:true}]},
  chat:{enabled:true,settings:{enabled:true,language:'sv',model_id:'persona-model',persona_id:'private-persona',temperature:.8,max_tokens:128,model_selection:'manual',model_by_language:{},reply_mode:'fast',fallback_model_id:null,content_mode:'open'},persona_id:'private-persona',preset_id:null,action_id:'question',extra_prompt:'PRIVATE EXTRA PROMPT'}};}

test('processing capture excludes all test content, persona and reply action prompts',()=>{
  const input=draft(),captured=captureProcessing(input,defaultAppearance,false,12);
  expect(Object.keys(captured).sort()).toEqual(['analysis','appearance','display_seconds','expression','filters','language','mapped_appearance','profile_id','review','routing','speech']);
  for(const value of ['Private question','Viewer','PRIVATE ACTION PROMPT','PRIVATE EXTRA PROMPT','persona-model','private-persona'])expect(JSON.stringify(captured)).not.toContain(value);
  expect(captured).toMatchObject({language:'sv',profile_id:'chosen-voice',speech:{quality:'balanced'},mapped_appearance:false,display_seconds:12});
  captured.analysis.repair_spaces=true;expect(input.analysis.repair_spaces).toBe(false);
});

test('fluent automatic phrasing is the default and explicit separate phrasing survives preset loading',()=>{
  const input=draft(),legacy=captureProcessing(input,defaultAppearance,true,8);
  expect(legacy.expression.render_grouping).toBe('fluent');
  expect(input.expression.render_grouping).toBeUndefined();
  const oldPreset=structuredClone(legacy);delete oldPreset.expression.render_grouping;
  expect(sameProcessing(legacy,oldPreset)).toBe(true);
  input.expression.render_grouping='fluent';
  const fluent=captureProcessing(input,defaultAppearance,true,8),loaded=loadProcessing(draft(),fluent);
  expect(loaded.expression.render_grouping).toBe('fluent');
  expect(sameProcessing(fluent,oldPreset)).toBe(true);
  expect(loadProcessing(loaded,oldPreset).expression.render_grouping).toBe('fluent');
  const separate=structuredClone(fluent);separate.expression.render_grouping='precise';
  expect(loadProcessing(loaded,separate).expression.render_grouping).toBe('precise');
  expect(sameProcessing(fluent,separate)).toBe(false);
  expect(processingSummary(fluent).join(' ')).toContain('fluent · group matching voice and speed');
  expect(processingOptionSections(fluent).flatMap(section=>section.rows).find(row=>row.label.endsWith('Automatic phrasing'))?.value).toContain('Fluent phrasing');
  loaded.expression.render_grouping='precise';expect(fluent.expression.render_grouping).toBe('fluent');
});

test('loading a processing preset preserves the current message, donor and complete persona state',()=>{
  const input=draft(),before=structuredClone(input),settings=captureProcessing({...input,language:'pl',profile_id:'new-voice'},defaultAppearance,true,8);
  settings.analysis={...settings.analysis,enabled:true,repair_spaces:true,repair_diacritics:true};settings.filters.banned_words=['spoiler'];
  const loaded=loadProcessing(input,settings);
  expect(loaded).toMatchObject({language:'pl',profile_id:'new-voice',analysis:{enabled:true,repair_spaces:true},filters:{banned_words:['spoiler']}});
  for(const field of ['kind','text','user','amount','currency','tier','chat','actions'] as const)expect(loaded[field]).toEqual(input[field]);
  expect(input).toEqual(before);loaded.filters.banned_words!.push('another');expect(settings.filters.banned_words).toEqual(['spoiler']);
});

test('a current-voice preset keeps the chosen sandbox voice and is not immediately marked modified',()=>{
  const input=draft(),settings=captureProcessing(input,defaultAppearance,true,8);settings.profile_id=null;
  const loaded=loadProcessing(input,settings);expect(loaded.profile_id).toBe('chosen-voice');
  const current=captureProcessing(loaded,defaultAppearance,true,8);expect(sameProcessing(current,settings)).toBe(true);
  current.analysis.repair_spaces=!settings.analysis.repair_spaces;expect(sameProcessing(current,settings)).toBe(false);
});

test('preset comparison ignores object ordering but retains array order and explicit voice differences',()=>{
  const settings=captureProcessing(draft(),defaultAppearance,true,8);
  const reordered=Object.fromEntries(Object.entries(settings).reverse()) as typeof settings;
  expect(sameProcessing(settings,reordered)).toBe(true);expect(sameProcessing(settings,{...settings,profile_id:'different'})).toBe(false);
  expect(sameProcessing(settings,undefined)).toBe(false);
});

test('processing summaries describe language, cleanup, filters, review, delivery and overlays',()=>{
  const settings=captureProcessing(draft(),defaultAppearance,false,12);settings.language='pl';settings.analysis={...settings.analysis,enabled:true,repair_spaces:true,repair_diacritics:true,express_reactions:true};
  const summary=processingSummary(settings).join(' ');for(const value of ['Polish','language characters','missing spaces','Reaction sounds','Review: Human approval','speech: phrase-by-phrase styles','12s'])expect(summary).toContain(value);
});

test('complete option details preserve literal pronunciation text and enumerate every stored generation field',()=>{
  const input=draft();input.analysis.seven_tv_pronunciations={mode:'auto',skip:'manual'};input.analysis.replacements=[{find:'auto',replace:'profile'}];
  input.speech.generation={...NATIVE_GENERATION_DEFAULTS,language_id:'pl',instruct:'calm and warm',duration:12};
  const settings=captureProcessing(input,{...defaultAppearance,custom_assets:['image-one','image-two']},false,17,{cooldown_seconds:4,max_pending:23});
  const sections=processingOptionSections(settings);expect(sections).toHaveLength(7);
  const all=sections.flatMap(section=>section.rows);expect(all.find(row=>row.label.endsWith('7TV pronunciations · mode'))?.value).toBe('auto');
  expect(all.find(row=>row.label.endsWith('Pronunciation replacements 1 · Find'))?.value).toBe('auto');
  expect(all.find(row=>row.label.endsWith('Pronunciation replacements 1 · Say instead'))?.value).toBe('profile');
  expect(sections.find(section=>section.title==='Speech generation')!.rows).toHaveLength(Object.keys(input.speech.generation).length+3);
  expect(all.find(row=>row.label==='Main design · Custom avatar images')?.value).toBe('2 images');
  expect(all.find(row=>row.label.endsWith('Gap between alerts (seconds)'))?.value).toBe('4');
  expect(all.map(row=>row.value).join(' ')).not.toContain('image-one');
});

test('a complete captured preset retains optional native, routing and design settings across loading without sharing references',()=>{
  const input=draft();input.speech.generation={...NATIVE_GENERATION_DEFAULTS,num_step:48,language_id:'pl',duration:9,instruct:'low pitch'};
  input.filters={...input.filters,patterns:['spoiler.*'],banned_words:['spoiler'],rules:[{min_amount:12,command:'!read',tier:'vip',profile_id:'chosen-voice',appearance_id:'named'}],appearances:[{id:'named',name:'Night scene',appearance:{...defaultAppearance,position_x:25,enter_ms:710}}],default_appearance_id:'named'};
  const settings=captureProcessing(input,{...defaultAppearance,background_opacity:.25,custom_assets:['one','two','three','four']},false,19,{cooldown_seconds:3,max_pending:24});
  const loaded=loadProcessing(draft(),settings);expect(loaded.speech).toEqual(input.speech);expect(loaded.filters).toEqual(input.filters);
  expect(settings.queue).toEqual({cooldown_seconds:3,max_pending:24});settings.filters.rules[0].command='changed';expect(loaded.filters.rules[0].command).toBe('!read');
  expect(loaded.chat).toEqual(draft().chat);expect(loaded.actions).toEqual(draft().actions);
});
