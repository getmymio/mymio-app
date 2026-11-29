import {test,expect,type Page,type TestInfo} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';
import {mockLanguageChat} from './live-language-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

async function visibilityControl(page:Page){
  await page.addInitScript(()=>{
    let state:DocumentVisibilityState='visible';
    Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>state});
    Object.defineProperty(window,'setResourceTestVisibility',{value:(next:DocumentVisibilityState)=>{state=next;document.dispatchEvent(new Event('visibilitychange'));}});
  });
}
async function visibility(page:Page,state:DocumentVisibilityState){
  await page.evaluate(next=>(window as typeof window&{setResourceTestVisibility:(value:DocumentVisibilityState)=>void}).setResourceTestVisibility(next),state);
}
const pendingReads=new WeakMap<Page,Set<import('@playwright/test').Request>>();
function reads(page:Page){
  const counts:Record<string,number>={};
  const pending=new Set<import('@playwright/test').Request>();pendingReads.set(page,pending);
  page.on('request',request=>{if(request.method()==='GET'&&request.url().startsWith(HEART)){pending.add(request);const path=new URL(request.url()).pathname;counts[path]=(counts[path]??0)+1;}});
  page.on('requestfinished',request=>pending.delete(request));page.on('requestfailed',request=>pending.delete(request));
  return counts;
}
async function advance(page:Page,milliseconds:number){
  for(let remaining=milliseconds;remaining>0;remaining-=1000){
    await page.clock.runFor(Math.min(1000,remaining));await page.evaluate(()=>Promise.resolve());
    await expect.poll(()=>pendingReads.get(page)?.size??0).toBe(0);
  }
}
async function evidence(info:TestInfo,value:unknown){await info.attach('request-counts',{body:JSON.stringify(value,null,2),contentType:'application/json'});}

for(const [name,url,endpoint,ms] of [
  ['Workspace','/voices/','/api/health',31000],
  ['Dashboard','/streamer/?tab=dashboard','/api/streamer/dashboard',11000],
  ['Provider connections','/streamer/?tab=connections','/api/integrations',7000],
  ['Review queue','/streamer/?tab=queue','/api/live/queue',7000],
  ['Chat persona','/streamer/?tab=chat','/api/chat/questions',11000],
] as const){
  test(`${name} pauses administrative polling when hidden and refreshes on return`,async({page},info)=>{
    const heart=name==='Chat persona'?await mockLanguageChat(page):name==='Dashboard'||name==='Review queue'?await mockLiveExtras(page):await mockHeart(page);
    const counts=reads(page);await visibilityControl(page);await page.clock.install();
    await page.goto(livePrefix+url);await expect(page.getByRole('button',{name:'Refresh connection',exact:true})).toBeEnabled();
    await expect.poll(()=>counts[endpoint]??0).toBeGreaterThan(0);await page.clock.runFor(100);
    const before={...counts};await visibility(page,'hidden');await advance(page,ms);
    const hidden={...counts};await evidence(info,{name,before,hidden});
    expect(hidden[endpoint]).toBe(before[endpoint]);
    await visibility(page,'visible');await expect.poll(()=>counts[endpoint],{timeout:1000}).toBeGreaterThan(before[endpoint]);
    expect(heart.requests).toEqual([]);
  });
}

test('an idle persona page refreshes its full setup at most twice in 31 seconds',async({page},info)=>{
  const heart=await mockLanguageChat(page);const counts=reads(page);await visibilityControl(page);await page.clock.install();
  await page.goto(livePrefix+'/streamer/?tab=chat');await expect(page.getByRole('button',{name:'Choose model',exact:true})).toBeEnabled();
  await advance(page,100);const before={...counts};await advance(page,31000);
  await evidence(info,{before,after:counts});expect((counts['/api/chat/questions']??0)-(before['/api/chat/questions']??0)).toBeLessThanOrEqual(2);
  expect(heart.requests).toEqual([]);
});

test('a stalled provider read releases its request and permits retry without reconnecting',async({page})=>{
  const heart=await mockHeart(page);await page.clock.install();let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});let started=0;
  const stalled=async(route:import('@playwright/test').Route)=>{started++;await gate;await route.abort().catch(()=>{});};
  await page.route(`${HEART}/api/integrations`,stalled);
  try{
    await page.goto(livePrefix+'/streamer/?tab=connections');await expect.poll(()=>started).toBeGreaterThan(0);await page.clock.fastForward(8100);
    await expect(page.getByRole('alert').filter({hasText:'Connection status timed out'})).toBeVisible();
    const retry=page.getByRole('button',{name:'Refresh provider connections',exact:true});await expect(retry).toBeEnabled();
    expect(started).toBeLessThanOrEqual(2); // Development mount replay may cancel the first read.
    release();await page.unroute(`${HEART}/api/integrations`,stalled);await retry.click();
    await expect(page.getByRole('alert').filter({hasText:'Connection status timed out'})).toHaveCount(0);
    expect(heart.requests).toEqual([]);
  }finally{release();}
});

test('closing action configuration stops activity polling and refreshes on reopen',async({page},info)=>{
  const heart=await mockLanguageChat(page);const counts=reads(page);await visibilityControl(page);await page.clock.install();
  await page.goto(livePrefix+'/streamer/?tab=chat');await page.getByRole('button',{name:'Action tags & prompts',exact:true}).click();
  await expect.poll(()=>counts['/api/chat/actions/status']??0).toBeGreaterThan(0);await advance(page,100);
  await page.getByRole('button',{name:'Close action tags',exact:true}).click();
  const before={...counts};await advance(page,11000);await evidence(info,{before,after:counts});
  expect(counts['/api/chat/actions/status']).toBe(before['/api/chat/actions/status']);
  await page.getByRole('button',{name:'Action tags & prompts',exact:true}).click();
  await expect.poll(()=>counts['/api/chat/actions/status']).toBeGreaterThan(before['/api/chat/actions/status']);
  expect(heart.requests).toEqual([]);
});

test('a hidden admin tab still plays donation audio when its monitor is enabled',async({page})=>{
  const heart=await mockHeart(page);await visibilityControl(page);
  await page.addInitScript(()=>{
    localStorage.setItem('mymio.live.monitor-muted','false');
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      (window as typeof window&{resourcePlayingAudio?:HTMLMediaElement}).resourcePlayingAudio=this;
      return play.call(this);
    };
  });
  await page.goto(livePrefix+'/streamer/?tab=dashboard');
  const monitor=page.getByRole('region',{name:'Live alert monitor',exact:true});
  await expect(monitor.getByText('Connected',{exact:true})).toBeVisible();
  await monitor.locator('.checker-canvas').click({position:{x:3,y:3}});await visibility(page,'hidden');
  const now=new Date().toISOString();
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:{id:'hidden-audio',user:'Listener',amount:10,currency:'PLN',text:'Cześć!',profile_id:'test-voice',created_at:now,delivered_at:now},outcome:{type:'donation_audio',id:'hidden-audio',audio_url:'/api/audio/timeline-test.wav',duration:1}}));
  await expect.poll(()=>page.evaluate(()=>{
    const audio=(window as typeof window&{resourcePlayingAudio?:HTMLMediaElement}).resourcePlayingAudio;
    return Boolean(audio&&!audio.paused&&audio.currentTime>0);
  })).toBe(true);
});
