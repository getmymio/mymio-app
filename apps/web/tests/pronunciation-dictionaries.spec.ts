import {test,expect} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {mockProcessingPresets} from './processing-presets-fixture';

test('sandbox language dictionaries, currency and clock choices stay private and survive reload',async({page})=>{
  const fixture=await mockSpeechSandbox(page);fixture.config.profile_languages!['sandbox-voice']='pl';
  await page.goto('/sandbox/?tab=tts');await page.getByRole('combobox',{name:'What would you like to test?',exact:true}).selectOption('donation');await page.getByRole('button',{name:'Options',exact:true}).click();await page.getByRole('tab',{name:'Text & pronunciation',exact:true}).click();
  await page.getByRole('checkbox',{name:'Prepare text before speech',exact:true}).check();
  const dictionaries=page.getByRole('group',{name:'Sandbox pronunciation dictionaries',exact:true});
  await dictionaries.getByRole('checkbox',{name:'Sandbox read currency amounts',exact:true}).check();
  await dictionaries.getByRole('checkbox',{name:'Sandbox read clock times',exact:true}).check();
  await dictionaries.getByText('Language dictionaries',{exact:false}).click();
  await dictionaries.getByRole('button',{name:'Add language dictionary',exact:true}).click();
  await expect(dictionaries.getByRole('combobox',{name:'Pronunciation dictionary 1 language',exact:true})).toHaveValue('pl');
  await dictionaries.getByRole('textbox',{name:'Pronunciation dictionary 1 name',exact:true}).fill('My Polish names');
  await dictionaries.getByRole('button',{name:'Add editable name & game examples',exact:true}).click();
  await expect(dictionaries.getByRole('textbox',{name:'Dictionary 1 spoken phrase 2',exact:true})).toHaveValue('Liga Legend');
  await page.getByRole('button',{name:'Done',exact:true}).click();await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('LoL: 12,50 zł o 18:30');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  const input=fixture.requests.find(row=>row.path==='/api/sandbox/prepare')!.body;
  expect(input.analysis).toMatchObject({currency_mode:'speak',time_mode:'speak',pronunciation_banks:[{name:'My Polish names',language:'pl',enabled:true,entries:[{find:'xQc'},{find:'LoL',replace:'Liga Legend'},{find:'GG'}]}]});
  expect(fixture.liveRequests).toEqual([]);await page.reload();
  await page.getByRole('button',{name:'Options',exact:true}).click();await page.getByRole('tab',{name:'Text & pronunciation',exact:true}).click();
  await expect(dictionaries.getByRole('checkbox',{name:'Sandbox read currency amounts',exact:true})).toBeChecked();
  await dictionaries.getByText('Language dictionaries',{exact:false}).click();
  await expect(dictionaries.getByRole('textbox',{name:'Pronunciation dictionary 1 name',exact:true})).toHaveValue('My Polish names');
  expect(fixture.liveRequests).toEqual([]);
});

test('preset full editor saves dictionaries and both modes without applying them to Live',async({page})=>{
  const fixture=await mockProcessingPresets(page);await page.setViewportSize({width:320,height:900});await page.goto('/sandbox/?tab=tts');
  await page.getByRole('button',{name:'Presets',exact:true}).click();await page.getByRole('button',{name:'Save current settings as preset',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Save processing preset',exact:true});
  await dialog.getByRole('textbox',{name:'Preset name',exact:true}).fill('Clock and game names');
  await dialog.locator('.preset-option-group > summary').filter({hasText:'2. Text cleanup and reading'}).click();
  const dictionaries=dialog.getByRole('group',{name:'Preset pronunciation dictionaries',exact:true});
  await dictionaries.getByRole('checkbox',{name:'Preset read currency amounts',exact:true}).check();
  await dictionaries.getByRole('checkbox',{name:'Preset read clock times',exact:true}).check();
  await dictionaries.getByText('Language dictionaries',{exact:false}).click();
  await dictionaries.getByRole('button',{name:'Add language dictionary',exact:true}).click();
  await dictionaries.getByRole('combobox',{name:'Pronunciation dictionary 1 language',exact:true}).selectOption('sv');
  await dictionaries.getByRole('button',{name:'Add editable name & game examples',exact:true}).click();
  await dictionaries.getByRole('checkbox',{name:'Use pronunciation dictionary 1',exact:true}).uncheck();
  await dialog.getByRole('button',{name:'Save preset',exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(fixture.presets.find(row=>row.name==='Clock and game names')!.settings.analysis).toMatchObject({currency_mode:'speak',time_mode:'speak',pronunciation_banks:[{language:'sv',enabled:false,entries:[{find:'xQc'},{find:'LoL'},{find:'GG',replace:'bra spelat'}]}]});
  expect(fixture.liveRequests).toEqual([]);expect(fixture.presetState.active).toBeNull();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('Simple sandbox exposes the two local reading switches without dictionary editing',async({page})=>{
  await mockSpeechSandbox(page);await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','simple'));
  await page.goto('/sandbox/?tab=tts');await page.getByRole('button',{name:'Options',exact:true}).click();await page.getByRole('tab',{name:'Text & pronunciation',exact:true}).click();await page.getByRole('checkbox',{name:'Prepare text before speech',exact:true}).check();
  const quick=page.getByRole('group',{name:'Sandbox pronunciation dictionaries',exact:true});
  await expect(quick.getByRole('checkbox',{name:'Sandbox read currency amounts',exact:true})).toBeEnabled();
  await expect(quick.getByRole('checkbox',{name:'Sandbox read clock times',exact:true})).toBeEnabled();
  await expect(quick.getByText('Language dictionaries',{exact:false})).toBeHidden();
});
