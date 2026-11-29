import {test,expect,type Page} from '@playwright/test';
import {mockLiveExtras} from './live-extras-fixture';
import {HEART,appearance,liveSettings} from './heart-fixture';

async function fixture(page:Page){
  const live=await mockLiveExtras(page);
  live.personas.push({id:'persona-friendly',name:'Friendly companion',language:'en',answers:{},created_at:'2026-11-17',updated_at:'2026-11-17',personalization:'prompt',is_ai:true});
  live.chatSettings.persona_id='persona-friendly';
  let context={settings:{enabled:false,game:'',topic:'',notes:'',include_recent:true,recent_limit:4},revision:0,recent_messages:[]};
  let memory={settings:{enabled:true,auto_remember:true},revision:0,viewers:[{id:'viewer-1',provider:'streamelements',match:'name',identity:'żółwik',display_name:'Żółwik',nickname:'Żółw',notes:'Enjoys healer jokes.',language:'pl' as string|null,enabled:true,revision:0,visits:3,last_seen:null}],limit:500,forgotten_count:0};
  let obs={status:'disconnected',message:'Connect to OBS to use scene rules.',scene:null as string|null,scenes:['Gameplay','Cutscene'],host:'127.0.0.1',port:4455,settings:{enabled:false,disconnected_behavior:'continue',rules:[] as {scene_name:string;pause:boolean;appearance_id:string|null}[]},revision:0,policy:{paused:false,message:null}};
  const calls:{path:string;body:Record<string,unknown>}[]=[],control={failure:''};
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,DELETE,OPTIONS'};
  await page.route(`${HEART}/api/streamer/intelligence/**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname,method=request.method();
    const json=(value:unknown,status=200)=>route.fulfill({headers,status,contentType:'application/json',body:JSON.stringify(value)});
    if(method==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(method==='GET'){
      if(path.endsWith('/context')){await json(context);return;}
      if(path.endsWith('/viewers')){await json(memory);return;}
      if(path.endsWith('/preview')){await json({background:{...(context.settings.enabled?{stream:{game:context.settings.game,topic:context.settings.topic}}:{}),...(new URL(request.url()).searchParams.has('viewer_id')&&memory.settings.enabled?{viewer:{nickname:memory.viewers[0]?.nickname,notes:memory.viewers[0]?.notes}}:{})},inference_started:false});return;}
    }
    const body=request.postData()?request.postDataJSON():{};calls.push({path,body});
    if(control.failure){await json({detail:control.failure},409);return;}
    if(path.endsWith('/context')){const {expected_revision,...settings}=body;context={...context,settings,revision:context.revision+1};await json(context);return;}
    if(path.endsWith('/viewers/settings')){const {expected_revision,...settings}=body;memory={...memory,settings,revision:memory.revision+1};await json(memory);return;}
    if(path.endsWith('/viewers/clear')){memory={...memory,settings:{...memory.settings,enabled:false},viewers:[]};await json(memory);return;}
    if(path.endsWith('/viewers/viewer-1')){if(method==='DELETE'){memory={...memory,viewers:[]};await json({forgotten:true});return;}memory.viewers[0]={...memory.viewers[0],...body,revision:memory.viewers[0].revision+1};await json(memory.viewers[0]);return;}
    await json({detail:'Unexpected test operation.'},404);
  });
  await page.route(`${HEART}/api/obs/**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname,method=request.method();
    const json=(value:unknown,status=200)=>route.fulfill({headers,status,contentType:'application/json',body:JSON.stringify(value)});
    if(method==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(method==='GET'){await json(obs);return;}
    const body=request.postData()?request.postDataJSON():{};calls.push({path,body});
    if(control.failure){await json({detail:control.failure},409);return;}
    if(path.endsWith('/settings')){const {expected_revision,...settings}=body;obs={...obs,settings,revision:obs.revision+1};}
    if(path.endsWith('/connect')){obs={...obs,status:'connected',message:'Connected. Watching program scene.',scene:'Gameplay',host:body.host,port:body.port};}
    if(path.endsWith('/disconnect')){obs={...obs,status:'disconnected',scene:null};}
    await json(obs);
  });
  await page.route(`${HEART}/api/live/settings`,async route=>{
    if(route.request().method()!=='GET'){await route.fallback();return;}
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({...liveSettings,appearances:[{id:'compact',name:'Compact gameplay',appearance:{...appearance,width:320}}]})});
  });
  return{...live,calls,control};
}

test('stream background is opt-in, modal, saves Unicode and previews without AI',async({page})=>{
  const f=await fixture(page);await page.goto('/streamer/?tab=chat');
  const opener=page.getByRole('button',{name:'Stream context & viewer memory',exact:true});
  await expect(page.getByLabel('Current game',{exact:true})).toHaveCount(0);
  await opener.click();const dialog=page.getByRole('dialog',{name:'Stream context & viewer memory',exact:true});
  await dialog.getByLabel('Use stream context in AI replies').check();
  await dialog.getByLabel('Current game',{exact:true}).fill('Wiedźmin 3');
  await dialog.getByLabel('Current topic',{exact:true}).fill('Poszukiwanie Ciri');
  await dialog.getByRole('button',{name:'Save stream context',exact:true}).click();
  await expect.poll(()=>f.calls.length).toBe(1);
  expect(f.calls[0].body).toMatchObject({enabled:true,game:'Wiedźmin 3',expected_revision:0});
  await dialog.getByRole('button',{name:'Preview saved reply background',exact:true}).click();
  await expect(dialog.getByLabel('Saved reply background')).toContainText('Wiedźmin 3');
  expect(f.requests.filter(call=>call.path.includes('reply'))).toHaveLength(0);
  await page.screenshot({path:'../../artifacts/stream-features-2026-11-17/stream-context-desktop.png'});
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();await expect(opener).toBeFocused();
});

test('keeps failed save drafts and retains edits when dialog closes',async({page})=>{
  const f=await fixture(page);await page.goto('/streamer/?tab=chat');
  const opener=page.getByRole('button',{name:'Stream context & viewer memory',exact:true});await opener.click();
  const dialog=page.getByRole('dialog',{name:'Stream context & viewer memory',exact:true});
  await dialog.getByLabel('Current game',{exact:true}).fill('My unsaved game');
  f.control.failure='Context changed elsewhere. Reload before saving.';
  await dialog.getByRole('button',{name:'Save stream context',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('Context changed elsewhere');
  await expect(dialog.getByLabel('Current game',{exact:true})).toHaveValue('My unsaved game');
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();await opener.click();
  await expect(dialog.getByLabel('Current game',{exact:true})).toHaveValue('My unsaved game');
  await dialog.getByRole('button',{name:'Reload saved background',exact:true}).click();
  await dialog.getByRole('button',{name:'Keep my edits',exact:true}).click();
  await expect(dialog.getByLabel('Current game',{exact:true})).toHaveValue('My unsaved game');
});

test('viewer notes keep their language and forgetting requires confirmation',async({page})=>{
  const f=await fixture(page);await page.goto('/streamer/?tab=chat');await page.getByRole('button',{name:'Stream context & viewer memory',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Stream context & viewer memory',exact:true});
  await dialog.getByRole('tab',{name:'Stream context',exact:true}).focus();await page.keyboard.press('ArrowRight');await expect(dialog.getByRole('tab',{name:'Viewer memory',exact:true})).toBeFocused();await dialog.getByRole('combobox',{name:/^Saved viewer/}).selectOption('viewer-1');
  await expect(dialog).toContainText('identity not verified');
  await dialog.getByLabel('Jokes, preferences & reply context').fill('Lubi leczyć i żartować.');
  await expect(dialog.getByLabel('Language preference')).toHaveValue('pl');
  await dialog.getByRole('button',{name:'Save viewer notes',exact:true}).click();
  await expect.poll(()=>f.calls.filter(call=>call.path.endsWith('viewer-1')).length).toBe(1);
  expect(f.calls[0].body).toMatchObject({notes:'Lubi leczyć i żartować.',language:'pl'});
  await dialog.getByRole('button',{name:'Forget this viewer',exact:true}).click();
  expect(f.calls.filter(call=>call.path.endsWith('viewer-1'))).toHaveLength(1);
  await dialog.getByRole('button',{name:'Confirm forget viewer',exact:true}).click();
  await expect(dialog).toContainText('No viewers remembered yet.');
});

test('private persona rehearsal uses chosen viewer memory without stream delivery',async({page})=>{
  const f=await fixture(page);await page.goto('/streamer/?tab=chat');await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Test your persona',exact:true});
  await dialog.getByLabel('Rehearse as a saved viewer').selectOption('viewer-1');
  await dialog.getByLabel('Message for AI persona',{exact:true}).fill('[q] What game is this?');
  await dialog.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  await expect.poll(()=>f.requests.filter(call=>call.path==='/api/chat/reply').length).toBe(1);
  expect(f.requests.find(call=>call.path==='/api/chat/reply')!.body).toMatchObject({private_test:true,speak:false,viewer_memory_id:'viewer-1'});
});

test('OBS connection modal clears password and keeps provider settings separate',async({page})=>{
  const f=await fixture(page);await page.goto('/streamer/?tab=connections');
  await page.getByRole('button',{name:'Configure OBS connection',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Connect to OBS Studio',exact:true});
  await dialog.getByLabel('WebSocket password',{exact:true}).fill('local-test-secret');
  await dialog.getByRole('button',{name:'Connect OBS',exact:true}).click();
  await expect(dialog).toContainText('Connected. Watching program scene.');
  await expect(dialog.getByLabel('WebSocket password',{exact:true})).toHaveValue('');
  expect(f.calls[0]).toMatchObject({path:'/api/obs/connect',body:{host:'127.0.0.1',port:4455,password:'local-test-secret'}});
  expect(f.requests.filter(call=>call.path.includes('integrations'))).toHaveLength(0);
});

test('scene rules offer pause and saved compact styles without changing scenes',async({page})=>{
  const f=await fixture(page);await page.goto('/streamer/?tab=overlay');
  await page.getByRole('button',{name:'OBS scene rules',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'OBS scene rules',exact:true});
  await dialog.getByLabel('Use OBS scene rules').check();
  await dialog.getByRole('button',{name:'Add scene rule',exact:true}).click();
  await dialog.getByLabel('Scene name',{exact:true}).fill('Gameplay');
  await dialog.getByRole('combobox',{name:'Overlay style',exact:true}).selectOption('compact');
  await dialog.getByRole('button',{name:'Add scene rule',exact:true}).click();
  await dialog.getByLabel('Scene name',{exact:true}).nth(1).fill('Cutscene');
  await dialog.getByLabel('Pause upcoming alerts in this scene').nth(1).check();
  await dialog.getByRole('button',{name:'Save scene rules',exact:true}).click();
  await expect.poll(()=>f.calls.length).toBe(1);
  expect(f.calls[0].body).toMatchObject({enabled:true,rules:[{scene_name:'Gameplay',pause:false,appearance_id:'compact'},{scene_name:'Cutscene',pause:true,appearance_id:null}]});
  expect(f.calls[0].path).toBe('/api/obs/settings');
});

test('background editor stays within a narrow screen and is available in Simple',async({page})=>{
  await fixture(page);await page.setViewportSize({width:390,height:844});
  await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','simple'));
  await page.goto('/streamer/?tab=chat');await page.getByRole('button',{name:'Stream context & viewer memory',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Stream context & viewer memory',exact:true});
  await expect(dialog).toBeVisible();
  const bounds=await dialog.boundingBox();expect(bounds!.x).toBeGreaterThanOrEqual(0);expect(bounds!.width).toBeLessThanOrEqual(390);
  expect(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  await page.screenshot({path:'../../artifacts/stream-features-2026-11-17/stream-context-mobile.png'});
  await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();
});
