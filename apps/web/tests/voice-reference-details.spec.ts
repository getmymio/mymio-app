import {test,expect,type Page} from '@playwright/test';
import type {Profile,Reference} from '../src/lib/api';
import {HEART,mockHeart} from './heart-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PATCH,OPTIONS'};
async function referenceFixture(page:Page,interfaceMode:'advanced'|'simple'='advanced'){
  const heart=await mockHeart(page,{interfaceMode});
  const refs:Reference[]=[{id:'ref-broken',name:'Needs a transcript',transcript:'',duration:1,url:'/api/references/ref-broken/audio',emotion:'neutral',speech_type:'normal'},{id:'ref-happy',name:'Happy original',transcript:'The exact happy words.',duration:1,url:'/api/references/ref-happy/audio',emotion:'happy',speech_type:'normal'}];
  const profile:Profile={id:'repair-voice',name:'Repair voice',reference_id:'ref-broken',checkpoint_id:'omnivoice',speed:1,samples:[{reference_id:'ref-broken',emotion:'neutral',speech_type:'normal'},{reference_id:'ref-happy',emotion:'happy',speech_type:'normal'}]};
  heart.profiles.push(profile);
  const control:{error:string;gate:Promise<void>|null;commitBeforeReply:boolean}={error:'',gate:null,commitBeforeReply:false};
  const patches:Array<Record<string,string>>=[],renders:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/references`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify(refs)}));
  await page.route(`${HEART}/api/references/ref-broken`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    expect(route.request().method()).toBe('PATCH');
    const body=route.request().postDataJSON() as Record<string,string>;expect(Object.keys(body).sort()).toEqual(['name','transcript']);patches.push(body);
    if(control.error){await route.fulfill({headers,status:503,contentType:'application/json',body:JSON.stringify({detail:control.error})});return;}
    if(control.commitBeforeReply)Object.assign(refs[0],body);
    if(control.gate)await control.gate;
    Object.assign(refs[0],body);
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(refs[0])}).catch(()=>{});
  });
  await page.route(`${HEART}/api/speech-expression/render`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const body=route.request().postDataJSON() as Record<string,unknown>;renders.push(body);
    expect(refs[0].transcript).toBe('These are the actual recorded words.');
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({id:'repaired-preview',audio_url:'/api/audio/repaired-preview.wav',duration:1,sample_rate:24000})});
  });
  return{...heart,refs,profile,control,patches,renders};
}
const card=(page:Page)=>page.locator('#reference-recording-ref-broken');
const editor=(page:Page)=>card(page).locator('.voice-reference-editor');

test('repairs a blocked voice in Simple view and returns to the pending profile save',async({page})=>{
  const fixture=await referenceFixture(page,'simple');
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/voices/?section=recordings#reference-recording-ref-broken');
  await expect(card(page)).toBeFocused();
  await page.getByRole('tab',{name:/^Voices/}).click();
  await page.getByRole('button',{name:'Edit Repair voice',exact:true}).click();
  const form=page.locator('#create-voice-profile');
  await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('Pending voice name');
  const save=form.getByRole('button',{name:'Save profile changes',exact:true});
  await expect(save).toBeDisabled();
  await expect(form.getByRole('alert')).toContainText('Needs a transcript');
  await form.getByRole('button',{name:'Add words for Needs a transcript',exact:true}).press('Enter');
  const transcript=editor(page).getByRole('textbox',{name:'Exact recording transcript',exact:true});
  await expect(transcript).toBeFocused();
  await transcript.fill('These are the actual recorded words.');
  await editor(page).getByRole('button',{name:'Save recording changes',exact:true}).click();
  await editor(page).getByRole('button',{name:'Return to voice draft',exact:true}).click();
  await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('Pending voice name');
  await expect(save).toBeEnabled();
  await expect(save).toBeFocused();
  expect(fixture.patches).toHaveLength(1);
  expect(fixture.profile.name).toBe('Repair voice');
});

test('Live saves a pending voice with the language corrected on its reference recording',async({page})=>{
  const fixture=await referenceFixture(page,'simple');
  const [recording]=fixture.refs;
  recording.language_id='en';
  fixture.profile.samples![0].language_id='en';
  await page.route(`${HEART}/api/references/${recording.id}`,async route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    const changes=route.request().postDataJSON();
    Object.assign(recording,changes);
    fixture.profile.samples![0].language_id=changes.language_id;
    return route.fulfill({headers,json:recording});
  });
  await page.route(`${HEART}/api/profiles/${fixture.profile.id}`,async route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    expect(route.request().method()).toBe('PUT');
    const voice=route.request().postDataJSON() as Profile;
    expect(voice.samples?.find(sample=>sample.reference_id===recording.id)?.language_id).toBe('pl');
    Object.assign(fixture.profile,voice);
    return route.fulfill({headers,json:fixture.profile});
  });
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/voices/');
  await page.getByRole('button',{name:'Edit Repair voice',exact:true}).click();
  const form=page.locator('#create-voice-profile');
  await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('Naprawiony głos');
  await form.getByRole('button',{name:'Add words for Needs a transcript',exact:true}).press('Enter');
  await editor(page).getByRole('textbox',{name:'Exact recording transcript',exact:true}).fill('Zażółć gęślą jaźń.');
  await editor(page).getByLabel('Recording language').selectOption('pl');
  await editor(page).getByRole('button',{name:'Save recording changes',exact:true}).click();
  await editor(page).getByRole('button',{name:'Return to voice draft',exact:true}).click();
  await form.getByRole('button',{name:'Save profile changes',exact:true}).click();
  await expect(page.getByRole('heading',{name:/Naprawiony głos/}).first()).toBeVisible();
  expect(fixture.profile.name).toBe('Naprawiony głos');
});

test('a streamer can save, reopen and turn off vocal texture for one recording',async({page})=>{
  const fixture=await referenceFixture(page);
  const ref=fixture.refs[0];
  Object.assign(ref,{preserve_performance:false,transcript:'These are the actual recorded words.'});
  await page.route(HEART+'/api/references/'+ref.id,async route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    const body=route.request().postDataJSON();
    expect(typeof body.preserve_performance).toBe('boolean');
    ref.preserve_performance=body.preserve_performance;
    return route.fulfill({headers,json:ref});
  });
  for(const enable of [true,false]){
    await page.goto('/live/voices/?section=recordings#reference-recording-'+ref.id);
    await card(page).getByRole('button',{name:'Edit details for Needs a transcript'}).click();
    const toggle=editor(page).getByRole('checkbox',{name:'Preserve vocal texture during generation'});
    await expect(toggle).toBeChecked({checked:!enable});
    await toggle.setChecked(enable);
    await editor(page).getByRole('button',{name:'Save recording changes'}).click();
    await expect(editor(page).getByRole('status')).toContainText('Recording details saved');
    expect(ref.preserve_performance).toBe(enable);
    expect(fixture.refs[1].preserve_performance).toBeUndefined();
    await page.reload();
  }
});

test('repairs a saved transcript in place, preserves the profile draft and enables a real speaking-style preview',async({page})=>{
  const heart=await referenceFixture(page);let release!:()=>void;heart.control.gate=new Promise<void>(resolve=>{release=resolve;});
  await page.goto('/studio/?voice=repair-voice&delivery=manual');
  await page.getByRole('dialog',{name:'Speaking styles',exact:true}).getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Saved voice profile',exact:true})).toHaveValue('repair-voice');
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('Now this voice can be heard.');
  await page.getByRole('button',{name:'Speaking styles',exact:true}).click();
  const originalStyles=page.getByRole('region',{name:'Speaking styles',exact:true});
  await originalStyles.getByRole('radio',{name:/^Natural/}).check();
  await originalStyles.getByRole('radio',{name:/^Choose styles/}).check();
  await expect(originalStyles.getByRole('button',{name:'Hear preview',exact:true})).toBeDisabled();
  const repair=originalStyles.getByRole('link',{name:'Edit recording details in My Voices',exact:true});
  await expect(repair).toHaveAttribute('href','/voices/#reference-recordings');await repair.click();
  const profileForm=page.locator('#create-voice-profile');
  await page.getByRole('tab',{name:/^Voices/}).click();
  await page.getByRole('button',{name:'Edit Repair voice',exact:true}).click();
  await profileForm.getByRole('textbox',{name:'Voice name',exact:true}).fill('My pending profile title');
  await expect(profileForm.getByRole('button',{name:'Save profile changes',exact:true})).toBeDisabled();
  await page.getByRole('tab',{name:/^Recordings/}).click();
  const audioBefore=await card(page).locator('audio').getAttribute('src');
  await card(page).getByRole('button',{name:'Edit details for Needs a transcript',exact:true}).click();
  await editor(page).getByRole('textbox',{name:'Recording display name',exact:true}).fill('Corrected everyday take');
  await editor(page).getByRole('textbox',{name:'Exact recording transcript',exact:true}).fill('These are the actual recorded words.');
  await editor(page).getByRole('button',{name:'Save recording changes',exact:true}).click();
  await expect.poll(()=>heart.patches.length).toBe(1);
  await expect(editor(page).getByRole('button',{name:'Cancel',exact:true})).toBeDisabled();
  await expect(editor(page).getByRole('textbox',{name:'Exact recording transcript',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Edit details for Happy original',exact:true})).toBeDisabled();
  await expect(card(page).getByRole('heading',{name:'Needs a transcript',exact:true})).toBeVisible();
  release();
  await expect(editor(page).getByRole('status')).toContainText('Recording details saved.');
  await expect(card(page).getByRole('heading',{name:'Corrected everyday take',exact:true})).toBeVisible();
  await expect(card(page).getByLabel('Corrected everyday take',{exact:true})).toHaveAttribute('src',audioBefore!);
  expect(heart.refs[0]).toMatchObject({id:'ref-broken',url:'/api/references/ref-broken/audio',emotion:'neutral',speech_type:'normal'});
  await page.getByRole('tab',{name:/^Edit voice/}).click();
  await expect(profileForm.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('My pending profile title');
  await expect(profileForm.getByRole('article',{name:/^Voice sample/})).toHaveCount(2);
  await expect(profileForm.getByRole('button',{name:'Save profile changes',exact:true})).toBeEnabled();
  await page.getByRole('tab',{name:/^Recordings/}).click();
  await editor(page).getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(card(page).getByRole('button',{name:'Edit details for Corrected everyday take',exact:true})).toBeFocused();
  await page.goto('/studio/?voice=repair-voice&delivery=manual');
  await page.getByRole('dialog',{name:'Speaking styles',exact:true}).getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue('Now this voice can be heard.');
  await page.getByRole('button',{name:'Speaking styles',exact:true}).click();
  const styles=page.getByRole('region',{name:'Speaking styles',exact:true});
  await styles.getByRole('radio',{name:/^Choose styles/}).check();
  await styles.getByRole('button',{name:'Hear preview',exact:true}).click();
  await expect(styles.getByLabel('Speaking styles audio preview')).toHaveAttribute('src',/repaired-preview/);
  expect(heart.renders).toHaveLength(1);
  expect(heart.patches).toEqual([{name:'Corrected everyday take',transcript:'These are the actual recorded words.'}]);
  expect(heart.requests.filter(item=>item.path==='/api/references')).toHaveLength(0);
  expect(heart.profiles).toHaveLength(1);
});

test('keeps failed recording edits available for retry without replacing the WAV or the separate voice draft',async({page},testInfo)=>{
  await page.setViewportSize({width:320,height:900});
  const heart=await referenceFixture(page);heart.control.error='The recording details could not be saved. Your earlier recording is kept.';
  await page.goto('/voices/?section=create');const profileForm=page.locator('#create-voice-profile');
  await profileForm.getByRole('textbox',{name:'Voice name',exact:true}).fill('Keep my unfinished voice');
  await profileForm.getByRole('combobox',{name:'Reference recording',exact:true}).selectOption('ref-happy');
  await page.getByRole('tab',{name:/^Recordings/}).click();
  await card(page).getByRole('button',{name:'Edit details for Needs a transcript',exact:true}).click();
  await editor(page).getByRole('textbox',{name:'Exact recording transcript',exact:true}).fill('A corrected transcript to keep.');
  await editor(page).getByRole('button',{name:'Save recording changes',exact:true}).click();
  await expect(editor(page).getByRole('alert')).toContainText('Your earlier recording is kept.');
  await expect(editor(page).getByRole('textbox',{name:'Exact recording transcript',exact:true})).toHaveValue('A corrected transcript to keep.');
  await expect(editor(page).getByRole('button',{name:'Save recording changes',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await card(page).screenshot({path:testInfo.outputPath('recording-details-mobile.png')});
  expect(heart.refs[0].transcript).toBe('');
  await page.reload();
  await expect(editor(page).getByRole('textbox',{name:'Exact recording transcript',exact:true})).toHaveValue('A corrected transcript to keep.');
  await page.locator('#voice-library-tab-create').click();
  await expect(profileForm.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('Keep my unfinished voice');
  await expect(profileForm.getByRole('combobox',{name:'Reference recording',exact:true})).toHaveValue('ref-happy');
  await page.getByRole('tab',{name:/^Recordings/}).click();
  heart.control.error='';await editor(page).getByRole('button',{name:'Save recording changes',exact:true}).click();
  await expect(editor(page).getByRole('status')).toContainText('Recording details saved.');
  await editor(page).getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(card(page).getByRole('button',{name:'Edit details for Needs a transcript',exact:true})).toBeFocused();
  expect(heart.patches).toHaveLength(2);expect(heart.refs).toHaveLength(2);
  expect(heart.requests.filter(item=>item.path==='/api/references')).toHaveLength(0);
});

test('requires refreshing an unconfirmed save before retrying and recognizes details already saved by Heart',async({page})=>{
  const heart=await referenceFixture(page);let release!:()=>void;heart.control.gate=new Promise<void>(resolve=>{release=resolve;});heart.control.commitBeforeReply=true;
  await page.goto('/voices/?section=recordings');await card(page).getByRole('button',{name:'Edit details for Needs a transcript',exact:true}).click();
  await editor(page).getByRole('textbox',{name:'Exact recording transcript',exact:true}).fill('The server saved these exact words.');
  await page.clock.install();
  await editor(page).getByRole('button',{name:'Save recording changes',exact:true}).click();
  await expect.poll(()=>heart.patches.length).toBe(1);await page.clock.runFor(12001);
  await expect(editor(page).getByRole('alert')).toContainText('Heart did not confirm this action.');
  await expect(editor(page).getByRole('button',{name:'Save recording changes',exact:true})).toBeDisabled();
  await expect(editor(page).getByRole('button',{name:'Cancel',exact:true})).toBeDisabled();
  release();
  await editor(page).getByRole('button',{name:'Refresh saved recording details',exact:true}).click();
  await expect(editor(page).getByRole('status')).toContainText('Heart confirms these recording details are saved.');
  await expect(editor(page).getByRole('button',{name:'Save recording changes',exact:true})).toBeDisabled();
  await expect(editor(page).getByRole('button',{name:'Cancel',exact:true})).toBeEnabled();
  expect(heart.patches).toHaveLength(1);
});

test('treats a disconnected successful response body as unconfirmed and verifies without sending another PATCH',async({page})=>{
  const heart=await referenceFixture(page);
  await page.addInitScript(()=>{
    const nativeFetch=window.fetch.bind(window);
    window.fetch=async(input,init)=>{
      const response=await nativeFetch(input,init),url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
      if(init?.method==='PATCH'&&url.endsWith('/api/references/ref-broken'))return new Response(new ReadableStream({start(controller){controller.error(new TypeError('Failed to fetch while reading the saved response body.'));}}),{status:response.status,headers:response.headers});
      return response;
    };
  });
  await page.goto('/voices/?section=recordings');await card(page).getByRole('button',{name:'Edit details for Needs a transcript',exact:true}).click();
  await editor(page).getByRole('textbox',{name:'Exact recording transcript',exact:true}).fill('The audio words were saved before the response disconnected.');
  await editor(page).getByRole('button',{name:'Save recording changes',exact:true}).click();
  // Chromium normalizes an errored response stream to its own fetch error text.
  await expect(editor(page).getByRole('alert')).toContainText('Your edited text is kept.');
  expect(heart.refs[0].transcript).toBe('The audio words were saved before the response disconnected.');
  await expect(editor(page).getByRole('button',{name:'Save recording changes',exact:true})).toBeDisabled();
  await expect(editor(page).getByRole('button',{name:'Cancel',exact:true})).toBeDisabled();
  await editor(page).getByRole('button',{name:'Refresh saved recording details',exact:true}).click();
  await expect(editor(page).getByRole('status')).toContainText('Heart confirms these recording details are saved.');
  await expect(editor(page).getByRole('button',{name:'Cancel',exact:true})).toBeEnabled();
  expect(heart.patches).toHaveLength(1);
});
