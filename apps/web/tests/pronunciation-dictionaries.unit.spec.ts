import {test,expect} from '@playwright/test';
import {analysisProblem,defaultAnalysis,sameAnalysis,validAnalysis,type AnalysisSettings,type PronunciationBank} from '../src/lib/donation-analysis';

const dictionary:PronunciationBank={id:'game-pl',name:'Polish games',language:'pl',enabled:true,entries:[{find:'LoL',replace:'Liga Legend'}]};

test('legacy analysis without dictionary fields is equivalent to the preserving defaults',()=>{
  const legacy={...defaultAnalysis};delete legacy.currency_mode;delete legacy.time_mode;delete legacy.pronunciation_banks;
  expect(validAnalysis(legacy)).toBe(true);expect(sameAnalysis(legacy,defaultAnalysis)).toBe(true);
  expect(analysisProblem(legacy)).toBeNull();
});

test('all seven dictionary languages and both reading modes survive typed validation',()=>{
  for(const language of ['en','pl','de','fr','it','sv','es'] as const){
    const value={...defaultAnalysis,currency_mode:'speak' as const,time_mode:'speak' as const,pronunciation_banks:[{...dictionary,language}]};
    expect(validAnalysis(value)).toBe(true);expect(analysisProblem(value)).toBeNull();
    expect(sameAnalysis(value,defaultAnalysis)).toBe(false);
  }
});

test('invalid language, missing entries and unknown money/time modes cannot restore as a draft',()=>{
  for(const patch of [{currency_mode:'guess'},{time_mode:'guess'},{pronunciation_banks:[{...dictionary,language:'hi'}]},{pronunciation_banks:[{...dictionary,entries:null}]}])expect(validAnalysis({...defaultAnalysis,...patch})).toBe(false);
});

test('dictionary duplicates, empty names and incomplete entries show actionable issues',()=>{
  for(const banks of [[dictionary,dictionary],[{...dictionary,name:' '}],[{...dictionary,entries:[{find:'',replace:'x'}]}],[{...dictionary,entries:[...dictionary.entries,...dictionary.entries]}]])expect(analysisProblem({...defaultAnalysis,pronunciation_banks:banks})).not.toBeNull();
});

test('disabled dictionaries retain their exact entries and participate in draft comparison',()=>{
  const value:AnalysisSettings={...defaultAnalysis,pronunciation_banks:[{...dictionary,enabled:false}]};
  expect(validAnalysis(value)).toBe(true);expect(analysisProblem(value)).toBeNull();
  expect(sameAnalysis(value,{...value,pronunciation_banks:[dictionary]})).toBe(false);
  expect(value.pronunciation_banks![0].entries).toEqual(dictionary.entries);
});
