import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

function delivery(id:string,expires:number,intro=false){
  const now=new Date().toISOString();
  const donation={id,user:id,kind:'donation',text:'Cześć!',amount:2,currency:'PLN',created_at:now,profile_id:'voice',
    delivered_at:now,expires_at:new Date(expires).toISOString(),...(intro?{alert_sound:{audio_url:'/api/live/sounds/intro/audio',duration:1}}:{})};
  return {type:'live_delivery',donation,outcome:{type:'donation_audio',id,duration:1,audio_url:'/api/audio/'+id+'.wav'}};
}

async function setup(page:Page,blockFirst=false,paired=false){
  const heart=await mockHeart(page);
  await page.addInitScript(block=>{
    const original=HTMLMediaElement.prototype.play;
    const attempts:string[]=[];
    Object.assign(window,{attempts});
    HTMLMediaElement.prototype.play=function(){
      attempts.push(this.src.split('/').at(-1)!);
      if(block){block=false;return Promise.reject(new DOMException('permission','NotAllowedError'));}
      return original.call(this);
    };
  },blockFirst);
  const ready=async()=>{
    const overlay=page.locator('.obs-overlay');
    await expect(overlay).toHaveAttribute('data-connected','true');
    await overlay.click({position:{x:2,y:2}});
    return overlay;
  };
  await page.goto(paired?'/overlay/#playback='+'a'.repeat(48):'/overlay/');
  const overlay=await ready();
  const send=(frame:unknown)=>heart.sockets.at(-1)!.send(JSON.stringify(frame));
  const attempts=()=>page.evaluate(()=>(window as Window & {attempts?:string[]}).attempts??[]);
  return {ready,overlay,send,attempts};
}

test('active handshake restores one unplayed attempt and refresh does not repeat its voice',async({page})=>{
  const {ready,send,attempts}=await setup(page);
  const frame=delivery('recovered',Date.now()+30000);
  const handshake={type:'connected',version:2,queue_paused:false,scene_paused:false,active_delivery:frame};
  send(handshake);send(frame);
  await expect.poll(attempts).toEqual(['recovered.wav']);
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  await page.reload();await ready();
  send(handshake);send(delivery('next',Date.now()+6000));
  await expect.poll(attempts).toEqual(['next.wav']);
});

test('idle Heart pings keep an alert source connected and a silent socket recovers the active delivery',async({page})=>{
  await page.clock.install();
  await page.addInitScript(()=>{
    const parse=JSON.parse;
    JSON.parse=function(...args:Parameters<typeof JSON.parse>){
      const decoded=parse(...args);
      if(decoded?.type==='ping')Object.assign(window,{receivedPing:true});
      return decoded;
    };
  });
  const heart=await mockHeart(page);
  await page.goto(process.env.MYMIO_OVERLAY_ROUTE??'/overlay/');
  const stage=page.locator('.obs-overlay');
  await expect(stage).toHaveAttribute('data-connected','true');
  await stage.click({position:{x:2,y:2}});
  const feeds=()=>heart.sockets.filter(s=>s.url().includes('/ws/events'));
  await expect.poll(()=>feeds().length).toBe(1);
  feeds()[0].send(JSON.stringify({type:'connected',version:1,queue_paused:true}));
  await expect(stage).toHaveAttribute('data-queue-paused','true');
  await page.clock.fastForward(30000);
  feeds()[0].send(JSON.stringify({type:'ping'}));
  await expect.poll(()=>page.evaluate(()=>(window as Window & {receivedPing?:boolean}).receivedPing)).toBe(true);
  await page.clock.fastForward(30000);
  expect(feeds().length).toBe(1);
  await page.clock.fastForward(16000);
  await page.clock.runFor(1200);
  await expect.poll(()=>feeds().length).toBe(2);
  const expiry=await page.evaluate(()=>Date.now()+15000);
  const frame=delivery('restored',expiry);
  feeds()[1].send(JSON.stringify({type:'connected',version:2,queue_paused:false,active_delivery:frame}));
  await expect(stage).toHaveAttribute('data-queue-paused','false');
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  await expect(page.locator('.overlay-donor')).toContainText('restored');
});

test('paused source skips expired backlog and keeps only the current voice',async({page})=>{
  const {send,overlay,attempts}=await setup(page);
  send({type:'queue_status',paused:true});
  await expect(overlay).toHaveAttribute('data-queue-paused','true');
  const expires=Date.now()+400;
  send(delivery('old',expires));
  await expect.poll(()=>Date.now()>expires).toBe(true);
  send(delivery('fresh',Date.now()+7000));send({type:'queue_status',paused:false});
  await expect.poll(attempts).toEqual(['fresh.wav']);
});

test('autoplay recovery respects a scene hold and the alert deadline',async({page})=>{
  const {send,attempts}=await setup(page,true);
  const expires=Date.now()+2000;
  send(delivery('blocked',expires));
  await expect(page.getByRole('button',{name:'Enable overlay audio'})).toBeVisible();
  send({type:'scene_policy',paused:true});
  await expect(page.getByRole('button',{name:'Waiting for Live to resume'})).toBeDisabled();
  await expect.poll(()=>Date.now()>expires+100).toBe(true);
  send({type:'scene_policy',paused:false});
  send(delivery('next',Date.now()+9000));
  await expect.poll(attempts).toEqual(['blocked.wav','next.wav']);
  await expect(page.getByRole('button',{name:'Enable overlay audio'})).toHaveCount(0);
});

test('an unresponsive intro yields to the voice and releases the following alert',async({page})=>{
  const {send,attempts}=await setup(page);
  await page.route(HEART+'/api/live/sounds/intro/audio',()=>{});
  send(delivery('with-intro',Date.now()+7000,true));
  await expect.poll(attempts).toEqual(['audio','with-intro.wav']);
  send(delivery('next',Date.now()+12000));
  await expect.poll(attempts,{timeout:10000}).toEqual(['audio','with-intro.wav','next.wav']);
});

test('a duplicate arriving during paired recovery cannot bypass the receipt decision',async({page})=>{
  await page.addInitScript(()=>Object.assign(window,{obsstudio:{}}));
  const {send,attempts}=await setup(page,false,true);
  let evaluating=false,release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  await page.route(HEART+'/api/live/playback/resume',async route=>{
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Authorization, Content-Type'};
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers});
    evaluating=true;await pending;return route.fulfill({json:{play:false},headers});
  });
  const frame=delivery('already-started',Date.now()+12000);
  Object.assign(frame.outcome,{playback_confirmation:true});
  send({type:'connected',version:2,queue_paused:false,active_delivery:frame});
  await expect.poll(()=>evaluating).toBe(true);
  send(frame);release();
  send(delivery('fresh',Date.now()+12000));
  await expect.poll(attempts).toEqual(['fresh.wav']);
});

test('paired reconnect retries a temporary resume failure and plays the active attempt only once',async({page})=>{
  await page.addInitScript(()=>Object.defineProperty(window,'obsstudio',{value:{}}));
  const {send,attempts}=await setup(page,false,true);
  let checks=0;
  await page.route(HEART+'/api/live/playback/resume',route=>{
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Authorization, Content-Type'};
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers});
    checks++;
    return route.fulfill({status:checks===1?503:200,json:checks===1?{}:{play:true},headers});
  });
  const frame=delivery('recovered-after-busy',Date.now()+15000);
  Object.assign(frame.outcome,{playback_confirmation:true});
  send({type:'connected',version:2,queue_paused:false,active_delivery:frame});
  send(frame);
  await expect.poll(attempts).toEqual(['recovered-after-busy.wav']);
  expect(checks).toBe(2);
});

test('leaving a paired source during its voice reports interrupted playback',async({page})=>{
  await page.addInitScript(()=>Object.assign(window,{obsstudio:{}}));
  const {send}=await setup(page,false,true);
  const receipts:{state:string;reason?:string}[]=[];
  await page.route(HEART+'/api/live/playback/receipts',async route=>{
    if(route.request().method()==='POST')receipts.push(route.request().postDataJSON());
    await route.fulfill({status:204,headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Authorization, Content-Type'}});
  });
  const frame=delivery('interrupted',Date.now()+10000);
  Object.assign(frame.outcome,{playback_confirmation:true});
  send(frame);
  await expect.poll(()=>receipts[0]?.state).toBe('playing');
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await expect.poll(()=>receipts.find(r=>r.state==='failed')?.reason).toBe('interrupted');
});
