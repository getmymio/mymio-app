import {test,expect,type Page} from '@playwright/test';
import type {Profile,Reference} from '../src/lib/api';
import {HEART,mockHeart,reference,checkpoint,silentWav} from './heart-fixture';
import {catalogWeight,mockModelCatalog} from './model-hub-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};
const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const library=livePrefix+'/voices/';
const createVoice=library+'?section=create';
const models=livePrefix+'/models/';
const savedProfile=(id='existing',name='A familiar voice'):Profile=>({id,name,reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1,samples:[{reference_id:reference.id,emotion:'neutral',speech_type:'normal',label:reference.name}],generation:null});
async function profileHeart(page:Page){
  const heart=await mockHeart(page),profiles:Profile[]=[],writes:Array<{method:string;id:string;body:Profile}>=[];
  const control:{getFailure:boolean;gate:Promise<void>|null;commitAfterGate:boolean}={getFailure:false,gate:null,commitAfterGate:false};
  const receipts=new Map<string,{id:string;method:string;path:string;body:string;committed:boolean}>();
  await page.route(`${HEART}/api/profiles**`,async route=>{
    const request=route.request(),method=request.method(),path=new URL(request.url()).pathname;
    const json=(body:unknown,status=200)=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify(body),status});
    if(method==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(method==='GET'){await json(control.getFailure?{detail:'Saved profiles are temporarily unavailable.'}:profiles,control.getFailure?503:200);return;}
    const body=request.postDataJSON() as Profile,previous=body.request_id?receipts.get(body.request_id):undefined;
    const id=previous?.id??(method==='PUT'?path.split('/').at(-1)!:`created-${writes.filter(item=>item.method==='POST').length+1}`);
    writes.push({method,id,body});
    if(previous){expect([previous.method,previous.path,previous.body]).toEqual([method,path,JSON.stringify(body)]);if(previous.committed){const current=profiles.find(item=>item.id===previous.id)!;await json({...current,request_id:body.request_id},method==='POST'?201:200);return;}await json({detail:'This profile is still being saved.'},409);return;}
    const receipt={id,method,path,body:JSON.stringify(body),committed:false};if(body.request_id)receipts.set(body.request_id,receipt);
    if(control.gate){await control.gate;if(!control.commitAfterGate){await route.abort().catch(()=>{});return;}}
    const value={...body,id},index=profiles.findIndex(item=>item.id===id);if(index<0)profiles.push(value);else profiles[index]=value;receipt.committed=true;
    await json(value,method==='POST'?201:200).catch(()=>{});
  });
  return{...heart,profiles,writes,control};
}
async function breakCommittedBody(page:Page,method:'POST'|'PUT'){
  await page.addInitScript(failedMethod=>{
    const original=window.fetch.bind(window);let broken=false;
    window.fetch=async(input,init)=>{
      const response=await original(input,init),url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
      if(!broken&&init?.method===failedMethod&&new URL(url).pathname.startsWith('/api/profiles')){
        broken=true;return new Response(new ReadableStream({start(controller){controller.error(new TypeError('The confirmed response body disconnected.'));}}),{status:response.status,headers:response.headers});
      }
      return response;
    };
  },method);
}
const form=(page:Page)=>page.locator('#create-voice-profile');

test('reconciles an unconfirmed new profile after reload without mistaking an older identical profile or posting twice',async({page})=>{
  const heart=await profileHeart(page);heart.profiles.push(savedProfile('older-identical','Recovered voice'));await breakCommittedBody(page,'POST');
  await page.goto(createVoice);await form(page).getByRole('textbox',{name:'Voice name',exact:true}).fill('Recovered voice');
  await form(page).getByRole('combobox',{name:'Reference recording',exact:true}).selectOption(reference.id);
  await form(page).getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect(form(page).getByRole('alert')).toContainText('did not confirm');
  await expect(form(page).getByRole('button',{name:'Save voice profile',exact:true})).toBeDisabled();
  await expect(form(page).getByRole('button',{name:'Discard profile draft',exact:true})).toBeDisabled();
  await expect(form(page).getByRole('textbox',{name:'Voice name',exact:true})).toBeDisabled();
  expect(heart.profiles).toHaveLength(2);await page.reload();
  await expect(form(page).getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('Recovered voice');
  await form(page).getByRole('button',{name:'Refresh saved profiles',exact:true}).click();
  await expect(form(page)).toContainText('Heart confirms this voice profile is saved.');
  await expect(form(page).getByRole('button',{name:'Save profile changes',exact:true})).toBeDisabled();
  await form(page).getByRole('textbox',{name:'Voice name',exact:true}).fill('Recovered voice, edited');
  await form(page).getByRole('button',{name:'Save profile changes',exact:true}).click();
  await expect.poll(()=>heart.profiles.find(item=>item.id==='created-1')?.name).toBe('Recovered voice, edited');
  expect(heart.profiles.find(item=>item.id==='older-identical')?.name).toBe('Recovered voice');
  expect(heart.writes.map(item=>[item.method,item.id])).toEqual([['POST','created-1'],['PUT','created-1']]);
});

test('confirms a committed profile edit in place and keeps its unchanged save disabled',async({page})=>{
  const heart=await profileHeart(page);heart.profiles.push(savedProfile());await breakCommittedBody(page,'PUT');await page.goto(library);
  await page.getByRole('button',{name:'Edit A familiar voice',exact:true}).click();
  await expect(form(page).getByRole('button',{name:'Save profile changes',exact:true})).toBeDisabled();
  await form(page).getByRole('textbox',{name:'Voice name',exact:true}).fill('My revised voice');
  await form(page).getByRole('button',{name:'Save profile changes',exact:true}).click();
  await expect(form(page).getByRole('alert')).toContainText('did not confirm');
  await form(page).getByRole('button',{name:'Refresh saved profiles',exact:true}).click();
  await expect(form(page)).toContainText('Heart confirms this voice profile is saved.');
  await expect(form(page).getByRole('button',{name:'Save profile changes',exact:true})).toBeDisabled();
  expect(heart.writes.map(item=>[item.method,item.id])).toEqual([['PUT','existing']]);expect(heart.profiles).toHaveLength(1);
});

test('retains a timed-out profile draft through a failed verification and only re-enables save after a fresh read',async({page})=>{
  await page.clock.install();const heart=await profileHeart(page);let release!:()=>void;heart.control.gate=new Promise<void>(resolve=>{release=resolve;});
  await page.goto(createVoice);await form(page).getByRole('textbox',{name:'Voice name',exact:true}).fill('Keep my pending voice');
  await form(page).getByRole('combobox',{name:'Reference recording',exact:true}).selectOption(reference.id);
  await form(page).getByRole('button',{name:'Save voice profile',exact:true}).click();await expect.poll(()=>heart.writes.length).toBe(1);
  await page.clock.fastForward(30001);await expect(form(page)).toContainText('Confirm the previous profile save');
  heart.control.getFailure=true;await form(page).getByRole('button',{name:'Refresh saved profiles',exact:true}).click();
  await expect(form(page).getByRole('alert')).toContainText('temporarily unavailable');
  await expect(form(page).getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('Keep my pending voice');
  await expect(form(page).getByRole('button',{name:'Save voice profile',exact:true})).toBeDisabled();
  heart.control.getFailure=false;await form(page).getByRole('button',{name:'Refresh saved profiles',exact:true}).click();
  await expect(form(page)).toContainText('Retry uses the same submitted choices and save receipt');
  await expect(form(page).getByRole('button',{name:'Retry profile save',exact:true})).toBeEnabled();
  await expect(page.locator('#profile-save-help')).toContainText('same save receipt and submitted choices');
  await expect(form(page).getByRole('textbox',{name:'Voice name',exact:true})).toBeDisabled();
  release();expect(heart.profiles).toHaveLength(0);expect(heart.writes).toHaveLength(1);
});

test('retries the persisted immutable profile receipt after a no-result read and keeps newer saved edits on the same ID',async({page})=>{
  await page.clock.install();const heart=await profileHeart(page);heart.profiles.push(savedProfile('older-identical','Receipt protected voice'));
  let release!:()=>void;heart.control.gate=new Promise<void>(resolve=>{release=resolve;});heart.control.commitAfterGate=true;
  await page.goto(createVoice);await form(page).getByRole('textbox',{name:'Voice name',exact:true}).fill('Receipt protected voice');
  await form(page).getByRole('combobox',{name:'Reference recording',exact:true}).selectOption(reference.id);
  await form(page).getByRole('button',{name:'Save voice profile',exact:true}).click();await expect.poll(()=>heart.writes.length).toBe(1);
  expect(heart.writes[0].body.request_id).toMatch(/^[a-f0-9]{32}$/);await page.clock.fastForward(30001);
  heart.profiles.push({...savedProfile('another-client','Receipt protected voice'),request_id:'c'.repeat(32)});
  await form(page).getByRole('button',{name:'Refresh saved profiles',exact:true}).click();
  await expect(form(page).getByRole('button',{name:'Retry profile save',exact:true})).toBeEnabled();
  await expect(form(page).getByRole('textbox',{name:'Voice name',exact:true})).toBeDisabled();
  await expect(form(page).getByRole('button',{name:'Discard profile draft',exact:true})).toBeDisabled();
  await page.reload();await form(page).getByRole('button',{name:'Refresh saved profiles',exact:true}).click();
  await expect(form(page).getByRole('button',{name:'Retry profile save',exact:true})).toBeEnabled();
  heart.control.gate=null;release();await expect.poll(()=>heart.profiles.find(item=>item.id==='created-1')?.name).toBe('Receipt protected voice');
  Object.assign(heart.profiles.find(item=>item.id==='created-1')!,{name:'A newer saved version',request_id:'b'.repeat(32)});
  await form(page).getByRole('button',{name:'Retry profile save',exact:true}).click();
  await expect(form(page)).toContainText('newer saved edits; the latest version is shown');
  await expect(form(page).getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('A newer saved version');
  expect(heart.writes).toHaveLength(2);expect(heart.writes[1].body).toEqual(heart.writes[0].body);
  expect(heart.writes.map(item=>[item.method,item.id])).toEqual([['POST','created-1'],['POST','created-1']]);
  expect(heart.profiles).toHaveLength(3);expect(heart.profiles.find(item=>item.id==='older-identical')?.name).toBe('Receipt protected voice');expect(heart.profiles.find(item=>item.id==='another-client')?.name).toBe('Receipt protected voice');
});

test('explains a missing language model beside profile save and recovers without losing recorded samples',async({page})=>{
  const heart=await profileHeart(page);await page.setViewportSize({width:320,height:900});
  // The base OmniVoice package supports French too. Use language-specific
  // adapter metadata so this case really has no installed compatible French model.
  await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify([{...checkpoint,id:'english-only-adapter',name:'English-only adapter',languages:['English'],is_adapter:true},{...checkpoint,id:'french-download',name:'French adapter',languages:['French'],is_adapter:true,status:'available'}])}));
  await page.goto(createVoice);await form(page).getByRole('textbox',{name:'Voice name',exact:true}).fill('My language voice');
  await form(page).getByRole('combobox',{name:'Reference recording',exact:true}).selectOption(reference.id);
  await form(page).getByRole('combobox',{name:'Voice model',exact:true}).selectOption('english-only-adapter');
  await expect(form(page).getByRole('button',{name:'Save voice profile',exact:true})).toBeEnabled();
  await form(page).getByRole('combobox',{name:'Voice language',exact:true}).selectOption('French');
  await expect(form(page).getByRole('combobox',{name:'Voice model',exact:true})).toHaveValue('');
  await expect(form(page).getByRole('button',{name:'Save voice profile',exact:true})).toBeDisabled();
  await expect(page.locator('#profile-save-help')).toContainText('Choose an installed voice model to save this profile.');
  await expect(form(page).getByRole('link',{name:'Browse models',exact:true})).toHaveAttribute('href',models+'?language=French');
  await expect(form(page).getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('My language voice');
  await expect(form(page).getByRole('combobox',{name:'Reference recording',exact:true})).toHaveValue(reference.id);
  await expect(form(page).getByRole('article',{name:'Voice sample 1',exact:true})).toContainText(reference.name);
  await form(page).getByRole('combobox',{name:'Voice language',exact:true}).selectOption('English');
  await expect(form(page).getByRole('combobox',{name:'Voice model',exact:true})).toHaveValue('english-only-adapter');
  await expect(form(page).getByRole('button',{name:'Save voice profile',exact:true})).toBeEnabled();
  await expect(form(page).getByRole('article',{name:'Voice sample 1',exact:true})).toContainText(reference.name);
  expect(heart.writes).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1)).toBe(false);
});

test('clear model filters resets an unavailable language, searches and availability with focused visible results',async({page})=>{
  const heart=await mockModelCatalog(page);await page.goto(models+'?language=Not-an-indexed-language');
  const hub=page.getByRole('region',{name:'Language and model catalog',exact:true});
  await hub.getByRole('button',{name:'Browse languages',exact:true}).click();
  const languages=page.getByRole('dialog',{name:'Browse languages',exact:true});
  await languages.getByRole('searchbox',{name:'Search languages',exact:true}).fill('nothing');
  await languages.getByRole('button',{name:'Close dialog',exact:true}).click();
  await hub.getByRole('searchbox',{name:'Search models and repositories',exact:true}).fill('missing weights');
  await hub.getByRole('button',{name:/^Unavailable/}).click();await hub.getByRole('button',{name:'Clear model filters',exact:true}).click();
  await expect(hub.getByRole('combobox',{name:'Browse models by language',exact:true})).toHaveValue('all');
  await expect(hub.getByRole('searchbox',{name:'Search models and repositories',exact:true})).toHaveValue('');
  await expect(hub.locator('.catalog-result-count')).toBeFocused();await expect(hub.getByRole('article')).not.toHaveCount(0);
  await hub.getByRole('button',{name:'Browse languages',exact:true}).click();
  await expect(languages.getByRole('button',{name:/^All indexed languages/})).toHaveAttribute('aria-pressed','true');
  await expect(languages.getByRole('searchbox',{name:'Search languages',exact:true})).toHaveValue('');
  expect(new URL(page.url()).searchParams.has('language')).toBe(false);expect(heart.downloads).toEqual([]);
});

test('model pagination brings keyboard focus back to the new page summary at mobile width',async({page})=>{
  const heart=await mockModelCatalog(page);for(let index=0;index<15;index++)heart.catalog.models.push(catalogWeight(`extra-${index}`,`Additional English weight ${index}`,'English','en',{repo:`community/english-${index}`}));
  await page.setViewportSize({width:390,height:900});await page.goto(models+'?language=English');
  const hub=page.getByRole('region',{name:'Language and model catalog',exact:true}),summary=hub.locator('.catalog-result-count');
  await hub.getByRole('button',{name:'Next weights',exact:true}).click();await expect(summary).toContainText('Showing 13-17.');await expect(summary).toBeFocused();
  const nextBounds=await summary.boundingBox();expect(nextBounds?.y).toBeGreaterThanOrEqual(0);expect(nextBounds?.y).toBeLessThan(700);
  await hub.getByRole('button',{name:'Previous weights',exact:true}).click();await expect(summary).toContainText('Showing 1-12.');await expect(summary).toBeFocused();
  expect(heart.downloads).toEqual([]);
});

async function captureHeart(page:Page){
  const heart=await mockHeart(page),refs:Array<Reference&{request_id?:string}>=[{...reference},{...reference,id:'decoy',name:'My reference',transcript:'These are the exact recorded words.',request_id:'a'.repeat(32)}];
  const posts:Array<{request_id:string;name:string;transcript:string;emotion:string;speech_type:string}>=[];
  const control:{gate:Promise<void>|null;commitBeforeGate:boolean}={gate:null,commitBeforeGate:false};
  await page.route(`${HEART}/api/references`,async route=>{
    const request=route.request();if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(request.method()==='GET'){await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(refs)});return;}
    const raw=request.postDataBuffer()?.toString()??'',field=(name:string)=>raw.match(new RegExp(`name="${name}"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--`))?.[1]??'';
    const body={request_id:field('request_id'),name:field('name'),transcript:field('transcript'),emotion:field('emotion'),speech_type:field('speech_type')};posts.push(body);
    const commit=()=>{let value=refs.find(item=>item.request_id===body.request_id);if(!value){value={...body,id:`saved-reference-${posts.length}`,url:`/api/references/saved-reference-${posts.length}/audio`,duration:1,emotion:body.emotion as Reference['emotion'],speech_type:body.speech_type as Reference['speech_type']};refs.push(value);}return value;};
    if(control.gate){if(control.commitBeforeGate)commit();await control.gate;if(!control.commitBeforeGate){await route.abort().catch(()=>{});return;}}
    await route.fulfill({headers,status:201,contentType:'application/json',body:JSON.stringify(commit())}).catch(()=>{});
  });
  return{...heart,refs,posts,control};
}
const capture=(page:Page)=>page.getByRole('region',{name:'Record or upload a voice',exact:true});
async function pendingTake(page:Page){
  await page.goto(createVoice+'&source=upload');await expect(capture(page).getByRole('button',{name:'Choose WAV file',exact:true})).toBeEnabled();
  await capture(page).locator('input[type=file]').setInputFiles({name:'original-take.wav',mimeType:'audio/wav',buffer:silentWav()});
  await capture(page).getByRole('textbox',{name:'What does the recording say?',exact:true}).fill('These are the exact recorded words.');
  await expect(capture(page)).toContainText('Your audio and words are kept as a browser draft');
}

test('recovers a committed recording by exact save receipt after reload without adopting a same-name decoy',async({page})=>{
  const heart=await captureHeart(page);
  await page.addInitScript(()=>{const original=window.fetch.bind(window);window.fetch=async(input,init)=>{const response=await original(input,init),url=typeof input==='string'?input:input instanceof URL?input.href:input.url;if(init?.method==='POST'&&new URL(url).pathname==='/api/references')return new Response(new ReadableStream({start(controller){controller.error(new TypeError('Saved response disconnected.'));}}),{status:response.status,headers:response.headers});return response;};});
  await pendingTake(page);await capture(page).getByRole('button',{name:'Save recording',exact:true}).click();
  await expect(capture(page).getByRole('alert')).toContainText('did not confirm');
  expect(heart.posts[0].request_id).toMatch(/^[a-f0-9]{32}$/);
  await expect(capture(page).getByRole('button',{name:'Save recording',exact:true})).toBeDisabled();await page.reload();
  await expect(capture(page)).toContainText('original-take.wav');await capture(page).getByRole('button',{name:'Check saved recording',exact:true}).click();
  await expect(form(page).getByRole('combobox',{name:'Reference recording',exact:true})).toHaveValue('saved-reference-1');
  await expect(capture(page).getByLabel('New reference recording preview')).toHaveCount(0);
  expect(heart.posts).toHaveLength(1);expect(heart.refs.filter(item=>item.request_id===heart.posts[0].request_id)).toHaveLength(1);
});

test('a stopped reference save can be checked and retried with the same receipt instead of making duplicate takes',async({page})=>{
  const heart=await captureHeart(page);let release!:()=>void;heart.control.gate=new Promise<void>(resolve=>{release=resolve;});await pendingTake(page);
  await capture(page).getByRole('button',{name:'Save recording',exact:true}).click();await expect.poll(()=>heart.posts.length).toBe(1);
  await capture(page).getByRole('button',{name:'Stop waiting for reference save',exact:true}).click();
  await expect(capture(page).getByRole('button',{name:'Check saved recording',exact:true})).toBeEnabled();
  await capture(page).getByRole('button',{name:'Check saved recording',exact:true}).click();
  await expect(capture(page)).toContainText('retry the same WAV and details safely');
  heart.control.gate=null;release();await capture(page).getByRole('button',{name:'Save recording',exact:true}).click();
  await expect(form(page).getByRole('combobox',{name:'Reference recording',exact:true})).toHaveValue('saved-reference-2');
  expect(heart.posts).toHaveLength(2);expect(heart.posts[0].request_id).toBe(heart.posts[1].request_id);
  expect(heart.refs.filter(item=>item.request_id===heart.posts[0].request_id)).toHaveLength(1);
});

test('confirming an older stopped upload preserves the newer WAV selected while it was saving',async({page})=>{
  const heart=await captureHeart(page);let release!:()=>void;heart.control.gate=new Promise<void>(resolve=>{release=resolve;});heart.control.commitBeforeGate=true;await pendingTake(page);
  await capture(page).getByRole('button',{name:'Save recording',exact:true}).click();await expect.poll(()=>heart.posts.length).toBe(1);
  await capture(page).locator('input[type=file]').setInputFiles({name:'newer-take.wav',mimeType:'audio/wav',buffer:silentWav(2)});
  await capture(page).getByRole('button',{name:'Stop waiting for reference save',exact:true}).click();
  await expect(capture(page).getByRole('button',{name:'Check saved recording',exact:true})).toBeEnabled();await capture(page).getByRole('button',{name:'Check saved recording',exact:true}).click();
  await expect(form(page).getByRole('combobox',{name:'Reference recording',exact:true})).toHaveValue('saved-reference-1');
  await expect(capture(page)).toContainText('newer-take.wav');await expect(capture(page).getByLabel('New reference recording preview')).toHaveCount(1);
  await expect(capture(page).getByRole('textbox',{name:'What does the recording say?',exact:true})).toHaveValue('These are the exact recorded words.');
  release();expect(heart.posts).toHaveLength(1);await expect(form(page).getByRole('article',{name:/^Voice sample/})).toHaveCount(1);
});
