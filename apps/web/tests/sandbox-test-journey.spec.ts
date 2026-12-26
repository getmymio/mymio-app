import {expect,test} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {HEART,silentWav} from './heart-fixture';

const sandbox = (process.env.MYMIO_LIVE_TEST_PREFIX ?? '') + '/sandbox/';

test('an unavailable voice link waits for a deliberate replacement and keeps that choice on reload',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  fixture.config.profiles.push({...fixture.config.profiles[0],id:'replacement',name:'Replacement voice'});
  const voice=page.getByRole('combobox',{name:'Sandbox voice profile'});
  const preview=page.getByRole('button',{name:'Generate preview',exact:true});
  await page.goto(sandbox+'?voice=removed-voice');
  await expect(page.getByText(/This voice is unavailable/)).toBeVisible();
  await expect(preview).toBeDisabled();
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('Keep my audition message.');
  await voice.selectOption('replacement');
  await expect(page.getByText(/This voice is unavailable/)).toHaveCount(0);
  await expect(preview).toBeEnabled();
  await page.reload();
  await expect(voice).toHaveValue('replacement');
  await expect(page.getByRole('textbox',{name:'Sandbox message'})).toHaveValue('Keep my audition message.');
  expect(fixture.requests).toEqual([]);
  await preview.click();
  await expect.poll(()=>fixture.requests.length).toBe(2);
  expect(fixture.requests[0].body.profile_id).toBe('replacement');
  expect(fixture.liveRequests).toEqual([]);
});

test('changing an available linked voice survives reload without restoring the original selection',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  fixture.config.profiles.push({...fixture.config.profiles[0],id:'alternative',name:'Alternative voice'});
  await page.goto(sandbox+'?voice=sandbox-voice');
  const voice=page.getByRole('combobox',{name:'Sandbox voice profile'});
  await expect(voice).toHaveValue('sandbox-voice');
  await voice.selectOption('alternative');
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('donation');
  await page.goBack();
  await expect(voice).toHaveValue('alternative');
  await page.reload();
  await expect(voice).toHaveValue('alternative');
  expect(fixture.requests).toEqual([]);
});

test('an explicit donation rehearsal opens the donation form while retaining a saved persona draft message',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  await page.goto(sandbox+'?tab=question');
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('Retain this rehearsal message.');
  await page.goto(sandbox+'?tab=donation');
  await expect(page.getByRole('button',{name:'Test donation',exact:true})).toBeEnabled();
  await expect(page.getByRole('tab',{name:'Voices',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('textbox',{name:'Sandbox message'})).toHaveValue('Retain this rehearsal message.');
  expect(fixture.requests).toEqual([]);
  expect(fixture.liveRequests).toEqual([]);
});

test('a blocked sandbox settings edit returns to the unfinished profile form within the same app',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  await page.setViewportSize({width:390,height:844});
  const profile=fixture.config.profiles[0];
  await page.goto(sandbox+'?voice='+profile.id);
  const settings=page.getByRole('button',{name:'Adjust voice settings',exact:true});
  await expect(settings).toBeEnabled();
  await page.evaluate(({id,key})=>sessionStorage.setItem(key,JSON.stringify({
    editingId:id,name:'Unfinished Polish voice',reference:'ref-test',checkpoint:'omnivoice',
    speed:1,samples:[{reference_id:'ref-test',emotion:'neutral',speech_type:'normal'}],generation:null,
  })),{id:profile.id,key:`mymio:voice-profile-draft:v1:${HEART}`});
  await settings.click();
  const dialog=page.getByRole('dialog',{name:'Voice generation settings'});
  await dialog.getByRole('link',{name:'Finish or cancel the profile edit in My Voices'}).click();
  expect(new URL(page.url()).pathname).toBe(sandbox.replace('/sandbox/','/voices/'));
  const name=page.getByRole('textbox',{name:'Voice name',exact:true});
  await expect(name).toHaveValue('Unfinished Polish voice');
  await expect(name).toBeInViewport();
  await expect(name).toBeFocused();
  await expect(page.getByRole('button',{name:'Cancel editing',exact:true})).toBeVisible();
  expect(fixture.requests).toEqual([]);
  expect(fixture.liveRequests).toEqual([]);
});

test('a first donation failure keeps the draft and makes retry available', async ({page}) => {
  const fixture = await mockSpeechSandbox(page);
  fixture.control.prepareError = 'The reading service is busy.';
  await page.goto(sandbox + '?tab=donation');
  await page.getByText('Donation message',{exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Sandbox message'})).toBeFocused();
  await page.getByRole('textbox', {name:'Sandbox message'}).fill('Dziękuję za stream!');
  await page.getByRole('button', {name:'Test donation'}).click();
  const error = page.getByRole('alert').filter({hasText:'The reading service is busy.'});
  await expect(error).toBeFocused({timeout:3500});
  fixture.control.prepareError = '';
  await error.getByRole('button', {name:'Try test again'}).click();
  await expect(page.getByRole('button', {name:'Generate speech', exact:true})).toBeEnabled();
  await expect(page.getByRole('textbox', {name:'Sandbox message'})).toHaveValue('Dziękuję za stream!');
  expect(fixture.liveRequests).toEqual([]);
});

test('a text preparation timeout explains the stage and leaves the draft ready to retry',async({page})=>{
  await page.clock.install();
  const fixture=await mockSpeechSandbox(page);
  let release!:()=>void;
  fixture.control.prepareGate=new Promise<void>(resolve=>{release=resolve;});
  await page.goto(sandbox+'?tab=tts');
  const message=page.getByRole('textbox',{name:'Sandbox message'});
  await message.fill('Keep this message after the timeout.');
  try{
    await page.getByRole('button',{name:'Generate preview',exact:true}).click();
    await expect.poll(()=>fixture.requests.length).toBe(1);
    await page.clock.fastForward(150_001);
    const alert=page.getByRole('alert').filter({hasText:'Text preparation timed out'});
    await expect(alert).toContainText('Mymio waited 2 minutes 30 seconds');
    await expect(alert.getByRole('button',{name:'Try test again',exact:true})).toBeEnabled();
    await expect(message).toHaveValue('Keep this message after the timeout.');
    expect(fixture.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare']);
  }finally{release();}
});

test('overlay preview keeps the test in place and returns focus to its opener',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  await page.goto(sandbox+'?tab=donation');
  const open=page.getByRole('button',{name:'Open overlay preview',exact:true});
  const preview=page.getByRole('complementary',{name:'Overlay preview',exact:true});
  await open.click();
  await expect(preview.getByRole('heading',{name:'Overlay preview',exact:true})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(open).toBeFocused();

  await open.click();
  let finish!:()=>void;
  fixture.control.prepareGate=new Promise<void>(resolve=>{finish=resolve;});
  fixture.control.prepareError='The reading service is busy.';
  const testInput=page.getByRole('region',{name:'Sandbox test input'});
  await testInput.getByRole('button',{name:'Test donation',exact:true}).click();
  try{
    await expect(testInput.getByRole('button',{name:'Stop waiting',exact:true})).toBeVisible();
    await expect(preview.getByRole('button',{name:'Stop waiting',exact:true})).toHaveCount(0);
  }finally{finish();}
  await expect(testInput.getByRole('alert').filter({hasText:'The reading service is busy.'})).toBeFocused();
  await expect(page).toHaveURL(/\?tab=donation$/);
  expect(fixture.liveRequests).toEqual([]);
});

test('overlay leaves donation controls reachable and Ctrl+Enter starts one private test',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  await page.goto(sandbox+'?tab=donation');
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  const preview=page.getByRole('complementary',{name:'Overlay preview',exact:true});
  const run=page.getByRole('button',{name:'Test donation',exact:true});
  for(const width of [1000,1280,1512]){
    await page.setViewportSize({width,height:820});
    await expect(preview).toBeVisible();
    await run.click({trial:true});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  }
  const draft=page.getByRole('textbox',{name:'Sandbox message'});
  fixture.control.prepareError='Check the failed preview.';
  await draft.fill('This test stays private.');
  await draft.press('Enter');
  await expect(draft).toHaveValue('This test stays private.\n');
  await draft.press('Control+Enter');
  await expect(page.getByRole('alert').filter({hasText:fixture.control.prepareError})).toBeVisible();
  expect(fixture.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare']);
  expect(fixture.liveRequests).toEqual([]);
});

test('a failed speech render retries the same prepared donation on a phone', async ({page}) => {
  await page.setViewportSize({width:375,height:760});
  await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','simple'));
  const fixture = await mockSpeechSandbox(page);
  fixture.control.renderError = 'Speech engine busy.';
  await page.goto(sandbox + '?tab=donation');
  await expect(page.getByRole('button',{name:'Presets',exact:true})).not.toBeVisible();
  await page.getByText('Examples & presets',{exact:true}).click();
  await expect(page.getByRole('button',{name:'Presets',exact:true})).toBeVisible();
  await page.getByRole('button', {name:'Test donation'}).click();
  await page.getByRole('button', {name:'Generate speech', exact:true}).click();
  const error = page.getByRole('alert').filter({hasText:'Speech engine busy.'});
  await expect(error).toBeFocused({timeout:3500});
  fixture.control.renderError = '';
  await error.getByRole('button', {name:'Try speech again'}).click();
  await expect(page.getByRole('heading', {name:'Listen',exact:true})).toBeFocused();
  await expect(page.getByRole('button', {name:'Generate speech',exact:true})).toHaveCount(0);
  expect(fixture.requests.map(request=>request.path.split('/').pop()).filter(path=>path==='prepare')).toHaveLength(1);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});

test('a slow render from an older Heart still reaches the Sandbox player',async({page})=>{
  await page.clock.install();
  const fixture=await mockSpeechSandbox(page);
  let release!:()=>void;
  fixture.control.renderGate=new Promise<void>(resolve=>{release=resolve;});
  await page.goto(sandbox+'?tab=tts');
  try{
    await page.getByRole('button',{name:'Generate preview',exact:true}).click();
    await expect.poll(()=>fixture.requests.filter(request=>request.path==='/api/sandbox/render').length).toBe(1);
    await page.clock.fastForward(16*60_000);
    await expect(page.getByRole('button',{name:'Stop generation',exact:true})).toBeVisible();
    await expect(page.getByText('Keep waiting for this audio or stop if you need to move on.',{exact:false})).toBeVisible();
    await expect(page.getByRole('progressbar',{name:'Speech passage progress',exact:true})).toHaveCount(0);
  }finally{release();}
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  expect(fixture.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);
  expect(fixture.liveRequests).toEqual([]);
});

test('Sandbox recovers the same background render after a disconnect and a long wait',async({page})=>{
  await page.clock.install();
  const fixture=await mockSpeechSandbox(page);
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  const starts:unknown[]=[],checks:unknown[]=[];
  let complete=false;
  await page.route(url=>url.origin===HEART&&url.pathname==='/api/sandbox/render',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    expect(new URL(route.request().url()).searchParams.get('background')).toBe('true');
    starts.push(route.request().postDataJSON());
    await route.fulfill({headers,json:{status:'rendering'}});
  });
  await page.route(HEART+'/api/sandbox/render/status',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    checks.push(route.request().postDataJSON());
    if(checks.length===1){await route.abort('failed');return;}
    await route.fulfill({headers,json:complete?{
      status:'complete',expires_at:new Date(Date.now()+31*60_000).toISOString(),
      audio:{id:'recovered',audio_url:'/api/audio/recovered.wav',duration:4,sample_rate:24000,delivery_plan:null,run_id:fixture.receipt?.id,private:true},
    }:{status:'rendering'}});
  });
  await page.route(HEART+'/api/audio/recovered.wav',route=>route.fulfill({headers,contentType:'audio/wav',body:silentWav(4)}));
  await page.goto(sandbox+'?tab=tts');
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  await expect.poll(()=>checks.length).toBeGreaterThanOrEqual(2);
  await page.clock.fastForward(16*60_000);
  await expect(page.getByRole('button',{name:'Stop generation',exact:true})).toBeVisible();
  complete=true;
  await page.clock.fastForward(10_000);
  const play=page.getByRole('button',{name:'Play preview',exact:true});
  await expect(play).toBeEnabled();
  const wav=page.waitForResponse(response=>response.url()===HEART+'/api/audio/recovered.wav');
  await play.click();
  expect((await wav).ok()).toBe(true);
  expect(starts).toHaveLength(1);
  for(const check of checks)expect(check).toEqual(starts[0]);
  expect(fixture.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare']);
  expect(fixture.liveRequests).toEqual([]);
});

test('a long Sandbox render reports queue, passage progress and when to stop',async({page})=>{
  const startedAt=Date.now();
  await page.clock.install({time:startedAt});
  const fixture=await mockSpeechSandbox(page);
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  const starts:unknown[]=[],checks:unknown[]=[];
  let phase:'queue'|'speech'|'chunk'|'stale'='queue',cancelled:unknown;
  let confirmStop!:()=>void;
  const stopGate=new Promise<void>(resolve=>{confirmStop=resolve;});
  await page.route(url=>url.origin===HEART&&url.pathname==='/api/sandbox/render',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    starts.push(route.request().postDataJSON());
    await route.fulfill({headers,json:{status:'rendering'}});
  });
  await page.route(HEART+'/api/sandbox/render/status',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    checks.push(route.request().postDataJSON());
    const progress=phase==='queue'?{
      stage:'Waiting for the speech engine',status:'queued',elapsed_seconds:2,updated_at:new Date(startedAt).toISOString(),
      last_update_age_seconds:2,progress_basis:'unknown',percent:null,eta_seconds:null,
    }:{
      stage:'Generating speech',status:'running',elapsed_seconds:phase==='stale'?430:305,updated_at:new Date(startedAt+305_000).toISOString(),
      last_update_age_seconds:phase==='stale'?125:0,progress_basis:'steps',percent:25,eta_seconds:90,completed_steps:16,total_steps:64,
      ...(phase==='chunk'||phase==='stale'?{scope:'stage',passage_index:1,passage_total:2,chunk_index:2,chunk_total:4,percent:6.25,completed_steps:2,total_steps:32}:{}),
    };
    await route.fulfill({headers,json:{status:'rendering',progress}});
  });
  await page.route(HEART+'/api/sandbox/render/cancel',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    cancelled=route.request().postDataJSON();
    await stopGate;
    await route.fulfill({headers,json:{stopped:true}});
  });

  await page.goto(sandbox+'?tab=tts');
  const message=page.getByRole('textbox',{name:'Sandbox message'});
  const passage=page.getByRole('progressbar',{name:'Speech passage progress',exact:true});
  const stop=page.getByRole('button',{name:'Stop generation',exact:true});
  await message.fill('Keep this voice test even if I stop the render.');
  try{
    await page.getByRole('button',{name:'Generate preview',exact:true}).click();
    await expect.poll(()=>checks.length).toBeGreaterThan(0);
    await expect(page.getByText('Waiting for the speech engine',{exact:true})).toBeVisible();
    await expect(page.getByText('This preview is waiting for the speech engine.',{exact:false})).toBeVisible();
    await expect(passage).toHaveCount(0);

    phase='speech';
    await page.clock.fastForward(305_000);
    await expect(page.getByText('Generating speech',{exact:true})).toBeVisible();
    await expect(page.getByRole('timer')).toContainText('5m');
    await expect(passage).toHaveAttribute('value','25');
    await expect(page.getByText('About 1m 30s left in this passage',{exact:false})).toBeVisible();
    await expect(stop).toBeEnabled();

    phase='chunk';
    await page.clock.fastForward(5_000);
    await expect(page.getByText('Passage 1 of 2 · Chunk 2 of 4',{exact:true})).toBeVisible();
    await expect(page.getByRole('progressbar',{name:'Speech chunk progress',exact:true})).toHaveAttribute('value','6.25');
    await expect(page.getByText('About 1m 30s left in this chunk',{exact:true})).toBeVisible();

    phase='stale';
    await page.clock.fastForward(125_000);
    await expect(page.getByText(/Last engine update/i)).toBeVisible();
    await expect(page.getByText(/Stop generation if you need to move on/i)).toBeVisible();
    await expect(page.getByText('About 1m 30s left in this chunk',{exact:true})).toHaveCount(0);
    await stop.click();
    await expect(page.getByRole('status').filter({hasText:'Stopping speech generation'})).toBeVisible();
  }finally{confirmStop();}
  await expect(page.getByText('Speech generation stopped. Your test draft is kept.',{exact:true})).toBeVisible();
  await expect(message).toHaveValue('Keep this voice test even if I stop the render.');
  expect(starts).toHaveLength(1);
  for(const check of checks)expect(check).toEqual(starts[0]);
  expect(cancelled).toEqual(starts[0]);
  expect(fixture.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare']);
  expect(fixture.liveRequests).toEqual([]);
});

for(const failure of [
  {title:'This speech test expired',status:410,code:'sandbox_expired',message:'This sandbox result expired. Run the text test again before generating speech.'},
  {title:'The selected voice needs a new test',status:409,code:'sandbox_voice_changed',message:'The reference recording changed while rendering. Run the text test again.'},
])test(`${failure.code} offers a fresh text test with the server reason`,async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  await page.route(url=>url.origin===HEART&&url.pathname==='/api/sandbox/render',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const {status,code,message}=failure;
    if(status===410)await route.fulfill({status,headers,json:{detail:{code,message}}});
    else await route.fulfill({headers,json:{status:'failed',status_code:status,code,message}});
  });
  await page.goto(sandbox+'?tab=donation');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await page.getByRole('button',{name:'Generate speech',exact:true}).click();
  const result=page.getByRole('region',{name:'Sandbox test results'});
  const alert=result.getByRole('alert').filter({hasText:failure.title});
  await expect(alert).toBeFocused();
  await expect(alert).toContainText(failure.message);
  await alert.getByText('Technical details',{exact:true}).click();
  await expect(alert.getByText(`Response code ${failure.status}`,{exact:false})).toBeVisible();
  const expiredToken=fixture.receipt?.run_token;
  await alert.getByRole('button',{name:'Run a new test',exact:true}).click();
  await expect(result.getByRole('button',{name:'Generate speech',exact:true})).toBeEnabled();
  expect(fixture.receipt?.run_token).not.toBe(expiredToken);
  expect(fixture.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/prepare']);
  expect(fixture.liveRequests).toEqual([]);
});

test('an overlay render shows progress and its own generation error',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  let release!:()=>void;
  fixture.control.renderGate=new Promise<void>(resolve=>{release=resolve;});
  fixture.control.renderError='The speech engine could not load the selected reference.';
  await page.goto(sandbox+'?tab=donation');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  const preview=page.getByRole('complementary',{name:'Overlay preview',exact:true});
  try{
    await preview.getByRole('button',{name:'Generate preview speech',exact:true}).click();
    await expect(preview.getByText('Waiting for the speech engine',{exact:true})).toBeVisible();
    await expect(preview.getByText('Run a test to preview its overlay.',{exact:true})).toHaveCount(0);
  }finally{release();}
  const alert=preview.getByRole('alert').filter({hasText:'Speech generation could not finish'});
  await expect(alert).toContainText(fixture.control.renderError);
  await expect(alert.getByRole('button',{name:'Try speech again',exact:true})).toBeEnabled();
  expect(fixture.liveRequests).toEqual([]);
});

test('speech that finishes before Stop can be recovered from the same attempt',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  let release!:()=>void;
  fixture.control.renderGate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(HEART+'/api/sandbox/render/cancel',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    await route.fulfill({headers,json:{stopped:false}});
  });
  let checked:unknown;
  await page.route(HEART+'/api/sandbox/render/status',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    checked=route.request().postDataJSON();
    await route.fulfill({headers,json:{status:'complete',expires_at:new Date(Date.now()+15*60_000).toISOString(),
      audio:{id:'finished-before-stop',audio_url:'/api/audio/finished-before-stop.wav',duration:4,sample_rate:24000,delivery_plan:null,run_id:fixture.receipt?.id,private:true}}});
  });
  await page.goto(sandbox+'?tab=tts');
  try{
    await page.getByRole('button',{name:'Generate preview',exact:true}).click();
    await expect.poll(()=>fixture.requests.filter(request=>request.path==='/api/sandbox/render').length).toBe(1);
    await page.getByRole('button',{name:'Stop generation',exact:true}).click();
    const alert=page.getByRole('alert').filter({hasText:'Speech finished before Stop'});
    await alert.getByRole('button',{name:'Check generation status',exact:true}).click();
    await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
    expect(fixture.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);
    expect(checked).toEqual(fixture.requests[1].body);
  }finally{release();}
});

test('a skipped persona explains why and keeps the input distinct from a reply', async ({page}) => {
  const fixture = await mockSpeechSandbox(page);
  fixture.control.receipt = {reply:null,stages:[{id:'reply',label:'AI reply',status:'unavailable',input_text:null,output_text:null,seconds:0,reason:'The selected reply model is offline.',model_id:null}]};
  await page.goto(sandbox + '?tab=question');
  await page.getByRole('button', {name:'Generate reply'}).click();
  const result = page.getByRole('region',{name:'Sandbox test results'});
  await expect(result.getByText('No reply generated',{exact:true})).toBeVisible({timeout:3500});
  await expect(result.getByText('The selected reply model is offline.',{exact:true}).filter({visible:true})).toBeVisible();
  await expect(result.getByText('Your message prepared for speech',{exact:true})).toBeVisible();
  await expect(result.getByRole('button',{name:'Check reply options'})).toBeVisible();
});

test('a first-time user can open voice creation directly from the sandbox',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  fixture.config.profiles=[];
  fixture.config.defaults.profile_id=null;
  await page.goto(sandbox+'?tab=tts');
  await expect(page.getByRole('button',{name:'Generate preview'})).toBeDisabled();
  await page.getByRole('link',{name:'Create a voice',exact:true}).click();
  await expect(page).toHaveURL(/\/voices\/\?section=create$/);
  await expect(page.getByRole('tab',{name:'Add a voice'})).toHaveAttribute('aria-selected','true');
  expect(fixture.liveRequests).toEqual([]);
});

test('switching from a donation to a persona shows progress for the new test',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  await page.goto(sandbox+'?tab=donation');
  await page.getByRole('button',{name:'Test donation'}).click();
  await expect(page.getByRole('button',{name:'Generate speech',exact:true})).toBeEnabled();
  await page.getByRole('tab',{name:'Personas',exact:true}).click();
  let finish!:()=>void;
  fixture.control.prepareGate=new Promise<void>(resolve=>{finish=resolve;});
  await page.getByRole('button',{name:'Generate reply'}).click();
  try {
    const result=page.getByRole('region',{name:'Sandbox test results'});
    await expect(result.getByText('Preparing your test reply',{exact:true})).toBeVisible();
    await expect(result.getByRole('button',{name:'Generate speech',exact:true})).toHaveCount(0);
  } finally {
    finish();
  }
  await expect(page.getByRole('heading',{name:'Result',exact:true})).toBeFocused();
  expect(fixture.liveRequests).toEqual([]);
});
