import {test,expect,type Page} from '@playwright/test';
import {API} from '../src/lib/api';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

const sandbox=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/sandbox/';

async function donations(page:Page){
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toBeVisible();
  const selector=page.getByRole('combobox',{name:'What would you like to test?'});
  await selector.selectOption('donation');await expect(selector).toHaveValue('donation');
  await expect(page.getByRole('button',{name:'Test donation',exact:true})).toBeEnabled();
}
async function options(page:Page,section:string){
  await page.getByRole('button',{name:'Options',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Private test options',exact:true});
  await dialog.getByRole('tab',{name:section,exact:true}).click();
  return dialog;
}
async function showAnalysis(page:Page){
  await page.getByText('Analysis & delivery details',{exact:true}).click();
}

test('runs a private, request-scoped pipeline only when asked and keeps saved settings untouched',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  await page.goto(sandbox+'?tab=tts');
  await expect(page.getByRole('heading',{name:'Greenroom',exact:true})).toBeVisible();
  await donations(page);
  expect(heart.requests).toEqual([]);
  const reading=await options(page,'Text & pronunciation');
  await expect(reading.getByRole('checkbox',{name:'Prepare text before speech',exact:true})).not.toBeChecked();
  await expect(reading.getByRole('combobox',{name:'Sandbox repair model',exact:true})).toBeDisabled();
  await expect(reading.getByRole('combobox',{name:'Sandbox 7TV emotes in speech',exact:true})).toBeEnabled();
  const reactions=reading.getByRole('checkbox',{name:'Sandbox express reactions as sounds',exact:true});
  await expect(reactions).toBeChecked();
  await reactions.uncheck();
  await expect(reading.getByRole('combobox',{name:'Sandbox Emoji in speech',exact:true})).toBeDisabled();
  await reading.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Examples & sounds',exact:true}).click();
  await page.getByRole('button',{name:'Typos & emotes',exact:true}).click();
  await page.getByRole('combobox',{name:'Sandbox language',exact:true}).selectOption('pl');
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Czesc! dziekuje za spoiler ❤️');
  const dialog=await options(page,'Message filters');
  await page.getByRole('textbox',{name:'Sandbox banned words',exact:true}).fill('spoiler\n\n');
  await page.getByRole('combobox',{name:'Sandbox filter behavior',exact:true}).selectOption('scrub');
  await dialog.getByRole('tab',{name:'Text & pronunciation',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Sandbox repair model',exact:true}).getByRole('option',{name:'Larger optional model · not downloaded',exact:true})).toHaveAttribute('disabled','');
  await page.getByRole('combobox',{name:'Sandbox repair model',exact:true}).selectOption('sandbox-small');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Result',exact:true})).toBeFocused();
  await showAnalysis(page);
  await expect(page.getByRole('list',{name:'Test pipeline stages',exact:true})).toContainText('Text cleanup and reading');
  const input=heart.requests.find(item=>item.path==='/api/sandbox/prepare')!.body;
  expect(input.analysis).toMatchObject({enabled:true,repair_diacritics:true,repair_spaces:true,express_reactions:true,emoji_mode:'reaction'});
  expect(input.filters).toMatchObject({banned_words:['spoiler'],filter_mode:'scrub'});
  expect(input.language).toBe('pl');
  expect((input.analysis as {model_id:string}).model_id).toBe('sandbox-small');
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare']);
  expect(heart.config.defaults.analysis.enabled).toBe(false);
  expect(heart.liveRequests).toEqual([]);
});

test('makes generated audio stale after edits and restores only the draft after reload',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  await page.goto(sandbox+'?tab=tts');
  await donations(page);
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('A private message.');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  const generate=page.getByRole('button',{name:'Generate speech',exact:true});
  await expect(generate).toBeEnabled();await generate.click();
  await expect(page.getByText('Private audio ready · 4.0 s',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('A newer message, still private.');
  await expect(page.getByText('OUT OF DATE',{exact:true})).toBeVisible();
  await expect(generate).toBeDisabled();
  await expect(page.getByRole('region',{name:'Private speech playback',exact:true}).locator('audio')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);
  await expect(page.locator('.sandbox-text-overview')).toContainText('A private message.');
  await page.reload();
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('A newer message, still private.');
  await expect(page.locator('.sandbox-stages')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);
  expect(heart.liveRequests).toEqual([]);
});

test('ignores a late analysis after the user changes the message while waiting',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  let release!:()=>void;
  heart.control.prepareGate=new Promise<void>(resolve=>{release=resolve;});
  await page.goto(sandbox+'?tab=tts');
  await donations(page);
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('The first submitted message.');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(1);
  await expect(page.getByRole('button',{name:'Stop waiting',exact:true})).toBeVisible();
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Keep this newer draft.');
  release();
  await expect.poll(()=>heart.receipt?.original_text).toBe('The first submitted message.');
  await expect(page.getByRole('button',{name:'Test donation',exact:true})).toBeEnabled();
  await expect(page.locator('.sandbox-stages')).toHaveCount(0);
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Keep this newer draft.');
  expect(heart.liveRequests).toEqual([]);
});

test('explicitly stops the owned speech attempt and keeps the private draft',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  let release!:()=>void;
  heart.control.renderGate=new Promise<void>(resolve=>{release=resolve;});
  try{
    await page.goto(sandbox+'?tab=tts');
    await donations(page);
    const text=page.getByRole('textbox',{name:'Sandbox message',exact:true});
    await text.fill('Keep this private draft.');
    await page.getByRole('button',{name:'Test donation',exact:true}).click();
    const generate=page.getByRole('button',{name:'Generate speech',exact:true});
    await generate.click();
    const rendering=()=>heart.requests.find(item=>item.path==='/api/sandbox/render');
    await expect.poll(rendering).toBeTruthy();
    await page.getByRole('button',{name:'Stop generation',exact:true}).click();
    await expect(page.getByText('Speech generation stopped. Your test draft is kept.',{exact:true})).toBeVisible();
    expect(heart.requests.find(item=>item.path==='/api/sandbox/render/cancel')?.body).toEqual(rendering()?.body);
    expect(rendering()?.body.attempt_id).toMatch(/^[a-f0-9]{32}$/);
    await expect(text).toHaveValue('Keep this private draft.');
    await expect(generate).toBeEnabled();
    await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);
    expect(heart.liveRequests).toEqual([]);
  }finally{release();}
});

test('uses the routed Polish voice language for action prompt editing while keeping English intact',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  heart.config.profile_languages={['sandbox-voice']:'pl'};
  const english=heart.config.defaults.actions.actions[0].prompts!.en;
  await page.goto(sandbox+'?tab=tts');
  await expect(page.getByText('Automatic language: Polish',{exact:true})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue(/Cze[śs][ćc]|dziękuj|dziekuj/i);
  await page.getByRole('tab',{name:'Personas',exact:true}).click();
  const dialog=await options(page,'Persona & actions');
  await page.getByText('Customise action tags and prompts',{exact:true}).click();
  const prompt=page.getByRole('textbox',{name:'Sandbox action prompt',exact:true});
  await expect(prompt).toHaveValue('Odpowiedz widzowi krótko i bezpośrednio.');
  await prompt.fill('Odpowiedz po polsku, ciepło i bardzo krótko.');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('[q] Jak się dziś czujesz?');
  await page.getByRole('button',{name:'Generate reply',exact:true}).click();
  await showAnalysis(page);
  await expect(page.locator('.sandbox-stages')).toBeVisible();
  const sent=heart.requests[0].body as {language:string;actions:{actions:Array<{prompts:Record<string,string>}>};chat:{enabled:boolean;persona_id:null}};
  expect(sent.language).toBe('auto');expect(sent.chat).toMatchObject({enabled:true,persona_id:null});
  expect(sent.actions.actions[0].prompts.pl).toBe('Odpowiedz po polsku, ciepło i bardzo krótko.');
  expect(sent.actions.actions[0].prompts.en).toBe(english);
  expect(heart.liveRequests).toEqual([]);
});

test('expires private speech access without requiring another edit or playing cached audio',async({page})=>{
  await page.clock.install();
  const heart=await mockSpeechSandbox(page);
  heart.control.receipt.expires_at=new Date(Date.now()+60000).toISOString();
  await page.goto(sandbox+'?tab=tts');
  await donations(page);
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect(page.getByRole('button',{name:'Generate speech',exact:true})).toBeEnabled();
  await page.clock.fastForward(61000);
  await expect(page.getByRole('button',{name:'Generate speech',exact:true})).toBeDisabled();
  await expect(page.getByText('This test expired.',{exact:false})).toBeVisible();
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  await expect(page.getByRole('button',{name:'Play visual preview',exact:true})).toBeDisabled();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare']);
});

test('keeps the last valid overlay dimensions while an empty draft blocks playback without rerunning models',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  await page.setViewportSize({width:320,height:900});await page.goto(sandbox+'?tab=tts');
  await donations(page);
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  await page.getByRole('button',{name:'Overlay appearance',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Overlay appearance',exact:true});
  const avatar=dialog.getByRole('button',{name:'Choose sandbox overlay avatar'});
  await expect(avatar).toBeDisabled();
  await page.getByRole('checkbox',{name:'Use the appearance selected by voice rules',exact:true}).uncheck();
  await avatar.click();
  const gallery=page.getByRole('dialog',{name:'Choose an avatar'});
  await gallery.getByRole('button',{name:'Companions',exact:true}).click();
  await expect(gallery.locator('.overlay-avatar-card .reactive-avatar')).toHaveCount(4);
  await gallery.getByRole('button',{name:'Chibi Shiba Inu',exact:true}).click();
  await expect(avatar).toBeFocused();
  await expect(avatar).toContainText('Chibi Shiba Inu');
  const width=page.getByRole('spinbutton',{name:'Sandbox overlay width',exact:true});
  await width.fill('');await expect(width).toHaveValue('');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.locator('main').getByRole('alert')).toContainText('Set width from 240 to 1920');
  await expect(page.getByRole('button',{name:'Play visual preview',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Overlay appearance',exact:true}).click();
  await expect(width).toHaveValue('');await width.fill('960');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('button',{name:'Play visual preview',exact:true})).toBeEnabled();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare']);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('shows a deterministic filter rejection without exposing a playable overlay or speech action',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  heart.control.receipt={review:{decision:'block',available:true,reason:'A test word was blocked.'},renderable:false,render_reasons:['The test message was rejected by your filters.'],stages:[{id:'filter-input',label:'Words and character rules',status:'blocked',input_text:'spoiler',output_text:null,seconds:.01,reason:'A test word was blocked.',model_id:null}]};
  await page.goto(sandbox+'?tab=tts');await donations(page);await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('spoiler');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect(page.getByText('Blocked by message filters',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Generate speech',exact:true})).toBeDisabled();
  await expect(page.getByRole('region',{name:'Private speech playback',exact:true}).locator('audio')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  await expect(page.getByRole('button',{name:'Play visual preview',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Play speech preview',exact:true})).toBeDisabled();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare']);
});

test('recovers unavailable options and rejects a malformed stored draft without changing live settings',async({page})=>{
  const heart=await mockSpeechSandbox(page);heart.control.configError='The test options are temporarily unavailable.';
  await page.addInitScript(({key})=>sessionStorage.setItem(key,JSON.stringify({version:1,updated_at:Date.now(),input:{kind:'donation',filters:{rules:null}}})),{key:`mymio:speech-sandbox:v1:${API}`});
  await page.goto(sandbox+'?tab=tts');
  await expect(page.locator('main').getByRole('alert')).toContainText('temporarily unavailable');
  heart.control.configError='';await page.getByRole('button',{name:'Retry test options',exact:true}).click();
  await expect(page.getByRole('button',{name:'Generate preview',exact:true})).toBeEnabled();
  await expect(page.getByText('The saved test draft could not be read.',{exact:false})).toBeVisible();
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
});

test('resetting test options in plain TTS keeps a usable saved voice while donation routing stays off',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  await page.goto(sandbox+'?tab=tts');
  await expect(page.getByRole('button',{name:'Generate preview',exact:true})).toBeEnabled();
  await expect(page.getByRole('combobox',{name:'What would you like to test?'})).toHaveValue('tts');
  const voice=page.getByRole('combobox',{name:'Sandbox voice profile',exact:true});
  await expect(voice).toHaveValue(heart.config.defaults.profile_id!);
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Keep this text while resetting the test options.');
  const dialog=await options(page,'Voice & delivery');
  await dialog.getByRole('button',{name:'Use saved defaults',exact:true}).click();
  await expect(dialog.getByRole('tab',{name:'Donation details',exact:true})).toHaveCount(0);
  const routing=dialog.getByLabel('Apply copied voice and overlay rules',{exact:true});
  await expect(routing).not.toBeChecked();await expect(routing).toBeDisabled();
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'What would you like to test?'})).toHaveValue('tts');
  await expect(voice).toHaveValue(heart.config.defaults.profile_id!);
  expect(heart.requests).toEqual([]);
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  const sent=heart.requests[0].body;
  expect(sent).toMatchObject({kind:'tts',routing:false,profile_id:heart.config.defaults.profile_id,text:'Keep this text while resetting the test options.',chat:{enabled:false}});
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);
  expect(heart.liveRequests).toEqual([]);
});
