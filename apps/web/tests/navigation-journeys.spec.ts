import {expect,test} from '@playwright/test';
import {API} from '../src/lib/api';
import {checkpoint,HEART,mockHeart,reference} from './heart-fixture';
import {mockModelCatalog} from './model-hub-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

test('an installed speech model leads to voice creation and keeps the explicit Studio route',async({page})=>{
  const heart=await mockModelCatalog(page);
  await page.goto('/models/?language=English');
  const model=page.getByRole('article',{name:'Weight OmniVoice',exact:true});
  await expect(model.getByRole('link',{name:'Create a voice',exact:true})).toHaveAttribute('href','/voices/?checkpoint=omnivoice#create-voice-profile');
  await model.getByRole('button',{name:'Model details',exact:true}).click();
  const details=page.getByRole('dialog',{name:/Model details.*OmniVoice/});
  await expect(details.getByRole('link',{name:'Use in Studio',exact:true})).toHaveAttribute('href','/studio/?checkpoint=omnivoice');
  await page.keyboard.press('Escape');
  await model.getByRole('link',{name:'Create a voice',exact:true}).click();
  await expect(page.getByRole('complementary',{name:'Chosen speech model',exact:true})).toContainText('This model is selected');
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('');
  expect(heart.downloads).toEqual([]);
});

test('a linked model only replaces the draft model after an explicit choice',async({page})=>{
  const heart=await mockHeart(page);
  const second={...checkpoint,id:'community-polish',name:'Community Polish model'};
  await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({json:[checkpoint,second]}));
  await page.addInitScript(({storageKey,referenceId})=>sessionStorage.setItem(storageKey,JSON.stringify({name:'My unfinished narrator',reference:referenceId,checkpoint:'omnivoice',speed:1.1,samples:[{reference_id:referenceId,emotion:'neutral',speech_type:'normal'}],generation:null,editingId:'',editingBase:''})),{storageKey:`mymio:voice-profile-draft:v1:${API}`,referenceId:reference.id});
  await page.goto('/voices/?checkpoint=community-polish#create-voice-profile');
  const handoff=page.getByRole('complementary',{name:'Chosen speech model',exact:true});
  await expect(handoff).toContainText('Create your voice with Community Polish model');
  await expect(page.getByRole('combobox',{name:'Voice model',exact:true})).toHaveValue('omnivoice');
  await handoff.getByRole('button',{name:'Use this model',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Voice model',exact:true})).toHaveValue('community-polish');
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('My unfinished narrator');
  await expect(page.getByRole('combobox',{name:'Reference recording',exact:true})).toHaveValue(reference.id);
  expect(heart.requests).toEqual([]);
});

test('a missing linked model gives a recovery destination without replacing the voice draft',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/voices/?checkpoint=removed-model');
  const handoff=page.getByRole('complementary',{name:'Chosen speech model',exact:true});
  await expect(handoff).toContainText('Your chosen speech model is unavailable');
  await expect(handoff.getByRole('link',{name:'Open Speech models',exact:true})).toHaveAttribute('href','/models/');
  await expect(page.getByRole('combobox',{name:'Voice model',exact:true})).toHaveValue('omnivoice');
  expect(heart.requests).toEqual([]);
});

test('a saved voice carries into Live as an explicit draft choice before saving',async({page})=>{
  const heart=await mockHeart(page);
  heart.profiles.push({id:'clear-voice',name:'Clear voice',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1});
  await page.goto('/voices/');
  const card=page.getByRole('article',{name:'Voice profile Clear voice',exact:true});
  await expect(card.getByRole('link',{name:'Set up for Streamer',exact:true})).toHaveAttribute('href','/streamer/?tab=voices&voice=clear-voice');
  await card.getByRole('link',{name:'Set up for Streamer',exact:true}).click();
  const handoff=page.getByRole('complementary',{name:'Voice chosen in My Voices',exact:true});
  await expect(page.getByRole('combobox',{name:'Default voice',exact:true})).toHaveValue('');
  await handoff.getByRole('button',{name:'Use Clear voice as default',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Default voice',exact:true})).toHaveValue('clear-voice');
  expect(heart.requests).toEqual([]);
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(request=>request.path==='/api/live/settings')?.body.default_profile_id).toBe('clear-voice');
});

test('private test options explain their saved owners and opening the guide changes nothing',async({page})=>{
  const heart=await mockSpeechSandbox(page);await page.setViewportSize({width:320,height:900});await page.goto('/sandbox/?tab=tts');
  await page.getByText('Where do I save changes for my stream?',{exact:true}).click();
  const destinations=page.getByRole('navigation',{name:'Where do I save changes for my stream?',exact:true});
  await expect(destinations.getByRole('link',{name:'Voice recordings & profiles',exact:true})).toHaveAttribute('href','/voices/');
  await expect(destinations.getByRole('link',{name:'Saved words & symbol filters',exact:true})).toHaveAttribute('href','/streamer/?tab=moderation');
  await expect(destinations.getByRole('link',{name:'Saved overlay & browser source',exact:true})).toHaveAttribute('href','/streamer/?tab=overlay');
  await expect(destinations.getByRole('link',{name:'Saved AI persona & actions',exact:true})).toHaveAttribute('href','/streamer/?tab=chat');
  expect(heart.requests).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('Test voice opens a private TTS test with the saved message and never starts generation',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  const linked={...heart.config.profiles[0],id:'linked-narrator',name:'Linked narrator'};
  heart.config.profiles.push(linked);heart.profiles.push(linked);
  await page.goto('/sandbox/?tab=tts');
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Keep this private test message.');
  await page.getByRole('combobox',{name:'Sandbox language',exact:true}).selectOption('pl');
  await page.getByRole('group',{name:'Test type',exact:true}).getByRole('button',{name:'Ask the persona',exact:true}).click();
  await page.goto('/voices/');
  const card=page.getByRole('article',{name:'Voice profile Linked narrator',exact:true});
  await expect(card.getByRole('link',{name:'Test voice',exact:true})).toHaveAttribute('href','/sandbox/?voice=linked-narrator');
  await card.getByRole('link',{name:'Test voice',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Sandbox voice profile',exact:true})).toHaveValue('linked-narrator');
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Keep this private test message.');
  await expect(page.getByRole('combobox',{name:'Sandbox language',exact:true})).toHaveValue('pl');
  await expect(page.getByRole('group',{name:'Test type',exact:true}).getByRole('button',{name:'Text to speech',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByRole('status').filter({hasText:'Privately testing Linked narrator'})).toBeVisible();
  const input=await page.evaluate(storageKey=>JSON.parse(sessionStorage.getItem(storageKey)!).input,`mymio:speech-sandbox:v1:${API}`);
  expect(input.routing).toBe(false);expect(input.chat.enabled).toBe(false);
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
  await page.getByRole('combobox',{name:'Sandbox voice profile',exact:true}).selectOption('sandbox-voice');
  await page.getByRole('button',{name:'Refresh model availability',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Sandbox voice profile',exact:true})).toHaveValue('sandbox-voice');
  expect(heart.requests).toEqual([]);
});

test('a removed voice link gives a recovery path without replacing the private test profile',async({page})=>{
  const heart=await mockSpeechSandbox(page);await page.goto('/sandbox/?voice=removed-profile');
  await expect(page.getByRole('status').filter({hasText:'This voice profile is unavailable.'})).toBeVisible();
  await expect(page.getByRole('combobox',{name:'Sandbox voice profile',exact:true})).not.toHaveValue('removed-profile');
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
});
