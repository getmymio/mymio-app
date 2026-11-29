import {test,expect} from '@playwright/test';
import {analysisProblem,defaultAnalysis,expressiveAnalysis,POLISH_EXPRESSIVE_MODEL,readyPolishExpressiveModel,validAnalysis} from '../src/lib/donation-analysis';
import {appendNativeSpeechTag,nativeSpeechTags} from '../src/lib/native-speech-tags';
import {expressiveSandbox,type SandboxInput} from '../src/lib/speech-sandbox';
import {defaultLiveSettings} from '../src/lib/streamer-defaults';

test('old analysis drafts remain valid while an explicit reaction flag must be boolean',()=>{
  const {express_reactions:_new,...legacy}=structuredClone(defaultAnalysis);
  expect(validAnalysis(legacy)).toBe(true);
  expect(defaultAnalysis.express_reactions).toBe(true);
  for(const value of [false,true])expect(validAnalysis({...legacy,express_reactions:value})).toBe(true);
  for(const value of ['false','true',null,0,{}]){
    const malformed={...legacy,express_reactions:value};
    expect(validAnalysis(malformed)).toBe(false);
    expect(analysisProblem(malformed as unknown as typeof defaultAnalysis)).toContain('reactions');
  }
});

test('expressive reading changes its draft switches without discarding saved preferences',()=>{
  const saved={...structuredClone(defaultAnalysis),language:'sv' as const,model_id:'my-local-model',timeout_seconds:19,
    express_reactions:false,emoji_mode:'skip' as const,emoticon_mode:'skip' as const,
    replacements:[{find:'Mymio',replace:'my me oh'}],seven_tv_pronunciations:{Custom:'custom reading'}};
  const before=structuredClone(saved),draft=expressiveAnalysis(saved);
  expect(draft).toMatchObject({enabled:true,repair_diacritics:true,repair_spaces:true,express_reactions:true,
    language:'sv',model_id:'my-local-model',timeout_seconds:19,emoji_mode:'reaction',emoticon_mode:'reaction',replacements:saved.replacements,seven_tv_pronunciations:saved.seven_tv_pronunciations});
  expect(saved).toEqual(before);
});

test('explicit Polish preset uses only the installed compatible Bielik and never changes non-Polish choices',()=>{
  const polish={...structuredClone(defaultAnalysis),language:'pl' as const,model_id:'keep-my-model'};
  const bielik={id:POLISH_EXPRESSIVE_MODEL,name:'Bielik 1.5B',language_codes:['pl'],ready:true};
  expect(expressiveAnalysis(polish,[bielik]).model_id).toBe(POLISH_EXPRESSIVE_MODEL);
  expect(expressiveAnalysis(polish,[{...bielik,ready:false}]).model_id).toBe('keep-my-model');
  expect(expressiveAnalysis(polish,[{...bielik,language_codes:['en']}]).model_id).toBe('keep-my-model');
  expect(expressiveAnalysis(polish,[{...bielik,language_codes:undefined}]).model_id).toBe('keep-my-model');
  expect(expressiveAnalysis(polish).model_id).toBe('keep-my-model');
  for(const language of ['auto','en','de','fr','it','sv','es'] as const)
    expect(expressiveAnalysis({...polish,language},[bielik]).model_id).toBe('keep-my-model');
  expect(readyPolishExpressiveModel([{...bielik,ready:undefined,status:'ready'}])?.id).toBe(POLISH_EXPRESSIVE_MODEL);
  expect(polish.model_id).toBe('keep-my-model');
});

test('private Polish preset enables automatic recorded styles and keeps the selected voice and model',()=>{
  const input:SandboxInput={kind:'question',text:'Keep my question',user:'Viewer',amount:20,currency:'PLN',tier:'vip',language:'sv',profile_id:'my-voice',routing:false,
    analysis:structuredClone(defaultAnalysis),filters:structuredClone(defaultLiveSettings),actions:{enabled:true,actions:[]},
    chat:{enabled:true,settings:{enabled:true,language:'sv',model_id:'reply-model',persona_id:null,temperature:.7,max_tokens:128,model_selection:'manual',model_by_language:{},reply_mode:'fast',fallback_model_id:null,content_mode:'open'},persona_id:null,action_id:null,extra_prompt:'Keep this'},
    review:{mode:'manual',model_id:'review-model'},expression:{enabled:false,model_selection:'manual',model_id:'delivery-model',donation_language:'auto',max_segments:12,timeout_seconds:12},
    speech:{mode:'natural',quality:'profile',speed:1.1,generation:null}};
  const before=structuredClone(input),draft=expressiveSandbox(input);
  expect(draft).toMatchObject({kind:'donation',text:'Czescwszystkim! Dziekujeza superstream :) ❤️ KEKW',language:'pl',profile_id:'my-voice',routing:true,
    analysis:{enabled:true,repair_diacritics:true,repair_spaces:true,express_reactions:true},
    expression:{enabled:true,model_id:'delivery-model'},speech:{mode:'automatic',speed:1.1},chat:{enabled:false}});
  expect(draft.filters).toEqual(input.filters);expect(draft.review).toEqual(input.review);expect(input).toEqual(before);
  const ready={id:POLISH_EXPRESSIVE_MODEL,language_codes:['pl'],status:'ready'};
  const shared=expressiveSandbox(input,{models:[ready]});
  expect(shared.analysis.model_id).toBe(POLISH_EXPRESSIVE_MODEL);
  expect(shared.expression).toMatchObject({model_selection:'manual',model_id:POLISH_EXPRESSIVE_MODEL});
  expect(input).toEqual(before);
  const unavailable=expressiveSandbox(input,{models:[{...ready,status:'available'}]});
  expect(unavailable.analysis.model_id).toBe(input.analysis.model_id);
  expect(unavailable.expression.model_id).toBe(input.expression.model_id);
});

test('the native palette exposes all documented sounds and never invents emotion tags',()=>{
  const names=nativeSpeechTags.map(([name])=>name);
  expect(names).toEqual(['laughter','sigh','confirmation-en','question-en','question-ah','question-oh','question-ei','question-yi','surprise-ah','surprise-oh','surprise-wa','surprise-yo','dissatisfaction-hnn']);
  for(const name of names)expect(appendNativeSpeechTag('Cześć!',name,1000)).toBe(`Cześć! [${name}]`);
  expect(appendNativeSpeechTag('','laughter')).toBe('[laughter]');
  expect(appendNativeSpeechTag('Cześć!\n','sigh')).toBe('Cześć!\n[sigh]');
  expect(appendNativeSpeechTag('Text','happy' as typeof names[number])).toBe('Text');
});

test('native controls are appended whole or left untouched at a message limit',()=>{
  expect(appendNativeSpeechTag('1234567890','laughter',15)).toBe('1234567890');
  expect(appendNativeSpeechTag('1234','sigh',11)).toBe('1234 [sigh]');
  expect(appendNativeSpeechTag('Polskie słowa','question-ah',1000)).toBe('Polskie słowa [question-ah]');
});
