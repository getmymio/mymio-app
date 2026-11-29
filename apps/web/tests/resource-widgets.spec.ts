import {test,expect} from '@playwright/test';
import {appearance,HEART,mockHeart} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

const headers={'Access-Control-Allow-Origin':'*'};
const goal={id:'resource-goal',name:'Microphone',currency:'PLN',target_amount:100,current_amount:10};

test('a source downloads the saved base design only when an alert needs it',async({page})=>{
  const heart=await mockHeart(page);
  let reads=0;
  await page.route(HEART+'/api/live/appearance',async route=>{
    reads++;
    await route.fulfill({headers,json:{...appearance,typography:'comic'}});
  });
  await page.goto(livePrefix+'/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  const socket=heart.sockets[0];
  const now=new Date().toISOString();
  const tip={id:'first',user:'Ada',amount:3,currency:'PLN',text:'Witam!',created_at:now,delivered_at:now,display_seconds:2,cooldown_seconds:0};
  socket.send(JSON.stringify({type:'connected',version:2,queue_paused:false,scene_paused:false}));
  socket.send(JSON.stringify({type:'live_delivery',donation:{...tip,appearance:{...appearance,typography:'matrix'}},outcome:{id:tip.id,type:'donation_audio',audio_url:null}}));
  await expect(page.locator('.overlay-stage')).toHaveClass(/text-matrix/);
  expect(reads).toBe(0);
  socket.send(JSON.stringify({type:'donation',donation:{...tip,id:'older',user:'Ewa'}}));
  socket.send(JSON.stringify({type:'donation_audio',id:'older',audio_url:null}));
  await expect(page.locator('.overlay-donor')).toContainText('Ewa');
  await expect(page.locator('.overlay-stage')).toHaveClass(/text-comic/);
  expect(reads).toBe(1);
});

test('the OBS document is transparent before client scripts start',async({browser,baseURL})=>{
  const context=await browser.newContext({baseURL,javaScriptEnabled:false});
  try {
    const page=await context.newPage();
    await page.goto(livePrefix+'/overlay/?widget=recent');
    await expect(page.locator('body')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
  } finally { await context.close(); }
});

test('an invalid widget URL cannot open the on-air alert player or show the wrong currency',async({page})=>{
  const heart=await mockHeart(page);
  for(const query of ['widget=recnet','widget=total&currency=GBP123']){
    await page.goto(livePrefix+'/overlay/?'+query,{waitUntil:'networkidle'});
    await expect(page.locator('.obs-overlay')).toHaveCount(0);
    expect(heart.sockets).toHaveLength(0);
  }
  await page.goto(livePrefix+'/overlay/?widget=total&currency=pln');
  await expect.poll(()=>heart.sockets[0]?.url()).toContain('kind=total&currency=PLN');
});

test('a silent open widget connection recovers from missed heartbeats without losing its last value',async({page})=>{
  await page.clock.install();
  const heart=await mockHeart(page);
  let reads=0;
  await page.route(HEART+'/api/streamer/widget**',async route=>{
    reads++;
    await route.fulfill({headers,json:{currency:'PLN',amount:40}});
  });
  await page.goto(livePrefix+'/overlay/?widget=total&currency=PLN');
  await expect.poll(()=>heart.sockets.length).toBe(1);
  const send=(value:unknown)=>heart.sockets[0].send(JSON.stringify(value));
  send({type:'widget',value:{currency:'PLN',amount:20}});
  await expect(page.getByText(/20\.00/)).toBeVisible();
  for(let n=0;n<3;n++){
    await page.clock.fastForward(20000);
    send({type:'ping'});
    await page.clock.runFor(100);
  }
  expect(heart.sockets).toHaveLength(1);
  expect(reads).toBe(0);
  await page.clock.fastForward(50000);
  await page.clock.runFor(1800);
  await expect.poll(()=>heart.sockets.length).toBe(2);
  await expect(page.getByText(/40\.00/)).toBeVisible();
  heart.sockets[1].send(JSON.stringify({type:'widget',value:{currency:'PLN',amount:45}}));
  await expect(page.getByText(/45\.00/)).toBeVisible();
});

test('widget stream handles a contribution burst without extra dashboard or HTTP reads',async({page})=>{
  const heart=await mockHeart(page);
  let reads=0;
  page.on('request',r=>{if(r.url().includes('/api/streamer/'))reads++;});
  await page.goto(livePrefix+'/overlay/?widget=total&currency=PLN');
  await expect.poll(()=>heart.sockets.length).toBe(1);
  const socket=heart.sockets[0];
  expect(socket.url()).toContain('/ws/widgets?kind=total&currency=PLN');
  const before=reads;
  for(let n=1;n<=26;n++)socket.send(JSON.stringify({type:'widget',value:{currency:'PLN',amount:n}}));
  await expect(page.getByText(/26\.00/)).toBeVisible();
  await page.waitForTimeout(1100);
  expect(reads).toBe(before);
});

test('a pushed goal supersedes a pending fallback read and can clear a deleted goal',async({page})=>{
  const heart=await mockHeart(page);
  let started=0,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/streamer/widget**`,async route=>{
    started++;await gate;await route.fulfill({headers,json:{goal}}).catch(()=>{});
  });
  try{
    await page.goto(livePrefix+'/overlay/?widget=goal&id=resource-goal');
    await expect.poll(()=>started).toBe(1);
    const socket=heart.sockets[0];
    socket.send(JSON.stringify({type:'widget',value:{goal:{...goal,current_amount:70}}}));
    await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow','70');
    release();
    socket.send(JSON.stringify({type:'widget',value:{goal:null}}));
    await expect(page.getByRole('progressbar')).toHaveCount(0);
    expect(heart.sockets.length).toBe(1);
  }finally{release();}
});

test('a missing WebSocket snapshot falls back to the selected widget only',async({page})=>{
  await mockHeart(page);let reads=0,dashboards=0;
  page.on('request',r=>{if(r.url().includes('/api/streamer/dashboard'))dashboards++;});
  await page.route(`${HEART}/api/streamer/widget**`,async route=>{
    const q=new URL(route.request().url()).searchParams;
    expect(q.get('kind')).toBe('total');expect(q.get('currency')).toBe('PLN');
    reads++;await route.fulfill({headers,json:{currency:'PLN',amount:17}});
  });
  await page.goto(livePrefix+'/overlay/?widget=total&currency=PLN');
  await expect(page.getByText(/17\.00/)).toBeVisible();
  expect(reads).toBe(1);expect(dashboards).toBe(0);
});
