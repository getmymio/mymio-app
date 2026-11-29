import {test,expect,type Page} from '@playwright/test';
import type {ExportSubmission} from '../src/lib/export-submission';
import {HEART,mockHeart} from './heart-fixture';

const key=`mymio:video-export-submission:v1:${HEART}`;
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
const video={name:'original.mp4',mimeType:'video/mp4',buffer:Buffer.from('an isolated local video fixture')};
const panel=(page:Page)=>page.getByRole('region',{name:'Video and voiceover export',exact:true});
const recovery=(page:Page)=>page.getByRole('region',{name:'Pending export submission',exact:true});
const field=(body:string,name:string)=>body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`))?.[1]??'';
const complete=(request_id:string,id='recovered-export')=>({id,request_id,kind:'video_export',status:'complete',progress:100,message:'Your voiceover video is ready.',eta_seconds:null,result:{video_url:`/api/studio/exports/${id}`}});
const receipt=(request_id='a'.repeat(32)):ExportSubmission=>({version:1,request_id,created_at:Date.now(),attempted:true,project:'Earlier film',settings:'earlier settings',file:{name:video.name,size:video.buffer.length,last_modified:1,type:video.mimeType},body:{audio_id:'earlier-audio',trim_start:2,trim_end:9,original_volume:.35,burn_captions:false}});
async function fixture(page:Page,seed?:ExportSubmission){
  const heart=await mockHeart(page);
  if(seed)await page.addInitScript(({key,seed})=>{if(sessionStorage.getItem(key)===null)sessionStorage.setItem(key,JSON.stringify(seed));},{key,seed});
  const control={lookup:'not_found' as 'not_found'|'pending'|'accepted'|'unavailable'|'incompatible'|'mismatch',posts:[] as Array<{id:string;body:string}>,reads:[] as string[],hold:false,abort:false,gate:Promise.resolve(),accepted:new Map<string,ReturnType<typeof complete>>()};
  await page.route(`${HEART}/api/studio/export-requests/*`,async route=>{
    const request_id=new URL(route.request().url()).pathname.split('/').at(-1)!;control.reads.push(request_id);
    if(control.lookup==='incompatible'){await route.fulfill({status:404,headers,json:{detail:'Not Found'}});return;}
    const state=control.lookup,job=state==='accepted'?control.accepted.get(request_id)??complete(request_id):state==='mismatch'?complete('b'.repeat(32)):null;
    await route.fulfill({headers,json:{request_id,state:state==='mismatch'?'accepted':state,job}});
  });
  await page.route(`${HEART}/api/studio/export`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const body=route.request().postDataBuffer()?.toString()??'',id=field(body,'request_id');control.posts.push({id,body});
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    const kept=await page.evaluate(key=>sessionStorage.getItem(key),key);expect(JSON.parse(kept!).request_id).toBe(id);expect(JSON.parse(kept!).attempted).toBe(true);
    if(control.hold)await control.gate;
    if(control.abort){await route.abort().catch(()=>{});return;}
    const job=complete(id);control.accepted.set(id,job);await route.fulfill({status:202,headers,json:job}).catch(()=>{});
  });
  await page.route(`${HEART}/api/studio/exports/*`,route=>route.fulfill({headers,contentType:'video/mp4',body:Buffer.from('synthetic completed video')}));
  return{heart,control};
}
async function prepare(page:Page){
  await page.goto('/studio/');await expect(page.getByRole('navigation',{name:'Project workflow',exact:true}).getByRole('button',{name:/Add a video/})).toBeEnabled();
  await page.locator('input[type=file][accept="video/mp4,video/webm"]').setInputFiles(video);await expect(page.locator('.studio-imported-video')).toContainText(video.name);
  await page.getByRole('button',{name:'Quick test',exact:true}).click();await expect(panel(page).getByRole('button',{name:'Export voiceover video',exact:true})).toBeEnabled();
}

test('a timed-out initial response is checked and recovered without sending another export',async({page})=>{
  const {control}=await fixture(page);let release!:()=>void;control.gate=new Promise<void>(resolve=>{release=resolve;});control.hold=true;
  try{
    await prepare(page);await page.clock.install();await panel(page).getByRole('button',{name:'Export voiceover video',exact:true}).click();
    await expect.poll(()=>control.posts.length).toBe(1);const id=control.posts[0].id;control.accepted.set(id,complete(id));control.lookup='accepted';
    await page.clock.fastForward(120001);await expect(panel(page).getByRole('alert')).toContainText('did not confirm within two minutes');
    await expect(recovery(page).getByRole('button',{name:'Check export submission',exact:true})).toBeEnabled();
    await recovery(page).getByRole('button',{name:'Check export submission',exact:true}).click();
    await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();
    expect(control.posts).toHaveLength(1);expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).toBeNull();
  }finally{release();}
});

test('Stop waiting keeps the immutable submission and reload attaches its existing job without the video',async({page})=>{
  const {control}=await fixture(page);let release!:()=>void;control.gate=new Promise<void>(resolve=>{release=resolve;});control.hold=true;
  try{
    await prepare(page);await page.getByRole('textbox',{name:'Project name',exact:true}).fill('Submitted film');
    await panel(page).getByRole('button',{name:'Export voiceover video',exact:true}).click();await expect.poll(()=>control.posts.length).toBe(1);
    const id=control.posts[0].id;await recovery(page).getByRole('button',{name:'Stop waiting',exact:true}).click();
    await expect(panel(page).getByRole('alert')).toContainText('Stopped waiting');
    control.lookup='accepted';control.accepted.set(id,complete(id));await page.reload();
    await expect(panel(page)).toContainText('Recovered the export for “Submitted film”');
    await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();
    await expect(page.locator('.studio-imported-video')).toHaveCount(0);expect(control.posts).toHaveLength(1);
  }finally{release();}
});

test('explicit retry keeps the same reference and original audio/settings after selecting a renamed video',async({page})=>{
  const {control}=await fixture(page,receipt());await page.goto('/studio/');
  await expect(recovery(page)).toContainText('Mymio has not confirmed');
  await expect(recovery(page).getByRole('button',{name:'Retry same export submission',exact:true})).toBeDisabled();
  await page.locator('input[type=file][accept="video/mp4,video/webm"]').setInputFiles({...video,name:'renamed.mp4'});
  await expect(recovery(page).getByRole('button',{name:'Retry same export submission',exact:true})).toBeEnabled();
  await recovery(page).getByRole('button',{name:'Retry same export submission',exact:true}).click();
  await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();
  expect(control.posts).toHaveLength(1);expect(control.posts[0].id).toBe('a'.repeat(32));
  expect(field(control.posts[0].body,'audio_id')).toBe('earlier-audio');expect(field(control.posts[0].body,'trim_start')).toBe('2');expect(field(control.posts[0].body,'trim_end')).toBe('9');expect(field(control.posts[0].body,'original_volume')).toBe('0.35');
  expect(control.reads.length).toBeGreaterThanOrEqual(2);
});

test('a failed initial network response retries only after a check and reuses the same request ID',async({page})=>{
  const {control}=await fixture(page);control.abort=true;await prepare(page);
  await panel(page).getByRole('button',{name:'Export voiceover video',exact:true}).click();await expect.poll(()=>control.posts.length).toBe(1);
  await expect(panel(page).getByRole('alert')).toContainText('check this submission before retrying');
  const id=control.posts[0].id;await expect(recovery(page).getByRole('button',{name:'Retry same export submission',exact:true})).toHaveCount(0);
  await recovery(page).getByRole('button',{name:'Check export submission',exact:true}).click();control.abort=false;
  await recovery(page).getByRole('button',{name:'Retry same export submission',exact:true}).click();await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();
  expect(control.posts).toHaveLength(2);expect(control.posts[1].id).toBe(id);expect(field(control.posts[1].body,'audio_id')).toBe(field(control.posts[0].body,'audio_id'));
});

test('a pending server request blocks retries but keeps checking and explicit local exit available',async({page})=>{
  const {control}=await fixture(page,receipt());control.lookup='pending';await page.goto('/studio/');
  await expect(recovery(page)).toContainText('still preparing this submission');
  await expect(recovery(page).getByRole('button',{name:'Retry same export submission',exact:true})).toHaveCount(0);
  await recovery(page).getByRole('button',{name:'Check export submission',exact:true}).click();
  await expect(recovery(page).getByRole('button',{name:'Check export submission',exact:true})).toBeEnabled();expect(control.posts).toHaveLength(0);
  await recovery(page).getByRole('button',{name:'Leave pending export details',exact:true}).click();await expect(recovery(page)).toContainText('cannot cancel an upload already sent');
  await recovery(page).getByRole('button',{name:'Keep checking this export',exact:true}).click();expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).not.toBeNull();
  await recovery(page).getByRole('button',{name:'Leave pending export details',exact:true}).click();await recovery(page).getByRole('button',{name:'Leave this pending export',exact:true}).click();
  await expect(recovery(page)).toHaveCount(0);expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).toBeNull();expect(control.posts).toHaveLength(0);
});

test('a known submission with a missing job provides an explicit release instead of permanent exporting state',async({page})=>{
  const {control}=await fixture(page,receipt());control.lookup='unavailable';await page.goto('/studio/');
  await expect(recovery(page)).toContainText('saved export is no longer available');await expect(recovery(page).getByRole('button',{name:'Retry same export submission',exact:true})).toHaveCount(0);
  await recovery(page).getByRole('button',{name:'Leave pending export details',exact:true}).click();await recovery(page).getByRole('button',{name:'Leave this pending export',exact:true}).click();
  await expect(panel(page).getByRole('button',{name:'Exporting video…',exact:true})).toHaveCount(0);expect(control.posts).toHaveLength(0);
});

test('an old engine endpoint404 cannot be mistaken for a safe not-found submission',async({page})=>{
  const {control}=await fixture(page);control.lookup='incompatible';await prepare(page);await panel(page).getByRole('button',{name:'Export voiceover video',exact:true}).click();
  await expect(panel(page).getByRole('alert')).toContainText('does not support export recovery');
  await expect(recovery(page).getByRole('link',{name:'Open Status & setup',exact:true})).toHaveAttribute('href','/settings/#workspace-status');expect(control.posts).toHaveLength(0);
  control.lookup='not_found';await recovery(page).getByRole('button',{name:'Check export submission',exact:true}).click();await recovery(page).getByRole('button',{name:'Retry same export submission',exact:true}).click();
  await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();expect(control.posts).toHaveLength(1);
});

test('blocked recovery storage never sends an unsafe initial upload',async({page})=>{
  const {control}=await fixture(page);await page.addInitScript(()=>{const original=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key.startsWith('mymio:video-export-submission:'))throw new DOMException('Storage blocked','QuotaExceededError');return original.call(this,key,value);};});
  await prepare(page);await panel(page).getByRole('button',{name:'Export voiceover video',exact:true}).click();
  await expect(panel(page)).toContainText('No new upload was sent. Allow site data');expect(control.posts).toHaveLength(0);expect(control.reads).toHaveLength(0);
});

test('a failed shortcut handoff retains the durable submission and reload recovers the same export',async({page})=>{
  const {control}=await fixture(page);
  await page.addInitScript(()=>{const original=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key.startsWith('mymio:last-video-export:'))throw new DOMException('Shortcut storage blocked','QuotaExceededError');return original.call(this,key,value);};});
  await prepare(page);await panel(page).getByRole('button',{name:'Export voiceover video',exact:true}).click();
  await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();
  await expect(recovery(page)).toContainText('This export is confirmed');
  const id=control.posts[0].id;expect(JSON.parse((await page.evaluate(key=>sessionStorage.getItem(key),key))!).request_id).toBe(id);
  control.lookup='accepted';await page.reload();
  await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();await expect(recovery(page)).toContainText('This export is confirmed');
  expect(control.posts).toHaveLength(1);expect(JSON.parse((await page.evaluate(key=>sessionStorage.getItem(key),key))!).request_id).toBe(id);
});

test('a mismatched accepted response retains recovery ownership and never creates a new job',async({page})=>{
  const {control}=await fixture(page,receipt());control.lookup='mismatch';await page.goto('/studio/');
  await expect(panel(page).getByRole('alert')).toContainText('different export reference');
  await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toHaveCount(0);expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).not.toBeNull();expect(control.posts).toHaveLength(0);
  await page.route(`${HEART}/api/studio/export-requests/*`,route=>route.fulfill({headers,json:{request_id:'a'.repeat(32),state:'accepted',job:{...complete('a'.repeat(32)),result:null}}}));
  await recovery(page).getByRole('button',{name:'Check export submission',exact:true}).click();await expect(panel(page).getByRole('alert')).toContainText('response is incomplete');
  await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toHaveCount(0);expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).not.toBeNull();expect(control.posts).toHaveLength(0);
});

test('a damaged stored reference requires explicit local recovery before another export',async({page})=>{
  const {control}=await fixture(page);await page.addInitScript(key=>sessionStorage.setItem(key,'not-json'),key);await page.goto('/studio/');
  await expect(recovery(page)).toContainText('could not restore the recovery details');
  await expect(panel(page).getByRole('button',{name:'Export voiceover video',exact:true})).toBeDisabled();expect(control.posts).toHaveLength(0);expect(control.reads).toHaveLength(0);
  await recovery(page).getByRole('button',{name:'Leave pending export details',exact:true}).click();await recovery(page).getByRole('button',{name:'Leave this pending export',exact:true}).click();
  await expect(recovery(page)).toHaveCount(0);expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).toBeNull();
});

test('prop changes keep an unconfirmed submission until its original job is explicitly checked',async({page})=>{
  const {control}=await fixture(page);let release!:()=>void;control.gate=new Promise<void>(resolve=>{release=resolve;});control.hold=true;
  try{
    await prepare(page);await panel(page).getByRole('button',{name:'Export voiceover video',exact:true}).click();await expect.poll(()=>control.posts.length).toBe(1);
    const id=control.posts[0].id;await page.locator('input[type=file][accept="video/mp4,video/webm"]').setInputFiles({...video,name:'another-project.mp4'});
    await expect(recovery(page)).toBeVisible();expect(JSON.parse((await page.evaluate(key=>sessionStorage.getItem(key),key))!).request_id).toBe(id);
    control.lookup='accepted';control.accepted.set(id,complete(id));release();await expect(panel(page).getByRole('button',{name:'Download MP4',exact:true})).toHaveCount(0);
    await recovery(page).getByRole('button',{name:'Check export submission',exact:true}).click();await expect(panel(page).getByRole('button',{name:/^Download (previous )?MP4$/})).toBeVisible();expect(control.posts).toHaveLength(1);
  }finally{release();}
});
