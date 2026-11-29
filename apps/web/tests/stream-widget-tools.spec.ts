import {expect,test} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('Stream tools saves and operates a countdown, then copies a configurable event list source',async({page,context})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await mockLiveExtras(page);
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  let timer={title:'Starting soon',finish_text:'Live',duration_seconds:300,ends_at_ms:null as number|null,paused_ms:null as number|null,revision:0};
  let unavailable=true;
  await page.route('**/api/streamer/countdown**',async route=>{
    const request=route.request();
    expect(request.headers()['x-mymio-launchpad']).toBe('1');
    const action=new URL(request.url()).pathname.split('/').at(-1);
    if(request.method()==='GET'&&unavailable)return route.fulfill({status:503,json:{detail:'Timer is temporarily unavailable.'}});
    if(request.method()==='PUT')timer={...timer,...request.postDataJSON(),revision:timer.revision+1};
    else if(action==='start')timer={...timer,ends_at_ms:Date.now()+60_000,revision:timer.revision+1};
    else if(action==='pause')timer={...timer,ends_at_ms:null,paused_ms:59_000,revision:timer.revision+1};
    else if(action==='reset')timer={...timer,ends_at_ms:null,paused_ms:null,revision:timer.revision+1};
    await route.fulfill({json:{countdown:timer}});
  });
  await page.routeWebSocket(/\/ws\/widgets\?kind=countdown/,socket=>socket.send(JSON.stringify({type:'widget',value:{countdown:timer}})));
  await page.goto(app+'/streamer/?tab=tools');
  await expect(page.getByRole('tab',{name:'Stream tools'})).toHaveAttribute('aria-selected','true');
  const panel=page.locator('#streamer-section');
  const countdown=panel.locator('#stream-tool-countdown');
  await panel.getByText('Countdown',{exact:true}).click();
  await expect(countdown.getByRole('alert')).toContainText('Timer is temporarily unavailable');
  unavailable=false;
  await panel.getByRole('button',{name:'Retry countdown'}).click();
  await expect(panel.getByRole('timer')).toHaveText('05:00');
  await panel.getByText('Timer settings',{exact:true}).click();
  await panel.getByLabel('Title',{exact:true}).fill('Krótka przerwa');
  await panel.getByLabel('Duration in seconds').fill('60');
  await panel.getByText('Countdown',{exact:true}).click();
  const refreshed=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname==='/api/streamer/countdown');
  await panel.getByText('Countdown',{exact:true}).click();
  await refreshed;
  await panel.getByText('Timer settings',{exact:true}).click();
  await expect(panel.getByLabel('Title',{exact:true})).toHaveValue('Krótka przerwa');
  await panel.getByRole('button',{name:'Save timer settings'}).click();
  await expect(panel.getByRole('timer')).toHaveText('01:00');
  await panel.getByRole('button',{name:'Start countdown'}).click();
  await expect(panel.getByRole('button',{name:'Pause',exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Pause',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Resume',exact:true})).toBeVisible();
  await expect(panel.getByRole('timer')).toHaveText('00:59');
  await panel.getByRole('button',{name:'Reset',exact:true}).click();
  await expect(panel.getByRole('timer')).toHaveText('01:00');

  await panel.getByText('Event list',{exact:true}).click();
  const events=panel.locator('details.stream-widget-tool').filter({has:page.getByText('Event list',{exact:true})});
  await events.getByLabel('Events to show').selectOption('8');
  await events.getByLabel('Widget style').selectOption('ember');
  const preview=events.locator('iframe[title="Sample event list"]').contentFrame();
  await expect(preview.getByText('BlueJay')).toBeVisible();
  await events.getByRole('button',{name:'Copy URL'}).click();
  const url=new URL(await page.evaluate(()=>navigator.clipboard.readText()));
  expect(url.pathname).toBe(app+'/stream-widget/');
  expect(Object.fromEntries(url.searchParams)).toEqual({kind:'activity',theme:'ember',limit:'8'});
});

test('the OBS countdown finishes locally after its saved deadline, without another event',async({page})=>{
  await page.routeWebSocket(/\/ws\/widgets\?kind=countdown/,socket=>socket.send(JSON.stringify({type:'widget',value:{countdown:{
    title:'Break',finish_text:'Wracamy!',duration_seconds:300,ends_at_ms:Date.now()+500,paused_ms:null,revision:1,
  }}})));
  await page.goto(app+'/stream-widget/?kind=countdown&theme=clear');
  await expect(page.getByText('Wracamy!')).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
});
