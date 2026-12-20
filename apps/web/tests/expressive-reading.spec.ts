import {test,expect,type Page} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {POLISH_EXPRESSIVE_MODEL} from '../src/lib/donation-analysis';

async function loadExpressiveExample(page:Page){
  await page.getByRole('button',{name:'Examples & sounds',exact:true}).click();
  const examples=page.getByRole('dialog',{name:'Examples & vocal sounds',exact:true});
  await examples.getByRole('button',{name:'Expressive Polish donation',exact:true}).click();
}

async function openReadingOptions(page:Page){
  await page.getByRole('button',{name:'Options',exact:true}).click();
  const options=page.getByRole('dialog',{name:'Private test options',exact:true});
  await options.getByRole('tab',{name:'Text & pronunciation',exact:true}).click();
  return options;
}

test('Polish expressive reading configures a private draft without changing the saved voice or options',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  heart.config.defaults.expression.enabled=false;heart.config.defaults.speech.mode='natural';
  delete heart.config.defaults.analysis.express_reactions;
  const saved=structuredClone(heart.config.defaults);
  await page.goto('/sandbox/?tab=tts');
  await loadExpressiveExample(page);
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Czescwszystkim! Dziekujeza superstream :) ❤️ KEKW');
  await expect(page.getByRole('combobox',{name:'Sandbox language',exact:true})).toHaveValue('pl');
  const options=await openReadingOptions(page);
  const reactions=options.getByRole('checkbox',{name:'Sandbox express reactions as sounds',exact:true});
  await expect(reactions).toBeChecked();await reactions.uncheck();await reactions.check();
  await options.getByRole('button',{name:'Done',exact:true}).click();
  expect(heart.requests).toEqual([]);expect(heart.config.defaults).toEqual(saved);
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(1);
  expect(heart.requests[0]).toMatchObject({path:'/api/sandbox/prepare',body:{kind:'donation',language:'pl',
    analysis:{enabled:true,repair_diacritics:true,repair_spaces:true,express_reactions:true},
    expression:{enabled:true},speech:{mode:'automatic'},chat:{enabled:false}}});
  expect(heart.config.defaults).toEqual(saved);expect(heart.liveRequests).toEqual([]);
});

test('sandbox sound palette changes its text draft and does not render or dispatch an alert',async({page})=>{
  const heart=await mockSpeechSandbox(page);await page.goto('/sandbox/?tab=tts');
  const text=page.getByRole('textbox',{name:'Sandbox message',exact:true});await text.fill('Dziękuję!');
  await page.getByRole('button',{name:'Examples & sounds',exact:true}).click();
  const examples=page.getByRole('dialog',{name:'Examples & vocal sounds',exact:true});
  await examples.getByText('Insert a vocal sound',{exact:true}).click();
  const palette=examples.getByRole('group',{name:'Native speech sounds',exact:true});
  await expect(palette.getByRole('button')).toHaveCount(13);
  await palette.getByRole('button',{name:'Insert sigh sound',exact:true}).click();
  await palette.getByRole('button',{name:'Insert surprise-wa sound',exact:true}).click();
  await examples.getByRole('button',{name:'Done',exact:true}).click();
  await expect(text).toHaveValue('Dziękuję! [sigh] [surprise-wa]');
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
});

test('explicit Polish preset selects ready Bielik for repair and delivery only in this draft',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  heart.config.models.push({...heart.config.models[0],id:POLISH_EXPRESSIVE_MODEL,name:'Bielik 1.5B',language_codes:['pl'],status:'ready'});
  const saved=structuredClone(heart.config.defaults);
  await page.goto('/sandbox/?tab=tts');
  await loadExpressiveExample(page);
  const options=await openReadingOptions(page);
  await expect(options.getByRole('combobox',{name:'Sandbox repair model',exact:true})).toHaveValue(POLISH_EXPRESSIVE_MODEL);
  await options.getByRole('button',{name:'Done',exact:true}).click();
  expect(heart.requests).toEqual([]);
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(1);
  expect(heart.requests[0]).toMatchObject({path:'/api/sandbox/prepare',body:{analysis:{model_id:POLISH_EXPRESSIVE_MODEL},expression:{model_selection:'manual',model_id:POLISH_EXPRESSIVE_MODEL}}});
  expect(heart.config.defaults).toEqual(saved);expect(heart.liveRequests).toEqual([]);
});
