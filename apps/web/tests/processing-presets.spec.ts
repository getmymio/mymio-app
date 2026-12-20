import {test,expect,type Page} from '@playwright/test';
import {mockProcessingPresets} from './processing-presets-fixture';
import {captureProcessing} from '../src/lib/processing-presets';
import {initialSandbox} from '../src/lib/speech-sandbox';
import {API} from '../src/lib/api';

const presets=(page:Page)=>page.getByRole('button',{name:'Presets',exact:true}).click();
const livePresets=(page:Page)=>page.getByRole('button',{name:'Processing presets',exact:true}).click();
async function testOptions(page:Page,section:string){
  await page.getByRole('button',{name:'Options',exact:true}).click();
  const options=page.getByRole('dialog',{name:'Private test options'});
  await options.getByRole('tab',{name:section}).click();
  return options;
}

test('loading and saving shared processing settings preserves private content and the entire AI persona',async({page})=>{
  const fixture=await mockProcessingPresets(page),input=initialSandbox(fixture.config);
  input.profile_id='sandbox-voice';input.text='Keep this private question';input.kind='question';input.user='Private viewer';input.amount=21;
  input.chat.enabled=true;input.chat.extra_prompt='PRIVATE PERSONA PROMPT';input.actions.actions[0].extra_prompt='PRIVATE ACTION PROMPT';
  const before=structuredClone(input);
  await page.addInitScript(({key,input,appearance})=>sessionStorage.setItem(key,JSON.stringify({version:1,updated_at:Date.now(),input,appearance,mapped_appearance:true,display_seconds:8})),{key:`mymio:speech-sandbox:v1:${API}`,input,appearance:fixture.config.appearance});
  await page.goto('/sandbox/?tab=tts');const picker=page.getByRole('combobox',{name:'Sandbox processing preset',exact:true});
  await presets(page);await picker.selectOption('polish-clean');await page.getByRole('button',{name:'Load into test',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue(before.text);
  await expect(page.getByRole('combobox',{name:'Sandbox language',exact:true})).toHaveValue('pl');
  await expect(page.getByRole('combobox',{name:'Sandbox voice profile',exact:true})).toHaveValue('sandbox-voice');
  const options=await testOptions(page,'Persona & actions');
  await expect(options.getByRole('textbox',{name:'Sandbox reply instructions',exact:true})).toHaveValue(before.chat.extra_prompt);
  await options.getByRole('button',{name:'Done',exact:true}).click();
  await presets(page);
  await page.getByRole('button',{name:'Save current settings as preset',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Save processing preset',exact:true});await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox',{name:'Preset name',exact:true}).fill('My Polish stream');await dialog.getByRole('textbox',{name:'Preset description',exact:true}).fill('Our tested reading setup.');
  await dialog.getByRole('button',{name:'Save preset',exact:true}).click();await expect(dialog).not.toBeVisible();
  const saved=fixture.presetRequests.find(row=>row.method==='POST'&&!row.path.endsWith('/apply'))!.body!;
  expect(saved).toMatchObject({name:'My Polish stream',settings:{language:'pl',profile_id:'sandbox-voice',analysis:{enabled:true,repair_spaces:true,repair_diacritics:true}}});
  for(const value of [before.text,before.user,'PRIVATE PERSONA PROMPT','PRIVATE ACTION PROMPT'])expect(JSON.stringify(saved)).not.toContain(value);
  expect(fixture.requests).toEqual([]);expect(fixture.liveRequests).toEqual([]);
  await page.reload();await presets(page);await expect(picker.getByRole('option',{name:'My Polish stream',exact:true})).toHaveCount(1);
});

test('sandbox fluent phrasing is private and is included when explicitly saving a processing preset',async({page})=>{
  const fixture=await mockProcessingPresets(page);
  fixture.config.defaults.expression.render_grouping='precise';
  await page.goto('/sandbox/?tab=tts');
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('donation');
  const options=await testOptions(page,'Voice & delivery');
  await options.getByRole('combobox',{name:'Sandbox speaking style'}).selectOption('automatic');
  const grouping=page.getByRole('combobox',{name:'Sandbox automatic phrasing',exact:true});
  await expect(grouping).toHaveValue('precise');
  await grouping.selectOption('fluent');expect(fixture.requests).toEqual([]);expect(fixture.presetRequests).toEqual([]);
  await options.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect.poll(()=>fixture.requests.length).toBe(1);
  expect(fixture.requests[0].body.expression).toMatchObject({render_grouping:'fluent'});
  await presets(page);await page.getByRole('button',{name:'Save current settings as preset',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Save processing preset',exact:true});
  await dialog.getByRole('textbox',{name:'Preset name',exact:true}).fill('Fluent private test');
  await dialog.getByRole('button',{name:'Save preset',exact:true}).click();await expect(dialog).not.toBeVisible();
  expect(fixture.presetRequests.find(row=>row.method==='POST'&&!row.path.endsWith('/apply'))?.body).toMatchObject({settings:{expression:{render_grouping:'fluent'}}});
  expect(fixture.config.defaults.expression.render_grouping).toBe('precise');
  expect(fixture.liveRequests).toEqual([]);
});

test('a saved sandbox preset can be previewed and explicitly applied in Streamer without touching persona settings',async({page})=>{
  const fixture=await mockProcessingPresets(page),preset={...structuredClone(fixture.presets[0]),id:'mine',name:'My reading setup',builtin:false};fixture.presets.push(preset);
  await page.goto('/streamer/');await livePresets(page);
  await page.getByRole('combobox',{name:'Live processing preset',exact:true}).selectOption('mine');
  await expect(page.locator('.processing-preset-summary')).toContainText('My reading setup');expect(fixture.presetRequests).toEqual([]);
  let release!:()=>void;fixture.presetState.gate=new Promise<void>(resolve=>{release=resolve;});
  await page.getByRole('button',{name:'Apply to new alerts',exact:true}).click();
  await expect.poll(()=>fixture.presetRequests.length).toBe(1);await expect(page.getByRole('button',{name:'Apply to new alerts',exact:true})).toBeDisabled();
  expect(fixture.presetRequests[0]).toEqual({path:'/api/processing-presets/mine/apply',method:'POST',body:null});
  release();await expect(page.getByText('My reading setup applied for new incoming alerts.',{exact:false})).toBeVisible();
  await expect(page.getByText('Live preset:',{exact:false})).toContainText('My reading setup');
  expect(fixture.liveRequests).toEqual([]);expect(fixture.requests).toEqual([]);
});

test('custom presets can be updated, renamed and deleted while applied settings stay unchanged',async({page})=>{
  const fixture=await mockProcessingPresets(page),input=initialSandbox(fixture.config),settings=captureProcessing(input,fixture.config.appearance,true,8);
  fixture.presets.push({id:'personal',name:'My setup',description:'Original',builtin:false,settings,issues:[]});
  await page.goto('/sandbox/?tab=tts');await presets(page);await page.getByRole('combobox',{name:'Sandbox processing preset',exact:true}).selectOption('personal');await page.getByRole('button',{name:'Load into test',exact:true}).click();
  await page.getByRole('combobox',{name:'Sandbox language',exact:true}).selectOption('pl');await presets(page);await expect(page.getByText('· Modified',{exact:false})).toBeVisible();
  await page.getByRole('button',{name:'Update selected preset',exact:true}).click();await expect.poll(()=>fixture.presets.find(row=>row.id==='personal')!.settings.language).toBe('pl');
  await page.getByRole('button',{name:'Rename',exact:true}).click();let dialog=page.getByRole('dialog',{name:'Rename processing preset',exact:true});
  await dialog.getByRole('textbox',{name:'Preset name',exact:true}).fill('Renamed setup');await dialog.getByRole('button',{name:'Save name',exact:true}).click();await expect(dialog).not.toBeVisible();
  const liveBefore=structuredClone(fixture.presetState.current);
  await page.getByRole('button',{name:'Delete',exact:true}).click();dialog=page.getByRole('dialog',{name:'Delete processing preset',exact:true});
  await expect(dialog).toContainText('Applied live settings and the current test remain unchanged.');await dialog.getByRole('button',{name:'Delete preset',exact:true}).click();
  await expect(dialog).not.toBeVisible();expect(fixture.presets.some(row=>row.id==='personal')).toBe(false);expect(fixture.presetState.current).toEqual(liveBefore);
  await page.getByRole('dialog',{name:'Processing presets',exact:true}).getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Sandbox language',exact:true})).toHaveValue('pl');
});

test('missing resources block live apply but the preset can be opened in Sandbox for correction',async({page})=>{
  const fixture=await mockProcessingPresets(page);fixture.presets[0].issues=[{code:'missing_model',message:'Download or choose the required local repair model first.'}];
  await page.goto('/streamer/');await livePresets(page);await page.getByRole('combobox',{name:'Live processing preset',exact:true}).selectOption('polish-clean');
  await expect(page.getByRole('button',{name:'Apply to new alerts',exact:true})).toBeDisabled();
  await page.getByRole('link',{name:'Review this preset in Sandbox',exact:true}).click();await expect(page.getByRole('combobox',{name:'Sandbox processing preset',exact:true})).toHaveValue('polish-clean');
  await expect(page.getByRole('button',{name:'Load into test',exact:true})).toBeEnabled();expect(fixture.presetRequests).toEqual([]);
});

test('save failure keeps the form and draft and mobile modal keyboard focus returns to its trigger',async({page})=>{
  const fixture=await mockProcessingPresets(page);await page.setViewportSize({width:320,height:900});await page.goto('/sandbox/?tab=tts');
  await presets(page);
  await page.getByRole('button',{name:'Save current settings as preset',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Save processing preset',exact:true});
  await dialog.getByRole('textbox',{name:'Preset name',exact:true}).fill('Keep my draft');fixture.presetState.saveError='Preset storage is temporarily unavailable.';
  await dialog.getByRole('button',{name:'Save preset',exact:true}).click();await expect(dialog.getByRole('alert')).toContainText('temporarily unavailable');await expect(dialog.getByRole('textbox',{name:'Preset name',exact:true})).toHaveValue('Keep my draft');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();await expect(page.getByRole('button',{name:'Save current settings as preset',exact:true})).toBeFocused();
  expect(fixture.requests).toEqual([]);expect(fixture.liveRequests).toEqual([]);
});

test('unsaved analysis blocks applying a preset across tabs and the editor refreshes after acknowledged apply',async({page})=>{
  const fixture=await mockProcessingPresets(page);await page.goto('/streamer/?tab=analysis');
  const hub=page.getByRole('region',{name:'Donation analysis hub',exact:true});
  const enabled=hub.getByRole('checkbox',{name:'Enable donation analysis',exact:true});
  await expect(hub.getByRole('button',{name:'Save analysis settings',exact:true})).toBeDisabled();await enabled.check();
  await page.getByRole('tab',{name:'Dashboard',exact:true}).click();
  await livePresets(page);await page.getByRole('combobox',{name:'Live processing preset',exact:true}).selectOption('polish-clean');
  await expect(page.getByRole('button',{name:'Apply to new alerts',exact:true})).toBeDisabled();
  await page.getByRole('link',{name:'Review unsaved analysis changes',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Processing presets',exact:true})).toBeHidden();
  await expect(enabled).toBeChecked();await hub.getByRole('button',{name:'Save analysis settings',exact:true}).click();
  await expect.poll(()=>fixture.analysisRequests.length).toBe(1);await expect(hub.getByRole('button',{name:'Save analysis settings',exact:true})).toBeDisabled();
  await livePresets(page);await page.getByRole('combobox',{name:'Live processing preset',exact:true}).selectOption('polish-clean');
  await page.getByRole('button',{name:'Apply to new alerts',exact:true}).click();
  await expect(page.getByText(/applied for new incoming alerts/)).toBeVisible();
  await page.getByRole('button',{name:'Close processing presets',exact:true}).click();
  await expect(hub.getByRole('combobox',{name:'Donation analysis language',exact:true})).toHaveValue('pl');
  await expect(hub.getByRole('checkbox',{name:'Restore missing language characters',exact:true})).toBeChecked();
  await expect(hub.getByRole('checkbox',{name:'Restore missing spaces',exact:true})).toBeChecked();
  await expect(hub.getByRole('button',{name:'Save analysis settings',exact:true})).toBeDisabled();
  expect(fixture.presetRequests).toHaveLength(1);expect(fixture.presetRequests[0].path).toBe('/api/processing-presets/polish-clean/apply');
});
