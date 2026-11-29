import {test,expect,type Page} from '@playwright/test';
import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {mockHeart,HEART} from './heart-fixture';
import {NATIVE_GENERATION_DEFAULTS} from '../src/components/omnivoice-controls';
import {wavBlob} from '../src/lib/audio';
import type {SpeechTraits} from '../src/lib/api';

const voicesPage=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/voices/';

async function savedVoice(page:Page,{mode='simple',generation={...NATIVE_GENERATION_DEFAULTS,seed:42,language_id:'pl'} as typeof NATIVE_GENERATION_DEFAULTS|null}={}){
  const heart=await mockHeart(page,{interfaceMode:mode as 'simple'|'advanced'});
  const profile={id:'voice-settings',name:'My Polish voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,generation,samples:[{reference_id:'ref-test',emotion:'neutral',speech_type:'normal'}],speech_traits:undefined as SpeechTraits|null|undefined};
  heart.profiles.push(profile);
  const writes:Array<Record<string,unknown>>=[],reads:string[]=[],mutations:string[]=[];
  let conflict=false,unconfirmed=false;
  const summary=()=>({profile_id:profile.id,name:profile.name,generation:profile.generation,speed:profile.speed,...(profile.speech_traits?{speech_traits:profile.speech_traits}:{})});
  page.on('request',request=>{if(new URL(request.url()).origin===HEART&&['POST','PATCH','PUT','DELETE'].includes(request.method()))mutations.push(new URL(request.url()).pathname);});
  await page.route(`${HEART}/api/profiles/${profile.id}/generation`,async route=>{
    const method=route.request().method(),headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,PATCH,OPTIONS'};
    if(method==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(method==='GET'){reads.push(method);await route.fulfill({headers,json:summary()});return;}
    const body=route.request().postDataJSON();writes.push(body);
    if(conflict){conflict=false;profile.speed=1.25;await route.fulfill({status:409,headers,json:{detail:'Saved generation settings changed.'}});return;}
    profile.generation=body.generation;profile.speed=body.speed;
    if('speech_traits' in body)profile.speech_traits=body.speech_traits;
    if(unconfirmed){unconfirmed=false;await route.abort('connectionreset');return;}
    await route.fulfill({headers,json:summary()});
  });
  return {heart,profile,writes,reads,mutations,conflict:()=>{conflict=true;},unconfirmed:()=>{unconfirmed=true;}};
}

test('compares two generation step counts privately and commits only the selected voice draft',async({page})=>{
  const fixture=await savedVoice(page);
  const payloads:Array<Record<string,any>>=[];
  await page.route(`${HEART}/api/audio/compare-*.wav`,async route=>{
    const amplitude=route.request().url().includes('32.wav') ? 0.6 : 0.3;
    const buffer=await wavBlob(new Float32Array(2400).fill(amplitude),24000).arrayBuffer();
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},contentType:'audio/wav',body:Buffer.from(buffer)});
  });
  await page.route(`${HEART}/api/synthesize?cancel_on_disconnect=true`,async route=>{
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST,OPTIONS'};
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const body=route.request().postDataJSON();payloads.push(body);
    const fast=body.generation.num_step===16;
    await route.fulfill({headers,json:{id:'preview',audio_url:`/api/audio/compare-${body.generation.num_step}.wav`,sample_rate:24000,duration:2.8,
      backend_used:'pytorch_cpu',render_timings:{load_seconds:fast?8:0,inference_seconds:fast?30:56,preparation_seconds:0,alignment_seconds:0,total_seconds:fast?38:56}}});
  });
  await page.goto(voicesPage);
  await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  const dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await dialog.getByText('Compare generation speed and sound',{exact:true}).click();
  await expect(dialog.getByLabel('Comparison sentence')).toHaveValue(/Cześć/);
  expect(payloads).toHaveLength(0);
  await dialog.getByRole('button',{name:'Generate both readings privately'}).click();
  const levels=dialog.getByRole('combobox',{name:'Listening levels',exact:false});
  await expect(levels).toHaveValue('original');
  await expect(dialog.getByRole('status').filter({hasText:'Fast used 46% less synthesis time in this test.'})).toBeVisible();
  const fastResult=dialog.getByRole('region',{name:'Fast comparison result'});
  await expect(fastResult.getByText('30.00 s',{exact:true})).toBeVisible();
  await expect(fastResult.getByText('8.00 s',{exact:true})).toBeVisible();
  await expect(dialog.getByRole('region',{name:'Standard comparison result'})).toContainText('Already loaded');
  await levels.selectOption('matched');
  await dialog.getByRole('button',{name:'Reading B',exact:false}).click();
  await expect(dialog.getByLabel('Reading B playback')).toHaveAttribute('src',/^blob:/);
  await dialog.getByLabel('Hide labels and shuffle readings').check();
  await expect(dialog.getByRole('group',{name:'Choose a reading'})).not.toContainText('steps');
  await levels.selectOption('original');
  await expect(dialog.getByLabel('Reading A playback')).toHaveAttribute('src',/compare-(16|32).wav$/);
  expect(payloads.map(body=>body.generation.num_step)).toEqual([16,32]);
  expect({...payloads[0],generation:{...payloads[0].generation,num_step:32}}).toEqual(payloads[1]);
  await dialog.getByRole('button',{name:'Use 16 steps in draft'}).click();
  await expect(dialog.getByRole('combobox',{name:'Speech rendering quality'})).toHaveValue('16');
  expect(fixture.writes).toHaveLength(0);
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect.poll(()=>fixture.writes.length).toBe(1);
  expect(fixture.writes[0].generation).toMatchObject({num_step:16,language_id:'pl',seed:42});
});

test('a voice using engine defaults can choose Fast directly without opening advanced controls',async({page})=>{
  const fixture=await savedVoice(page,{generation:null});
  await page.goto(voicesPage);
  await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  const dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  const quality=dialog.getByRole('combobox',{name:'Speech rendering quality'});
  await expect(quality).toHaveValue('32');
  await expect(quality).toHaveAccessibleDescription(/peak memory needs are similar/);
  await expect(dialog.getByRole('checkbox',{name:'Customize OmniVoice settings'})).toHaveCount(0);
  await quality.selectOption('16');
  await expect(quality).toHaveValue('16');
  expect(fixture.mutations).toEqual([]);
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Settings saved for My Polish voice'})).toBeVisible();
  expect(fixture.writes).toHaveLength(1);
  expect(fixture.writes[0]).toMatchObject({speed:1,generation:{num_step:16},expected_settings:{generation:null,speed:1}});
});

test('pronunciation settings preview the same message with and without the draft, then save only on request',async({page})=>{
  const fixture=await savedVoice(page);
  const previews:Array<{profile_id:string;text:string;generation:{seed:number};speech_traits:SpeechTraits}>=[];
  await page.route(`${HEART}/api/synthesize?cancel_on_disconnect=true`,async route=>{
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST,OPTIONS'};
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    const request=route.request().postDataJSON();
    previews.push(request);
    await route.fulfill({headers,json:{
      id:'preview',audio_url:'/api/audio/preview.wav',duration:1,sample_rate:24000,
      speech_traits:{applied:request.speech_traits.rules.length?['rhotacism']:[],skipped:[],rewritten:Boolean(request.speech_traits.rules.length)},
    }});
  });
  await page.goto(voicesPage);
  await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  const dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await dialog.getByText('Pronunciation and delivery',{exact:true}).click();
  const picker=dialog.getByRole('combobox',{name:'Characteristic',exact:true});
  await expect(picker.locator('option')).toHaveCount(12);
  await expect(picker.locator('option').filter({hasText:'Mutism'})).toHaveCount(0);
  await picker.selectOption('rhotacism');
  await dialog.getByRole('button',{name:'Add characteristic'}).click();
  const rule=dialog.getByRole('region',{name:'Rhotacism rule 1'});
  await expect(rule.getByRole('combobox',{name:'Language',exact:true})).toHaveValue('pl');
  await rule.getByRole('textbox',{name:'Original word'}).fill('rower');
  await expect(dialog.getByRole('button',{name:'Save settings',exact:true})).toBeDisabled();
  await rule.getByRole('textbox',{name:'Spoken form'}).fill('łoweł');
  await expect(dialog.getByRole('button',{name:'Save settings',exact:true})).toBeEnabled();
  expect(fixture.mutations).toEqual([]);

  await dialog.getByRole('button',{name:'Generate comparison'}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Applied Rhotacism'})).toBeVisible();
  expect(previews).toHaveLength(2);
  expect(previews[0]).toMatchObject({profile_id:fixture.profile.id,generation:{seed:42},speech_traits:{version:1,rules:[]}});
  const traits={version:1,rules:[{kind:'rhotacism',language:'pl',strength:100,find:'rower',replacement:'łoweł'}]};
  expect(previews[1]).toMatchObject({profile_id:fixture.profile.id,text:previews[0].text,generation:{seed:42},speech_traits:traits});
  expect(fixture.writes).toEqual([]);

  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Settings saved for My Polish voice'})).toBeVisible();
  expect(fixture.writes[0]).toMatchObject({speech_traits:traits,expected_settings:{speech_traits:null}});
  await dialog.getByRole('button',{name:'Remove Rhotacism rule 1'}).click();
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Settings saved for My Polish voice'})).toBeVisible();
  expect(fixture.writes[1]).toMatchObject({speech_traits:null,expected_settings:{speech_traits:traits}});
});

test('saved voices expose settings in Simple view, save only the chosen voice controls and never run a model',async({page})=>{
  const fixture=await savedVoice(page),original=structuredClone(fixture.profile);
  fixture.heart.profiles.push({id:'second-voice',name:'Another voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:.9});
  await page.goto(voicesPage);
  const opener=page.getByRole('button',{name:'Voice settings for My Polish voice'});
  await opener.click();
  const dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await expect(dialog).toBeVisible();await expect(dialog.getByRole('spinbutton',{name:'Voice speaking speed'})).toHaveValue('1');
  await dialog.getByRole('spinbutton',{name:'Voice speaking speed'}).fill('0.95');
  await dialog.getByRole('combobox',{name:'Speech rendering quality'}).selectOption('64');
  expect(fixture.writes).toEqual([]);expect(fixture.mutations).toEqual([]);
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Settings saved for My Polish voice'})).toBeVisible();
  expect(fixture.writes).toHaveLength(1);
  expect(Object.keys(fixture.writes[0]).sort()).toEqual(['expected_settings','generation','speed']);
  expect(fixture.writes[0].expected_settings).toEqual({generation:original.generation,speed:1});
  expect(fixture.writes[0].generation).toMatchObject({num_step:64,seed:42,language_id:'pl'});
  expect(fixture.profile).toMatchObject({reference_id:original.reference_id,name:original.name,checkpoint_id:original.checkpoint_id,samples:original.samples,speed:.95});
  expect(fixture.heart.profiles[1].speed).toBe(.9);
  expect(fixture.mutations).toEqual(['/api/profiles/voice-settings/generation']);
  const output=resolve(process.cwd(),'../../.runtime/verification/audio-review-2026-11-15');mkdirSync(output,{recursive:true});
  await page.screenshot({path:resolve(output,'voice-settings-modal-desktop.png')});
  await dialog.getByRole('button',{name:'Done',exact:true}).click();await expect(dialog).toHaveCount(0);await expect(opener).toBeFocused();
});

test('stale settings preserve the pending values and require checking the newer save before retrying',async({page})=>{
  const fixture=await savedVoice(page);fixture.conflict();
  await page.goto(voicesPage);await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  const dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await dialog.getByRole('spinbutton',{name:'Voice speaking speed'}).fill('0.85');
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('changed in another window');
  await expect(dialog.getByRole('spinbutton',{name:'Voice speaking speed'})).toHaveValue('0.85');
  await expect(dialog.getByRole('button',{name:'Save settings',exact:true})).toBeDisabled();
  await dialog.getByRole('button',{name:'Check saved settings',exact:true}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Saved settings checked'})).toBeVisible();
  await expect(dialog.getByRole('spinbutton',{name:'Voice speaking speed'})).toHaveValue('0.85');
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Settings saved for'})).toBeVisible();
  expect(fixture.writes).toHaveLength(2);expect(fixture.writes[1].expected_settings).toMatchObject({speed:1.25});
  expect(fixture.mutations.every(path=>path==='/api/profiles/voice-settings/generation')).toBeTruthy();
});

test('an interrupted response reconciles the committed settings without replaying the patch',async({page})=>{
  const fixture=await savedVoice(page);fixture.unconfirmed();
  await page.goto(voicesPage);await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  const dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await dialog.getByRole('spinbutton',{name:'Voice speaking speed'}).fill('1.1');
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('did not confirm');
  await dialog.getByRole('button',{name:'Check saved settings',exact:true}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Heart confirms these settings are saved'})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Save settings',exact:true})).toBeDisabled();
  expect(fixture.writes).toHaveLength(1);
});

test('cancel preserves saved settings, drafts can be kept, and defaults save as null on a narrow screen',async({page})=>{
  const fixture=await savedVoice(page);await page.setViewportSize({width:390,height:844});
  await page.goto(voicesPage);await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  let dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await dialog.getByRole('spinbutton',{name:'Voice speaking speed'}).fill('1.2');
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  await dialog.getByRole('button',{name:'Close and keep draft',exact:true}).click();expect(fixture.writes).toEqual([]);
  await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await expect(dialog.getByRole('spinbutton',{name:'Voice speaking speed'})).toHaveValue('1.2');
  await dialog.getByRole('button',{name:'Restore defaults in draft',exact:true}).click();
  await expect(dialog.getByRole('spinbutton',{name:'Voice speaking speed'})).toHaveValue('1');
  expect(fixture.writes).toEqual([]);
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Settings saved for'})).toBeVisible();
  expect(fixture.writes[0]).toMatchObject({generation:null,speed:1});
  expect(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBeTruthy();
  const output=resolve(process.cwd(),'../../.runtime/verification/audio-review-2026-11-15');mkdirSync(output,{recursive:true});
  await page.screenshot({path:resolve(output,'voice-settings-modal-mobile.png')});
});

test('a dirty full-profile editor cannot be silently overwritten by the settings modal',async({page})=>{
  const fixture=await savedVoice(page);
  await page.goto(voicesPage);await page.getByRole('button',{name:'Edit My Polish voice',exact:true}).click();
  await page.getByRole('textbox',{name:'Voice name',exact:true}).fill('My unfinished rename');
  await page.getByRole('tab',{name:/^Voices/}).click();
  await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('status').filter({hasText:'Finish saving or cancel the open profile edit'})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('My unfinished rename');
  expect(fixture.writes).toEqual([]);expect(fixture.reads).toEqual([]);expect(fixture.mutations).toEqual([]);
});

test('a pristine full-profile editor keeps newly saved modal settings when later saving a rename',async({page})=>{
  const fixture=await savedVoice(page);let fullSave:Record<string,unknown>|null=null;
  await page.route(`${HEART}/api/profiles/voice-settings`,async route=>{if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'PUT,OPTIONS'}});return;}fullSave=route.request().postDataJSON();Object.assign(fixture.profile,fullSave);await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:fixture.profile});});
  await page.goto(voicesPage);await page.getByRole('button',{name:'Edit My Polish voice',exact:true}).click();
  await page.getByRole('tab',{name:/^Voices/}).click();
  await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  const dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await dialog.getByRole('combobox',{name:'Speech rendering quality'}).selectOption('64');
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog.getByRole('status').filter({hasText:'Settings saved for'})).toBeVisible();
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('tab',{name:/^Edit voice/}).click();
  await page.getByRole('textbox',{name:'Voice name',exact:true}).fill('Renamed Polish voice');
  await page.getByRole('button',{name:'Save profile changes',exact:true}).click();
  await expect.poll(()=>fullSave).not.toBeNull();
  expect(fullSave).toMatchObject({name:'Renamed Polish voice',generation:{num_step:64,seed:42,language_id:'pl'}});
});

test('a profile draft left by another screen blocks modal edits without replacing either draft',async({page})=>{
  const fixture=await savedVoice(page);
  await page.goto(voicesPage);
  const opener=page.getByRole('button',{name:'Voice settings for My Polish voice'});
  await expect(opener).toBeEnabled();
  const profileKey=`mymio:voice-profile-draft:v1:${HEART}`;
  const pending={editingId:'voice-settings',name:'A name pending on another screen',generation:fixture.profile.generation,speed:1.1,unconfirmed:false};
  await page.evaluate(({key,value})=>sessionStorage.setItem(key,JSON.stringify(value)),{key:profileKey,value:pending});
  await opener.click();
  const dialog=page.getByRole('dialog',{name:'Voice generation settings'});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('status').filter({hasText:'A separate profile draft'})).toBeVisible();
  await expect(dialog.getByRole('link',{name:'Finish or cancel the profile edit in My Voices'})).toHaveAttribute('href',voicesPage+'?voice=voice-settings&section=create#create-voice-profile');
  expect(fixture.reads).toEqual([]);expect(fixture.writes).toEqual([]);
  expect(await page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)!),profileKey)).toEqual(pending);
  await dialog.getByRole('button',{name:'Close voice settings'}).click();
  await page.evaluate(key=>sessionStorage.removeItem(key),profileKey);
  await opener.click();
  const ready=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await ready.getByRole('spinbutton',{name:'Voice speaking speed'}).fill('0.95');
  await page.evaluate(({key,value})=>sessionStorage.setItem(key,JSON.stringify(value)),{key:profileKey,value:{profileReceipt:{target:'voice-settings'},unconfirmed:true}});
  await ready.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(ready.getByRole('status').filter({hasText:'A separate profile draft'})).toBeVisible();
  expect(fixture.writes).toEqual([]);
});

test('explains an older running backend with an HTML 404 and recovers after the new routes become available',async({page})=>{
  const fixture=await savedVoice(page);let oldBackend=true;
  await page.route(`${HEART}/api/profiles/${fixture.profile.id}/generation`,async route=>{
    const headers={'Access-Control-Allow-Origin':'*'};
    if(oldBackend){await route.fulfill({status:404,headers,contentType:'text/html',body:'<h1>404: This page could not be found</h1>'});return;}
    await route.fulfill({headers,json:{profile_id:fixture.profile.id,name:fixture.profile.name,
      generation:fixture.profile.generation,speed:fixture.profile.speed}});
  });
  await page.goto(voicesPage);
  await page.getByRole('button',{name:'Voice settings for My Polish voice'}).click();
  let dialog=page.getByRole('dialog',{name:'Voice generation settings'});
  await expect(dialog.getByRole('alert')).toContainText('Quit Mymio from its system tray');
  expect(fixture.writes).toEqual([]);
  oldBackend=false;
  await dialog.getByRole('button',{name:'Retry loading voice settings'}).click();
  dialog=page.getByRole('dialog',{name:'Voice settings · My Polish voice'});
  await expect(dialog.getByRole('spinbutton',{name:'Voice speaking speed'})).toHaveValue('1');
  await expect(dialog.getByRole('button',{name:'Save settings',exact:true})).toBeDisabled();
  expect(fixture.writes).toEqual([]);
});
