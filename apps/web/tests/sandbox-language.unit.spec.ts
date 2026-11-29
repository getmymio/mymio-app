import {test,expect} from '@playwright/test';
import {initialSandbox,sandboxEffectiveLanguage,sandboxLanguageChoice,type SandboxConfig} from '../src/lib/speech-sandbox';
import {defaultAnalysis} from '../src/lib/donation-analysis';
import {defaultAppearance,defaultLiveSettings} from '../src/lib/streamer-defaults';

function config():SandboxConfig{return {defaults:{profile_id:'pl-voice',analysis:structuredClone(defaultAnalysis),filters:{...structuredClone(defaultLiveSettings),default_profile_id:'pl-voice'},
  chat:{enabled:false,language:'en',model_id:'small',persona_id:null,temperature:.7,max_tokens:128,model_selection:'manual',model_by_language:{},reply_mode:'fast',fallback_model_id:null,content_mode:'open'},actions:{enabled:false,actions:[]},expression:{enabled:false,model_selection:'auto',model_id:'small',donation_language:'auto',max_segments:8,timeout_seconds:12},review:{mode:'off',model_id:null},speech:{mode:'natural',quality:'profile',speed:null,generation:null}},models:[],personas:[],profiles:[],languages:[],appearance:structuredClone(defaultAppearance),runtime:{runtime_available:true,message:null},profile_languages:{'pl-voice':'pl','sv-voice':'sv'},profile_language_sources:{'pl-voice':'sample','sv-voice':'profile'}};}

test('initial automatic language and message use the default voice sample language before the stream language',()=>{
  const value=config(),input=initialSandbox(value);
  expect(input.language).toBe('auto');expect(input.text).toContain('Czesc');
  expect(sandboxLanguageChoice(input,value)).toEqual({language:'pl',source:'sample',profile_id:'pl-voice'});
});

test('automatic language follows selected and routed voice while explicit test override stays selected',()=>{
  const value=config(),input=initialSandbox(value);
  input.profile_id='sv-voice';expect(sandboxEffectiveLanguage(input,value)).toBe('sv');
  input.profile_id=null;input.filters.rules=[{min_amount:20,profile_id:'sv-voice',tier:null,command:null}];input.amount=20;
  expect(sandboxEffectiveLanguage(input,value)).toBe('sv');
  input.language='fr';expect(sandboxLanguageChoice(input,value)).toMatchObject({language:'fr',source:'manual'});
  input.amount=5;expect(sandboxEffectiveLanguage(input,value)).toBe('fr');input.language='auto';expect(sandboxEffectiveLanguage(input,value)).toBe('pl');
});

test('unknown or absent sample language uses declared stream language and keeps unrelated personality intact',()=>{
  const value=config(),input=initialSandbox(value),before=structuredClone(input.chat);value.profile_languages={};input.chat.settings.language='de';
  const personality=structuredClone(input.chat);
  expect(sandboxLanguageChoice(input,value)).toEqual({language:'de',source:'fallback',profile_id:'pl-voice'});
  expect(input.chat).toEqual(personality);expect(before.settings.language).toBe('en');
});

test('main setup language fills in for speech and saved persona language still drives auto replies',()=>{
  const value={...config(),primary_language:'pl' as const},input=initialSandbox(value);
  input.kind='tts';input.profile_id='sv-voice';
  expect(sandboxEffectiveLanguage(input,value)).toBe('sv');
  input.profile_id=null;input.routing=false;
  expect(sandboxLanguageChoice(input,value)).toMatchObject({language:'pl',source:'primary'});
  input.kind='question';input.chat.settings.language='fr';
  expect(sandboxLanguageChoice(input,value)).toMatchObject({language:'fr',source:'fallback'});
});
