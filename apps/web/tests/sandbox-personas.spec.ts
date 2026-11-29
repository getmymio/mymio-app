import {test,expect,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {API} from '../src/lib/api';
import type {SandboxPersonaPreset} from '../src/lib/speech-sandbox';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {HEART} from './heart-fixture';

const raw=JSON.parse(readFileSync(resolve(process.cwd(),'../../core/mymio_heart/sandbox_personas.json'),'utf8'));
const personaPath=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/sandbox/?tab=personas';
const presets:SandboxPersonaPreset[]=raw.personas.map((preset:SandboxPersonaPreset)=>({...preset,prompts:Object.fromEntries(Object.entries(preset.prompts).map(([language,prompt])=>[language,`${raw.instructions[language].replace('{name}',preset.name)}\n${prompt}`]))}));
const find=(id:string)=>{const preset=presets.find(item=>item.id===id);if(!preset)throw new Error(`Missing persona fixture ${id}`);return preset;};
async function setup(page:Page){const heart=await mockSpeechSandbox(page);heart.config.persona_presets=presets;return heart;}
async function choose(page:Page,preset:SandboxPersonaPreset){await page.getByRole('button',{name:'Choose a test persona',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Choose a test persona',exact:true});await dialog.getByRole('textbox',{name:'Search test personas',exact:true}).fill(preset.inspired_by);await dialog.getByRole('group',{name:'Fictional persona presets'}).getByRole('button',{name:new RegExp(preset.name)}).click();await dialog.getByRole('button',{name:`Use ${preset.name}`,exact:true}).click();await expect(dialog).toHaveCount(0);}

test('restores recommended persona routing after a private model override',async({page})=>{
  const heart=await setup(page);
  Object.assign(heart.config.defaults.chat,{model_selection:'recommended',reply_mode:'quality',model_by_language:{en:'sandbox-small'}});
  heart.config.models.push({...heart.config.models[0],id:'gemma4-e4b-it-q4_0',name:'Gemma 4 E4B',persona_preferred:true});
  await page.goto(personaPath);
  await page.getByRole('button',{name:'Options',exact:true}).click();
  await page.getByRole('tab',{name:'Persona & actions',exact:true}).click();
  const model=page.getByRole('combobox',{name:'Sandbox reply model',exact:true});
  await expect(model).toHaveValue('');
  await expect(model).toContainText('Use saved recommendation');
  await expect(page.getByText('Gemma 4 E4B is ready for this test.',{exact:true})).toBeVisible();
  await model.selectOption('sandbox-small');
  await expect(model).toHaveValue('sandbox-small');
  await model.selectOption('');
  await expect(model).toHaveValue('');
  await page.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Try the saved persona recommendation.');
  await page.getByRole('button',{name:'Generate reply',exact:true}).click();
  await expect.poll(()=>heart.requests.find(item=>item.path==='/api/sandbox/prepare')?.body.chat).toMatchObject({
    settings:{model_selection:'recommended',model_by_language:{en:'sandbox-small'}}});
  expect(heart.liveRequests).toEqual([]);
});

test('uses an explicit model for a private Other reply language',async({page})=>{
  const heart=await setup(page);
  heart.config.defaults.chat.custom_reply_language=null;
  await page.goto(personaPath);
  await page.getByRole('button',{name:'Options',exact:true}).click();
  await page.getByRole('tab',{name:'Persona & actions',exact:true}).click();
  await page.getByRole('checkbox',{name:'Use another reply language',exact:true}).check();
  await page.getByRole('textbox',{name:'Sandbox other reply language',exact:true}).fill('Português');
  const model=page.getByRole('combobox',{name:'Sandbox reply model',exact:true});
  await expect(model).toHaveValue('');
  await model.selectOption('sandbox-small');
  await page.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Test a reply in a manually chosen language.');
  await page.getByRole('button',{name:'Generate reply',exact:true}).click();
  await expect.poll(()=>heart.requests.find(item=>item.path==='/api/sandbox/prepare')?.body.chat).toMatchObject({
    model_id:'sandbox-small',settings:{custom_reply_language:'Português'}});
  expect(heart.config.defaults.chat.custom_reply_language).toBeNull();
  expect(heart.liveRequests).toEqual([]);
});

async function missingRecommendation(page:Page,withFallback=false){
  const heart=await setup(page),recommended=heart.config.models[1];
  Object.assign(heart.config.defaults.chat,{model_selection:'recommended',reply_mode:'quality',max_tokens:400});
  heart.config.reply_token_limit=512;
  recommended.persona_preferred_for=['en'];
  const quality={language:'en',requested_model_id:recommended.id,selected_model_id:withFallback?'sandbox-small':null,
    fallback_used:withFallback,reason:`Download ${recommended.name} or choose a different model.`};
  const fast={...quality,requested_model_id:'sandbox-small',selected_model_id:'sandbox-small',fallback_used:false,reason:null};
  heart.config.model_resolution_by_language={en:quality};
  heart.config.model_resolution_by_reply_mode={quality:{en:quality},fast:{en:fast}};
  heart.config.recommended_reply_models_by_mode={quality:{en:[recommended.id,'sandbox-small']},fast:{en:['sandbox-small',recommended.id]}};
  return {heart,recommended,quality};
}

test('offers two language-specific recommendations for each answer length',async({page})=>{
  const heart=await setup(page),[small,large]=heart.config.models;
  Object.assign(large,{status:'ready'});
  const alternateShort={...small,id:'alternate-short',name:'Second short model'};
  const alternateFuller={...large,id:'alternate-fuller',name:'Second fuller model'};
  const polish={...small,id:'polish-only',name:'Polish recommendation',language_codes:['pl']};
  heart.config.models.push(alternateShort,alternateFuller,polish);
  heart.config.recommended_reply_models_by_mode={fast:{en:[small.id,alternateShort.id],pl:[polish.id,small.id]},
    quality:{en:[large.id,alternateFuller.id],pl:[polish.id,small.id]}};
  await page.goto(personaPath);
  const group=page.getByRole('group',{name:'Recommended reply models',exact:true});
  const length=page.getByRole('combobox',{name:'Answer length',exact:true});
  await expect(group).toContainText('Recommended for short replies');
  await expect(group.getByRole('listitem')).toHaveCount(2);
  await expect(group.getByText(polish.name,{exact:true})).toHaveCount(0);
  await group.getByRole('button',{name:`Use ${alternateShort.name}`,exact:true}).click();
  await expect(group.getByRole('button',{name:`Use ${alternateShort.name}`,exact:true})).toHaveAttribute('aria-pressed','true');
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  const generate=page.getByRole('button',{name:'Generate reply',exact:true});
  await message.fill('What should I try first?');
  await generate.click();
  await expect.poll(()=>heart.requests[0]?.body.chat).toMatchObject({model_id:alternateShort.id,settings:{reply_mode:'fast'}});
  await length.selectOption('quality');
  await expect(group).toContainText('Recommended for long replies');
  await expect(group.getByRole('listitem')).toHaveCount(2);
  await expect(group).toContainText(large.name);
  await group.getByRole('button',{name:`Use ${alternateFuller.name}`,exact:true}).click();
  await generate.click();
  await expect.poll(()=>heart.requests[1]?.body.chat).toMatchObject({model_id:alternateFuller.id,settings:{reply_mode:'quality'}});
  expect(heart.liveRequests).toEqual([]);
});

test('offers both recovery actions and runs a smaller model with fuller answers',async({page})=>{
  const {heart}=await missingRecommendation(page);
  await page.goto(personaPath);
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  const generate=page.getByRole('button',{name:'Generate reply',exact:true});
  const answerLength=page.getByRole('combobox',{name:'Answer length',exact:true});
  await message.fill('Compare these two settings and explain when to switch.');
  await expect(page.getByRole('button',{name:'Download recommended model',exact:true})).toBeVisible();
  await expect(generate).toBeDisabled();
  await page.getByRole('button',{name:'Choose a different model',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Private test options',exact:true});
  await dialog.getByRole('combobox',{name:'Sandbox reply model',exact:true}).selectOption('sandbox-small');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await expect(answerLength).toHaveValue('quality');
  await expect(message).toHaveValue('Compare these two settings and explain when to switch.');
  await generate.click();
  await expect.poll(()=>heart.requests.find(item=>item.path==='/api/sandbox/prepare')?.body.chat).toMatchObject({
    model_id:'sandbox-small',settings:{reply_mode:'quality',max_tokens:400}});
  expect(heart.liveRequests).toEqual([]);
});

test('keeps a larger installed model selected when switching to concise answers',async({page})=>{
  const {heart,recommended}=await missingRecommendation(page,true);
  heart.config.models.push({...recommended,id:'sandbox-installed-large',name:'Installed 4B model',status:'ready',persona_preferred_for:[]});
  await page.goto(personaPath);
  await expect(page.getByRole('button',{name:'Download recommended model',exact:true})).toBeVisible();
  const generate=page.getByRole('button',{name:'Generate reply',exact:true});
  await expect(generate).toBeEnabled();
  await page.getByRole('button',{name:'Choose a different model',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Private test options',exact:true});
  await dialog.getByRole('combobox',{name:'Sandbox reply model',exact:true}).selectOption('sandbox-installed-large');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('combobox',{name:'Answer length',exact:true}).selectOption('fast');
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('What should I try first?');
  await generate.click();
  await expect.poll(()=>heart.requests.find(item=>item.path==='/api/sandbox/prepare')?.body.chat).toMatchObject({
    model_id:'sandbox-installed-large',settings:{reply_mode:'fast'}});
  expect(heart.liveRequests).toEqual([]);
});

test('downloads the recommendation only on request and resumes the same Sandbox draft',async({page})=>{
  const {heart,recommended,quality}=await missingRecommendation(page);
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  const job={id:'sandbox-model-download',kind:`chat:model:${recommended.id}`,status:'running',progress:25,message:'Downloading model.',created_at:new Date().toISOString()};
  const requests:string[]=[];
  let finish=false;
  await page.route(`${HEART}/api/chat/models/${recommended.id}/download`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    requests.push(route.request().method());
    await route.fulfill({status:202,headers,json:job});
  });
  await page.route(`${HEART}/api/jobs/${job.id}`,async route=>{
    if(finish){
      recommended.status='ready';
      Object.assign(quality,{selected_model_id:recommended.id,reason:null});
    }
    await route.fulfill({headers,json:finish?{...job,status:'complete',progress:100,message:'Model ready.'}:job});
  });
  await page.goto(personaPath);
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  const download=page.getByRole('button',{name:'Download recommended model',exact:true});
  await message.fill('What changed in this release?');
  await expect(download).toBeEnabled();
  expect(requests).toEqual([]);
  await download.click();
  await expect(page.getByRole('progressbar',{name:'Recommended model download progress',exact:true})).toHaveAttribute('value','25');
  await page.getByRole('button',{name:'Choose a different model',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Private test options',exact:true});
  finish=true;
  await expect(dialog.getByText(`${recommended.name} is ready for this test.`,{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('button',{name:'Generate reply',exact:true})).toBeEnabled();
  await expect(message).toHaveValue('What changed in this release?');
  await expect(page.getByRole('combobox',{name:'Answer length',exact:true})).toHaveValue('quality');
  expect(requests).toEqual(['POST']);
  expect(heart.requests).toEqual([]);
  expect(heart.liveRequests).toEqual([]);
});

test('browses fictional personalities without model calls, then applies only the confirmed preset to a private test',async({page})=>{
  const heart=await setup(page),preset=find('gilded-girl-scout');
  await page.goto(personaPath);await expect(page.getByRole('button',{name:'Generate reply',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Choose a test persona',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Choose a test persona',exact:true});
  await expect(dialog.getByRole('textbox',{name:'Search test personas',exact:true})).toBeFocused();
  await expect(dialog.getByRole('group',{name:'Fictional persona presets'}).getByRole('button')).toHaveCount(presets.length);
  await page.screenshot({path:resolve(process.cwd(),'../../.runtime/verification/persona-presets-gallery-desktop.png')});
  await dialog.getByRole('textbox',{name:'Search test personas',exact:true}).fill('Pokimane');
  await expect(dialog.getByRole('group',{name:'Fictional persona presets'}).getByRole('button')).toHaveCount(1);
  await dialog.getByRole('group',{name:'Fictional persona presets'}).getByRole('button',{name:new RegExp(preset.name)}).click();
  await expect(dialog.getByRole('region',{name:'Persona preview'})).toContainText(preset.summary);
  await expect(dialog.getByRole('region',{name:'Persona preview'})).toContainText(preset.strengths[0]);
  await expect(dialog.getByRole('region',{name:'Persona preview'})).toContainText(preset.rough_edges[0]);
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
  await dialog.getByRole('button',{name:`Use ${preset.name}`,exact:true}).click();
  await expect(page.locator('.sandbox-persona-choice')).toContainText(preset.name);
  await expect(page.getByRole('button',{name:'Generate reply',exact:true})).toBeEnabled();
  await page.getByRole('combobox',{name:'Sandbox language',exact:true}).selectOption('pl');
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('[q] Co myślisz o dzisiejszej grze?');
  await page.getByRole('button',{name:'Generate reply',exact:true}).click();
  await page.getByText('Analysis & delivery details',{exact:true}).click();await expect(page.locator('.sandbox-stages')).toBeVisible();
  const input=heart.requests[0].body as {chat:{enabled:boolean;preset_id:string;persona_id:null;settings:{persona_id:null;model_id:string}}};
  expect(input.chat).toMatchObject({enabled:true,preset_id:preset.id,persona_id:null,settings:{persona_id:null,model_id:'sandbox-small'}});
  expect(heart.config.defaults.chat.enabled).toBe(false);expect(heart.config.personas).toEqual([]);
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare']);expect(heart.liveRequests).toEqual([]);
});

test('shows all seven real translated prompts and distinct responsive avatars without changing the selected language',async({page})=>{
  const heart=await setup(page),preset=find('bald-possum');
  await page.goto(personaPath);await page.getByRole('combobox',{name:'Sandbox language',exact:true}).selectOption('pl');
  await page.getByRole('button',{name:'Choose a test persona',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Choose a test persona',exact:true});
  const cards=dialog.getByRole('group',{name:'Fictional persona presets'}).getByRole('button');
  await expect(cards).toHaveCount(presets.length);
  const identifiers=await cards.locator('svg[data-persona-avatar]').evaluateAll(elements=>elements.map(element=>element.getAttribute('data-persona-avatar')));
  expect(new Set(identifiers).size).toBe(presets.length);
  const labels=await cards.locator('svg[data-persona-avatar]').evaluateAll(elements=>elements.map(element=>element.getAttribute('aria-label')));
  expect(labels.every(label=>label?.includes('fictional avatar'))).toBe(true);
  await dialog.getByRole('group',{name:'Fictional persona presets'}).getByRole('button',{name:new RegExp(preset.name)}).click();
  const character=dialog.getByRole('group',{name:'Fictional persona presets'}).getByRole('button',{name:new RegExp(preset.name)});
  await character.hover();
  await expect.poll(()=>character.locator('.sandbox-persona-bob').evaluate(element=>getComputedStyle(element).animationName)).toContain('sandbox-persona-nod');
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect.poll(()=>character.locator('.sandbox-persona-bob').evaluate(element=>getComputedStyle(element).animationName)).toBe('none');
  await expect.poll(()=>character.locator('.sandbox-persona-mouth-talking').evaluate(element=>getComputedStyle(element).display)).toBe('none');
  await dialog.getByText('Inspect the translated prompt',{exact:true}).click();
  for(const language of ['en','pl','de','fr','it','sv','es'] as const){await dialog.getByRole('combobox',{name:'Preview persona prompt language',exact:true}).selectOption(language);await expect(dialog.locator('.sandbox-persona-prompt-text')).toHaveText(preset.prompts[language]);await expect(dialog.locator('.sandbox-persona-prompt-text')).toHaveAttribute('lang',language);}
  await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Choose a test persona',exact:true})).toBeFocused();
  await expect(page.getByRole('combobox',{name:'Sandbox language',exact:true})).toHaveValue('pl');
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
});

test('keeps preset drafts across reload and switches between preset, saved and neutral personas exclusively',async({page})=>{
  const heart=await setup(page),preset=find('bald-possum');
  heart.config.personas.push({id:'saved-persona',name:'My saved personality',language:'pl',answers:{},created_at:'2026-11-07',updated_at:'2026-11-07',personalization:'prompt',is_ai:true});
  await page.goto(personaPath);await choose(page,preset);
  await expect.poll(()=>page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)??'null')?.input.chat.preset_id,`mymio:speech-sandbox:v1:${API}`)).toBe(preset.id);
  await page.reload();await expect(page.locator('.sandbox-persona-choice')).toContainText(preset.name);
  await page.getByRole('button',{name:'Options',exact:true}).click();await page.getByRole('tab',{name:'Persona & actions',exact:true}).click();
  const selector=page.getByRole('combobox',{name:'Sandbox persona',exact:true});
  await selector.selectOption('saved-persona');
  await page.getByRole('button',{name:'Done',exact:true}).click();await expect(page.locator('.sandbox-persona-choice')).toContainText('My saved personality');
  await page.getByRole('button',{name:'Generate reply',exact:true}).click();await expect.poll(()=>heart.requests.length).toBe(1);
  expect(heart.requests[0].body.chat).toMatchObject({preset_id:null,persona_id:'saved-persona',settings:{persona_id:'saved-persona'}});
  await page.getByRole('button',{name:'Options',exact:true}).click();await page.getByRole('tab',{name:'Persona & actions',exact:true}).click();await selector.selectOption(`preset:${preset.id}`);await selector.selectOption('');
  await expect(selector).toHaveValue('');await page.getByRole('button',{name:'Done',exact:true}).click();await page.getByRole('button',{name:'Generate reply',exact:true}).click();await expect.poll(()=>heart.requests.length).toBe(2);
  expect(heart.requests[1].body.chat).toMatchObject({preset_id:null,persona_id:null,settings:{persona_id:null}});
  await page.getByRole('button',{name:'Options',exact:true}).click();await page.getByRole('tab',{name:'Persona & actions',exact:true}).click();await selector.selectOption(`preset:${preset.id}`);await page.getByRole('button',{name:'Use saved defaults',exact:true}).click();await page.getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.locator('.sandbox-persona-choice')).toContainText('Neutral test persona');
  expect(heart.liveRequests).toEqual([]);
});

test('keeps the actual previous reply persona visible when another character makes the result stale',async({page})=>{
  const heart=await setup(page),first=find('bald-possum'),next=find('gilded-girl-scout');
  heart.control.receipt.reply={text:'A fictional test reply.',model_id:'sandbox-small',persona_name:first.name,persona_temporary:true,persona_preset_id:first.id,persona_inspired_by:first.inspired_by};
  await page.goto(personaPath);await choose(page,first);await page.getByRole('button',{name:'Generate reply',exact:true}).click();
  await expect(page.locator('.sandbox-reply-persona')).toContainText(first.name);
  await choose(page,next);await expect(page.getByText('OUT OF DATE',{exact:true})).toBeVisible();
  await expect(page.locator('.sandbox-persona-choice')).toContainText(next.name);
  await expect(page.locator('.sandbox-reply-persona')).toContainText(first.name);
  await expect(page.locator('.sandbox-reply-persona')).not.toContainText(next.name);
  await expect(page.getByRole('button',{name:'Generate speech',exact:true})).toBeDisabled();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare']);expect(heart.liveRequests).toEqual([]);
});

test('uses saved character controls in the Sandbox and only saves back on a separate Live action',async({page})=>{
  const heart=await setup(page);
  heart.config.character_controls_available=true;
  const saved={id:'saved-persona',name:'My saved personality',language:'pl',answers:{vibe:'Warm | witty | candid'},
    created_at:'2026-11-07',updated_at:'2026-11-08',personalization:'prompt' as const,is_ai:true as const,character_controls:{fidelity:77,attitude:-22,energy:18}};
  heart.config.personas.push(saved);
  const writes:Array<{version:string|null;body:unknown}>=[];
  await page.route(`${HEART}/api/chat/personas/saved-persona?**`,async route=>{
    const request=route.request();
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'PATCH,OPTIONS'};
    if(request.method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const body=request.postDataJSON();
    writes.push({version:new URL(request.url()).searchParams.get('expected_updated_at'),body});
    await route.fulfill({headers,json:{...saved,...body,updated_at:'2026-11-09'}});
  });
  await page.goto(personaPath);
  await page.getByRole('combobox',{name:'Reply persona',exact:true}).selectOption(saved.id);
  await page.getByText('Character controls',{exact:true}).click();
  const influence=page.getByRole('slider',{name:'Questionnaire influence',exact:true});
  const attitude=page.getByRole('slider',{name:'Attitude & truthfulness',exact:true});
  const energy=page.getByRole('slider',{name:'Energy & theatricality',exact:true});
  const save=page.getByRole('button',{name:'Save for Live',exact:true});
  await expect(influence).toHaveValue('77');await expect(attitude).toHaveValue('-22');await expect(energy).toHaveValue('18');
  await expect(save).toBeDisabled();
  await influence.press('End');await attitude.press('End');await energy.press('Home');
  expect(heart.requests).toEqual([]);expect(writes).toEqual([]);
  await page.getByRole('button',{name:'Generate reply',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(1);
  const controls={fidelity:100,attitude:100,energy:-100};
  expect(heart.requests[0].body.chat).toMatchObject({persona_id:saved.id,character_controls:controls});
  expect(writes).toEqual([]);
  await save.click();
  await expect(page.getByText(`Character controls saved for ${saved.name} in Live.`,{exact:true})).toBeVisible();
  expect(writes).toEqual([{version:saved.updated_at,body:{character_controls:controls}}]);
  await expect(save).toBeDisabled();
  await expect(page.getByText('OUT OF DATE',{exact:true})).toHaveCount(0);
});

test('sample character controls stay private and reset when choosing another persona',async({page})=>{
  const heart=await setup(page),preset=find('gilded-girl-scout');
  heart.config.character_controls_available=true;
  await page.goto(personaPath);await choose(page,preset);
  await page.getByText('Character controls',{exact:true}).click();
  await page.getByRole('slider',{name:'Energy & theatricality',exact:true}).press('End');
  await expect(page.getByRole('button',{name:'Save for Live',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Generate reply',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(1);
  expect(heart.requests[0].body.chat).toMatchObject({preset_id:preset.id,character_controls:{fidelity:65,attitude:0,energy:100}});
  await page.getByRole('combobox',{name:'Reply persona',exact:true}).selectOption('');
  await expect(page.getByRole('slider',{name:'Energy & theatricality',exact:true})).toHaveValue('0');
  expect(heart.liveRequests).toEqual([]);
});

test('tests a fuller reply with a simple lookup toggle and keeps source details on the result',async({page})=>{
  const heart=await setup(page);
  heart.config.current_facts_available=true;
  heart.config.current_facts_provider='bing_news';
  heart.config.current_facts_public_references=true;
  heart.config.current_facts_video_search=true;
  heart.config.reply_token_limit=512;
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/sandbox/?tab=personas');
  const lookup=page.getByRole('checkbox',{name:'Check current facts online',exact:true});
  await expect(lookup).not.toBeChecked();
  await expect(page.getByText('Private tests send a short search to Bing News',{exact:false})).toHaveCount(0);
  await expect(lookup).not.toHaveAccessibleDescription(/Google News|private tests/);
  await page.getByRole('combobox',{name:'Answer length',exact:true}).selectOption('quality');
  await page.getByRole('button',{name:'Options',exact:true}).click();
  await page.getByRole('tab',{name:'Persona & actions',exact:true}).click();
  const budget=page.getByRole('spinbutton',{name:'Sandbox reply token limit',exact:true});
  await expect(budget).toHaveAttribute('max','512');
  await budget.fill('400');
  await page.getByRole('button',{name:'Done',exact:true}).click();
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  const generate=page.getByRole('button',{name:'Generate reply',exact:true});
  heart.control.receipt.reply={text:'Thanks for the question. Let us enjoy the stream!',model_id:'sandbox-small',
    current_facts:{status:'not_requested',sources:[]}};
  await message.fill('[q] Explain why a round-robin format is useful and give an example.');
  expect(heart.requests).toEqual([]);
  await generate.click();
  await expect.poll(()=>heart.requests.length).toBe(1);
  expect(heart.requests[0].body.chat).toMatchObject({settings:{current_facts:false,reply_mode:'quality',max_tokens:400}});
  await expect(page.getByText('Thanks for the question. Let us enjoy the stream!',{exact:true}).first()).toBeVisible();
  await expect(page.getByText('No news search was run for this question.',{exact:true})).toBeVisible();

  heart.control.receipt.reply={text:'Example News reports that the championship took place in Stockholm.',model_id:null,reply_origin:'news',
    current_facts:{status:'matched',provider:'google_news',checked_at:'2026-11-26T12:00:00Z',
      attempted_providers:['bing_news','google_news'],answer_method:'headline_digest',sources:[{title:'Example championship',
      url:'https://news.google.com/rss/articles/example-championship',publisher:'Example News',published_at:'2026-11-25T12:00:00Z'}]}};
  await lookup.check();
  await message.fill('[q] Where was the latest example championship and why did it matter?');
  await generate.click();
  await expect.poll(()=>heart.requests.length).toBe(2);
  expect(heart.requests[1].body.chat).toMatchObject({settings:{current_facts:true,reply_mode:'quality',max_tokens:400}});
  await expect(page.getByText('From Google News headlines',{exact:true})).toBeVisible();
  await expect(page.getByText('Example News reports that the championship took place in Stockholm.',{exact:true}).first()).toBeVisible();
  const sources=page.locator('details.reply-fact-sources');
  await sources.locator('summary').click();
  await expect(sources.getByText('Searched Bing News, then Google News.',{exact:true})).toBeVisible();
  await expect(sources.getByText('The reply uses dated headlines and available excerpts.',{exact:true})).toBeVisible();
  await expect(sources.getByText('Example championship',{exact:true})).toBeVisible();
  await expect(sources.getByText(/Example News.*Published .*2026/)).toBeVisible();
  await expect(sources.getByRole('link')).toHaveCount(0);
  const reaction='Both teams agreeing? Chat, find me the rulebook. This might be a first.';
  heart.control.receipt.reply={text:reaction,model_id:'sandbox-small',
    current_facts:{status:'no_sources',attempted_providers:['bing_news','google_news'],answer_method:'persona_reaction',sources:[]}};
  await message.fill('[q] What was the latest agreement from both championship teams?');
  await generate.click();
  await expect(page.locator('.sandbox-result-spoken')).toHaveText(reaction);
  await expect(page.getByText('In-character reaction',{exact:true})).toBeVisible();
  const sourceStatus=sources.getByText('No matching news sources were found.',{exact:true});
  await expect(sourceStatus).not.toBeVisible();
  await sources.getByText('News lookup details',{exact:true}).click();
  await expect(sourceStatus).toBeVisible();
  await expect(sources.getByText('The persona used the question as the basis for this reaction.',{exact:true})).toBeVisible();
  const description='The teams explain how their scrims changed ahead of the final.';
  heart.control.receipt.reply={text:'The video description discusses finals preparation.',model_id:null,reply_origin:'news',
    current_facts:{status:'matched',provider:'youtube',checked_at:'2026-11-26T12:00:00Z',
      attempted_providers:['bing_news','google_news','youtube'],answer_method:'source_selection',sources_used:[0],
      sources:[{title:'Example championship interview',url:'https://www.youtube.com/watch?v=ZQDoxg7WSUQ',publisher:'Example Esports',excerpt:description}]}};
  await message.fill('[q] What have the teams said about championship preparation recently?');
  await generate.click();
  await expect(page.getByText('From YouTube source context',{exact:true})).toBeVisible();
  const sourceSummary=sources.getByText('Sources checked (1)',{exact:true});
  if((await sources.getAttribute('open'))===null)await sourceSummary.click();
  await expect(sources.getByText('Checked Bing News, then Google News, then YouTube.',{exact:true})).toBeVisible();
  await expect(sources.getByText(description,{exact:true})).toBeVisible();
  await expect(sources.getByText('Used in reply',{exact:true})).toBeVisible();
  await expect(sources.getByRole('link')).toHaveCount(0);
  expect(heart.liveRequests).toEqual([]);
});

test('shows Wikipedia background sources as plain text and explains when none match',async({page})=>{
  const heart=await setup(page);
  heart.config.current_facts_available=true;
  heart.config.current_facts_wikipedia=true;
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/sandbox/?tab=personas');
  const lookup=page.getByRole('checkbox',{name:'Check current facts online',exact:true});
  await expect(lookup).not.toBeChecked();
  await expect(page.getByText('For background questions, private tests can search Wikipedia',{exact:false})).toHaveCount(0);
  const excerpt='Wrocław to miasto położone nad Odrą.';
  const answer='Wrocław leży nad Odrą, więc łatwo sobie wyobrazić, jak mosty wcisnęły się do jego charakteru.';
  heart.control.receipt.reply={text:answer,model_id:'sandbox-small',
    current_facts:{kind:'background',status:'matched',provider:'wikipedia',attempted_providers:['wikipedia'],
      answer_method:'persona_grounded',sources_used:[0],sources:[
        {title:'Wrocław',url:'https://pl.wikipedia.org/wiki/Wroc%C5%82aw',publisher:'Wikipedia',excerpt},
        {title:'Untrusted wiki source',url:'https://pl.wikipedia.org.example.com/wiki/Wroc%C5%82aw',publisher:'Wikipedia'},
      ]}};
  await lookup.check();
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  const generate=page.getByRole('button',{name:'Generate reply',exact:true});
  await message.fill('[q] Co to jest Wrocław?');
  await generate.click();
  await expect(page.locator('.sandbox-result-spoken')).toHaveText(answer);
  await expect(page.getByText('Persona reply with sources',{exact:true})).toBeVisible();
  const sources=page.locator('details.reply-fact-sources');
  await sources.getByText('Sources checked (1)',{exact:true}).click();
  await expect(sources.getByText('Searched Wikipedia.',{exact:true})).toBeVisible();
  await expect(sources.getByText('The persona used the selected sources for factual context.',{exact:true})).toBeVisible();
  await expect(sources.getByText('Wrocław',{exact:true})).toBeVisible();
  await expect(sources.getByText(excerpt,{exact:true})).toBeVisible();
  await expect(sources.getByText('Untrusted wiki source',{exact:true})).toHaveCount(0);
  await expect(sources.getByRole('link')).toHaveCount(0);

  heart.control.receipt.reply={text:'Nie znaleziono pasującego hasła.',model_id:null,reply_origin:'news',
    current_facts:{kind:'background',status:'no_sources',attempted_providers:['wikipedia'],answer_method:'no_evidence',sources:[]}};
  await message.fill('[q] Co to jest wymyślone słowo?');
  await generate.click();
  await expect(page.getByText('No matching Wikipedia article was found.',{exact:true})).toBeVisible();
  await expect(sources.locator('summary')).toHaveText('Wikipedia lookup details');
  expect(heart.liveRequests).toEqual([]);
});

test('contains modal focus, offers recoverable empty search and fits the persona browser at 320px',async({page})=>{
  await page.setViewportSize({width:320,height:900});await page.emulateMedia({reducedMotion:'reduce'});
  const heart=await setup(page);await page.goto(personaPath);
  await page.getByRole('button',{name:'Choose a test persona',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Choose a test persona',exact:true}),search=dialog.getByRole('textbox',{name:'Search test personas',exact:true});
  await search.fill('no such streamer character');await expect(dialog.getByText(/No matching character/)).toBeVisible();
  await expect(dialog.getByRole('region',{name:'Persona preview',exact:true})).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:/^Use /})).toHaveCount(0);
  await dialog.getByRole('button',{name:'Clear search',exact:true}).click();await expect(search).toBeFocused();
  await expect(dialog.getByRole('group',{name:'Fictional persona presets'}).getByRole('button')).toHaveCount(presets.length);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  expect(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  await page.screenshot({path:resolve(process.cwd(),'../../.runtime/verification/persona-presets-gallery-320.png')});
  for(let index=0;index<27;index++){await page.keyboard.press('Tab');expect(await dialog.evaluate(element=>element.contains(document.activeElement))).toBe(true);}
  await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Choose a test persona',exact:true})).toBeFocused();
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
});

test('persona search previews and confirms only a matching result',async({page})=>{
  const heart=await setup(page),preset=find('gilded-girl-scout');
  await page.goto(personaPath);await page.getByRole('button',{name:'Choose a test persona',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Choose a test persona',exact:true});
  await dialog.getByRole('textbox',{name:'Search test personas',exact:true}).fill(preset.name);
  await expect(dialog.getByRole('group',{name:'Fictional persona presets'}).getByRole('button')).toHaveCount(1);
  await expect(dialog.getByRole('region',{name:'Persona preview',exact:true})).toContainText(preset.name);
  await expect(dialog.getByRole('button',{name:/^Use /})).toHaveText(`Use ${preset.name}`);
  expect(heart.requests).toEqual([]);
  await dialog.getByRole('button',{name:`Use ${preset.name}`,exact:true}).click();
  await expect(dialog).toHaveCount(0);await expect(page.locator('.sandbox-persona-choice')).toContainText(preset.name);
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
});

for(const width of [1512,320])test(`keeps keyboard focus below the sticky persona heading after a long translated prompt at ${width}px`,async({page})=>{
  await page.setViewportSize({width,height:982});await page.emulateMedia({reducedMotion:'reduce'});
  const heart=await setup(page);await page.goto(personaPath);await page.getByRole('button',{name:'Choose a test persona',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Choose a test persona',exact:true}),search=dialog.getByRole('textbox',{name:'Search test personas',exact:true});
  await search.fill('Asmongold');await dialog.getByText('Inspect the translated prompt',{exact:true}).click();
  const language=dialog.getByRole('combobox',{name:'Preview persona prompt language',exact:true});
  for(const value of ['en','pl','de','fr','it','sv','es','pl'])await language.selectOption(value);
  // Make native focus scroll back up from the long prompt, then cycle through
  // Search, the gallery card, the disclosure, language, Use and Close controls.
  await search.focus();
  async function unobscured(){
    await expect.poll(()=>dialog.evaluate(element=>{
      const control=document.activeElement,heading=element.querySelector('.sandbox-persona-dialog-header');
      if(!(control instanceof HTMLElement)||!element.contains(control)||!heading)return false;
      const rect=control.getBoundingClientRect(),header=heading.getBoundingClientRect(),bounds=element.getBoundingClientRect();
      const top=heading.contains(control)?bounds.top:header.bottom;
      return rect.top>=top-1&&rect.bottom<=Math.min(bounds.bottom,innerHeight)+1&&rect.left>=bounds.left-1&&rect.right<=bounds.right+1;
    })).toBe(true);
  }
  await unobscured();
  for(let index=0;index<12;index++){await page.keyboard.press('Tab');await unobscured();}
  for(let index=0;index<6;index++){await page.keyboard.press('Shift+Tab');await unobscured();}
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
});
