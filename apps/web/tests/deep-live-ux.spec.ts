import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};
const dashboard=(name:string)=>({period:'retained_history',include_test:false,donation_count:0,totals:[],today_totals:[],today_timezone:'UTC',today_date:'2026-11-04',recent:[],goals:[{id:'slow-goal',name,currency:'GBP',target_amount:100,current_amount:12,created_at:'2026-11-04T12:00:00Z',active:true,include_test:false}]});

test('compact Streamer navigation keeps all eight tools reachable without page overflow on narrow screens',async({page})=>{
  await mockLiveExtras(page);
  for(const width of [320,390]){
    await page.setViewportSize({width,height:900});await page.goto(livePrefix+'/streamer/?tab=overlay');
    const navigation=page.getByRole('tablist',{name:'Streamer sections',exact:true});
    await expect(navigation.getByRole('tab',{name:'Overlay & OBS',exact:true})).toBeEnabled();
    await navigation.scrollIntoViewIfNeeded();await expect(navigation.getByRole('tab')).toHaveCount(8);
    for(const name of ['Dashboard','Overlay & OBS','Voice Rules','Donation analysis','Moderation','Review queue','Chat persona','Connections']){const tab=navigation.getByRole('tab',{name,exact:true});await tab.scrollIntoViewIfNeeded();await expect(tab).toBeInViewport({ratio:1});}
    expect(await navigation.evaluate(element=>element.clientHeight<100)).toBe(true);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await navigation.getByRole('tab',{name:'Review queue',exact:true}).click();
    await expect(navigation.getByRole('tab',{name:'Review queue',exact:true})).toHaveAttribute('aria-selected','true');
    await expect(page.getByRole('region',{name:'Alert review queue',exact:true})).toBeVisible();
    await page.keyboard.press('End');
    await expect(navigation.getByRole('tab',{name:'Overlay & OBS',exact:true})).toBeFocused();
    await expect(navigation.getByRole('tab',{name:'Overlay & OBS',exact:true})).toHaveAttribute('aria-selected','true');
    await page.keyboard.press('Home');
    await expect(navigation.getByRole('tab',{name:'Dashboard',exact:true})).toBeFocused();
  }
});

test('a slow dashboard response completes without being continually superseded by five-second polling',async({page})=>{
  const now=new Date('2026-11-07T12:00:00Z');
  await page.clock.install({time:now});await page.clock.pauseAt(now);await mockHeart(page);let release!:()=>void,calls=0;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/streamer/dashboard**`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    calls++;await gate;await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(dashboard('Slow loaded goal'))}).catch(()=>{});
  });
  try{
    await page.goto(livePrefix+'/streamer/');
    await expect(page.getByRole('button',{name:'Refresh connection',exact:true})).toBeEnabled();
    await expect(page.getByRole('tab',{name:'Dashboard',exact:true})).toBeEnabled();
    await expect.poll(()=>calls).toBeGreaterThan(0);
    const startupRequests=calls;
    await page.clock.fastForward(6000);expect(calls).toBe(startupRequests);
    release();await expect(page.getByRole('heading',{name:'Slow loaded goal',exact:true})).toBeVisible();
    await expect(page.locator('.sd-toolbar').getByRole('button',{name:'Refresh',exact:true})).toBeEnabled();
  }finally{release();}
});

test('a dashboard deadline keeps the loaded goals and offers a fresh retry after a stalled refresh',async({page})=>{
  const now=new Date('2026-11-07T12:00:00Z');
  await page.clock.install({time:now});await page.clock.pauseAt(now);await mockHeart(page);let release!:()=>void,calls=0,stall=false,recovering=false;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/streamer/dashboard**`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    calls++;if(stall)await gate;
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(dashboard(recovering?'Recovered goal':'Keep my loaded goal'))}).catch(()=>{});
  });
  try{
    await page.goto(livePrefix+'/streamer/');await expect(page.getByRole('heading',{name:'Keep my loaded goal',exact:true})).toBeVisible();
    const loadedRequests=calls;
    stall=true;await page.locator('.sd-toolbar').getByRole('button',{name:'Refresh',exact:true}).click();await expect.poll(()=>calls).toBe(loadedRequests+1);
    await page.clock.fastForward(10100);
    await expect(page.locator('.sd-dashboard').getByRole('alert')).toContainText('dashboard refresh timed out');
    await expect(page.getByRole('heading',{name:'Keep my loaded goal',exact:true})).toBeVisible();
    stall=false;recovering=true;release();await page.getByRole('button',{name:'Retry dashboard',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Recovered goal',exact:true})).toBeVisible();
  }finally{release();}
});

test('keeps queue timing drafts across tabs and reload, separates saved policy and provides an explicit discard',async({page})=>{
  const heart=await mockLiveExtras(page);await page.goto(livePrefix+'/streamer/?tab=queue');
  await page.getByRole('button',{name:/^Queue settings/}).click();const timing=page.getByRole('region',{name:'Queue timing and review',exact:true});
  await expect(timing.getByLabel('Visible duration (seconds)',{exact:true})).toHaveValue('8');
  await timing.getByLabel('Visible duration (seconds)',{exact:true}).fill('3.5');
  await timing.getByLabel('Gap between alerts (seconds)',{exact:true}).fill('2');
  await timing.getByLabel('Review mode',{exact:true}).selectOption('off');
  await timing.getByLabel('Maximum pending alerts',{exact:true}).fill('41');
  await expect(timing.getByText('Unsaved queue settings',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Close queue settings',exact:true}).click();await page.getByRole('tab',{name:'Voice Rules',exact:true}).click();
  await page.getByRole('tab',{name:'Review queue',exact:true}).click();await page.getByRole('button',{name:/^Queue settings/}).click();
  await expect(timing.getByLabel('Visible duration (seconds)',{exact:true})).toHaveValue('3.5');
  await expect(timing.getByLabel('Review mode',{exact:true})).toHaveValue('off');
  await page.reload();await page.getByRole('button',{name:/^Queue settings/}).click();
  await expect(timing.getByLabel('Gap between alerts (seconds)',{exact:true})).toHaveValue('2');
  await expect(timing.getByLabel('Maximum pending alerts',{exact:true})).toHaveValue('41');
  await expect(timing).toContainText('live alerts still use the saved settings');
  expect(heart.settings).toMatchObject({display_seconds:8,review_mode:'manual',max_pending:100});
  expect(heart.requests.filter(request=>request.path==='/api/live/queue/settings')).toHaveLength(0);
  await timing.getByRole('button',{name:'Discard queue draft',exact:true}).click();
  await expect(timing.getByLabel('Visible duration (seconds)',{exact:true})).toHaveValue('8');
  await expect(timing.getByRole('button',{name:'Save queue settings',exact:true})).toBeDisabled();
  await timing.getByLabel('Visible duration (seconds)',{exact:true}).fill('6');
  await timing.getByRole('button',{name:'Save queue settings',exact:true}).click();
  await expect.poll(()=>heart.settings.display_seconds).toBe(6);
  await page.reload();await page.getByRole('button',{name:/^Queue settings/}).click();
  await expect(timing.getByLabel('Visible duration (seconds)',{exact:true})).toHaveValue('6');
  await expect(timing.getByText('Queue settings saved',{exact:true})).toBeVisible();
});

test('retains a rejected queue save as a recoverable draft without altering the active review policy',async({page})=>{
  const heart=await mockLiveExtras(page);let reject=true;
  await page.route(`${HEART}/api/live/queue/settings`,route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers});
    if(route.request().method()==='PUT'&&reject)return route.fulfill({status:503,headers,contentType:'application/json',body:JSON.stringify({detail:'Queue settings could not be saved.'})});
    return route.fallback();
  });
  await page.goto(livePrefix+'/streamer/?tab=queue');await page.getByRole('button',{name:/^Queue settings/}).click();const timing=page.getByRole('region',{name:'Queue timing and review',exact:true});
  await timing.getByLabel('Visible duration (seconds)',{exact:true}).fill('4');
  await timing.getByRole('button',{name:'Save queue settings',exact:true}).click();
  await expect(timing.getByRole('alert')).toContainText('Queue settings could not be saved');
  await expect(timing.getByLabel('Visible duration (seconds)',{exact:true})).toHaveValue('4');
  await page.reload();await page.getByRole('button',{name:/^Queue settings/}).click();await expect(timing.getByLabel('Visible duration (seconds)',{exact:true})).toHaveValue('4');
  expect(heart.settings.display_seconds).toBe(8);
  reject=false;await timing.getByRole('button',{name:'Save queue settings',exact:true}).click();
  await expect.poll(()=>heart.settings.display_seconds).toBe(4);
});

test('reviews the current pending count before a queue clear and keeps active and historical alerts',async({page})=>{
  const heart=await mockLiveExtras(page);
  heart.items.push({...heart.items[0],id:'active-alert',user:'On air',status:'delivering'},{...heart.items[0],id:'past-alert',user:'Earlier viewer',status:'delivered'});
  await page.goto(livePrefix+'/streamer/?tab=queue');const queue=page.getByRole('region',{name:'Alert review queue',exact:true});
  const trigger=queue.getByRole('button',{name:'Clear pending alerts',exact:true});await trigger.click();
  const confirmation=queue.getByRole('group',{name:'Confirm clearing pending alerts',exact:true});
  await expect(confirmation.getByRole('heading',{name:'Reject all 2 pending alerts?',exact:true})).toBeFocused();
  expect(heart.requests.filter(request=>request.path.endsWith('/clear'))).toHaveLength(0);
  await confirmation.getByRole('button',{name:'Cancel queue clear',exact:true}).click();await expect(trigger).toBeFocused();
  await trigger.click();heart.items.push({...heart.items[0],id:'new-pending',user:'A new viewer',status:'queued'});
  await queue.getByRole('button',{name:'Refresh alert queue',exact:true}).click();
  await expect(confirmation.getByRole('heading',{name:'Reject all 3 pending alerts?',exact:true})).toBeVisible();
  await confirmation.getByRole('button',{name:'Reject all pending alerts',exact:true}).click();
  await expect(confirmation).toHaveCount(0);
  expect(heart.requests.filter(request=>request.path.endsWith('/clear'))).toHaveLength(1);
  expect(heart.items.filter(item=>item.status==='rejected')).toHaveLength(3);
  expect(heart.items.find(item=>item.id==='active-alert')?.status).toBe('delivering');
  expect(heart.items.find(item=>item.id==='past-alert')?.status).toBe('delivered');
});

test('a stalled moderation preview has a deadline and can be retried without losing the draft or sending an alert',async({page})=>{
  await page.clock.install();await mockHeart(page);let release!:()=>void,waiting=false,stalled=true;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/moderation/preview`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(stalled){waiting=true;await gate;}
    const body=route.request().postDataJSON();
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({text:body.text,changed:false,blocked:false,message:'Allowed'})}).catch(()=>{});
  });
  const writes:string[]=[];page.on('request',request=>{if(request.method()==='POST'&&/\/api\/(donations|live\/queue)/.test(request.url()))writes.push(request.url());});
  try{
    await page.goto(livePrefix+'/streamer/?tab=moderation');
    await page.getByLabel('Banned words or phrases',{exact:true}).fill('spoiler');
    await page.getByLabel('Message to check',{exact:true}).fill('My private draft message.');
    await page.clock.fastForward(400);await expect.poll(()=>waiting).toBe(true);
    await page.clock.fastForward(10100);
    const preview=page.locator('.streamer-rule-preview');await expect(preview).toContainText('The rule preview timed out');
    await expect(page.getByLabel('Banned words or phrases',{exact:true})).toHaveValue('spoiler');
    await expect(page.getByLabel('Message to check',{exact:true})).toHaveValue('My private draft message.');
    stalled=false;release();await preview.getByRole('button',{name:'Try rule preview again',exact:true}).click();
    await page.clock.fastForward(400);await expect(preview).toContainText('This message is allowed');
    expect(writes).toHaveLength(0);
  }finally{release();}
});

test('browser source and snippet remain keyboard-copyable when the clipboard is unavailable at 320px',async({page})=>{
  await page.setViewportSize({width:320,height:900});
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw new Error('Clipboard unavailable');}}}));
  const heart=await mockHeart(page);await page.goto(livePrefix+'/streamer/?tab=overlay');
  const source=page.getByRole('region',{name:'OBS browser source',exact:true}),url=source.getByRole('textbox',{name:'Browser source URL',exact:true});
  await expect(url).toHaveValue(`${HEART}/overlay/`);await url.focus();await page.keyboard.press('Tab');
  await expect(source.getByRole('button',{name:'Copy browser source URL',exact:true})).toBeFocused();
  await page.keyboard.press('Space');await expect(url).toBeFocused();
  await expect(source.getByRole('status')).toContainText('The text is selected');
  expect(await url.evaluate(element=>{const field=element as HTMLInputElement;return[field.selectionStart,field.selectionEnd,field.value.length];})).toEqual([0,`${HEART}/overlay/`.length,`${HEART}/overlay/`.length]);
  await page.getByText('HTML file and embed code', {exact:true}).click();
  const snippet=source.getByRole('textbox',{name:'Overlay HTML CSS and JavaScript',exact:true});
  await source.getByRole('button',{name:'Copy overlay snippet',exact:true}).click();await expect(snippet).toBeFocused();
  expect(await snippet.evaluate(element=>{const field=element as HTMLTextAreaElement;return field.selectionStart===0&&field.selectionEnd===field.value.length;})).toBe(true);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  expect(heart.requests.filter(request=>/\/api\/(live|donations)/.test(request.path))).toHaveLength(0);
});
