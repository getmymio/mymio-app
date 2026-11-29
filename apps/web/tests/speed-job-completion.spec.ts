import {test,expect,type Page,type WebSocketRoute} from '@playwright/test';
import {mockModelCatalog} from './model-hub-fixture';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import type {Job} from '../src/lib/api';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

const baseline=process.env.MYMIO_SPEED_BASELINE==='1';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
async function notifications(page:Page,viewer=false){
  const sockets:Array<{socket:WebSocketRoute;closed:boolean}>=[];
  await page.route(`${HEART}/api/observability/settings`,route=>route.fulfill({headers,json:{show_live_logs:viewer,record_history:false}}));
  await page.routeWebSocket('ws://127.0.0.1:8765/api/observability/ws**',socket=>{
    const item={socket,closed:false};sockets.push(item);socket.onClose(()=>{item.closed=true;});
    socket.send(JSON.stringify({type:'operations',data:{operations:[]}}));
  });
  const event=(id:string)=>{
    for(const item of sockets.filter(item=>!item.closed))item.socket.send(JSON.stringify({type:'operation',data:{id:`job:${id}`,kind:'task',label:'Background task',status:'complete',stage:'Finished',progress:100,elapsed_seconds:1,progress_basis:'unknown'}}));
  };
  return {sockets,event};
}
async function fixture(page:Page,viewer:boolean){
  const heart=await mockModelCatalog(page),{sockets,event:send}=await notifications(page,viewer);
  const job:Job={id:'speed-source',kind:'catalog:link',status:'queued',progress:0,eta_seconds:null,message:'Checking source.',result:null};
  let statusReads=0;
  await page.route(`${HEART}/api/catalog/from-link`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    heart.jobs.push(job);await route.fulfill({headers,json:job});
  });
  await page.route(`${HEART}/api/jobs/${job.id}`,async route=>{statusReads++;await route.fulfill({headers,json:job});});
  await page.goto(livePrefix+'/models/');
  if(viewer){await page.getByRole('button',{name:'Open live log viewer',exact:true}).click();await expect.poll(()=>sockets.filter(item=>!item.closed).length).toBe(1);}
  await page.clock.install();
  await page.getByRole('button',{name:'Add model',exact:true}).click();
  const intake=page.getByRole('region',{name:'Add an OmniVoice repository',exact:true});
  await intake.getByRole('textbox',{name:'Hugging Face link',exact:true}).fill('https://huggingface.co/test/omnivoice');
  await intake.getByRole('button',{name:'Find model weights',exact:true}).click();
  await expect(intake.getByRole('progressbar')).toHaveAttribute('value','0');
  await page.clock.pauseAt(await page.evaluate(()=>Date.now()+50));
  const complete=()=>Object.assign(job,{status:'complete',progress:100,message:'Finished without downloading weights.',result:{repo:'test/omnivoice',model_ids:['omnivoice'],remaining:0,weight_downloads:0}});
  const event=(id=job.id)=>send(id);
  return {heart,sockets,intake,complete,event,reads:()=>statusReads};
}

test('a completed source check becomes usable without waiting for its next status timer',async({page},testInfo)=>{
  const control=await fixture(page,true);control.complete();control.event();
  let artificialWait=0;
  if(baseline){
    // The same completion event reaches the already-open stream in both runs.
    await page.evaluate(()=>Promise.resolve());
    expect(control.reads()).toBe(0);artificialWait=600;
    await page.clock.runFor(600);
  }
  await expect.poll(control.reads).toBe(1);
  await expect(control.intake).toHaveCount(0); // Completed source opens its checked results.
  expect(control.heart.downloads).toEqual([]);
  await testInfo.attach('completion-delay',{body:JSON.stringify({artificial_wait_ms:artificialWait,status_reads:control.reads(),weight_downloads:0}),contentType:'application/json'});
});

test('task notifications work with the viewer disabled and unrelated or duplicate events do not repeat status reads',async({page})=>{
  test.skip(baseline,'Only the completion-delay probe runs before implementation.');
  const control=await fixture(page,false);
  await expect(page.getByRole('button',{name:'Open live log viewer'})).toHaveCount(0);
  await expect.poll(()=>control.sockets.filter(item=>!item.closed).length).toBe(1);
  for(let i=0;i<20;i++)control.event(`other-${i}`);
  await page.evaluate(()=>Promise.resolve());expect(control.reads()).toBe(0);
  control.complete();for(let i=0;i<20;i++)control.event();
  await expect.poll(control.reads).toBe(1);
  await expect(control.intake).toHaveCount(0);
  await expect.poll(()=>control.sockets.filter(item=>!item.closed).length).toBe(0);
  expect(control.heart.downloads).toEqual([]);
});

test('status polling still completes a task when the notification stream is unavailable',async({page})=>{
  test.skip(baseline,'Only the completion-delay probe runs before implementation.');
  const control=await fixture(page,false);
  await expect.poll(()=>control.sockets.filter(item=>!item.closed).length).toBe(1);
  await control.sockets.findLast(item=>!item.closed)!.socket.close({code:1008,reason:'Notification test'});
  control.complete();await page.clock.runFor(600);
  await expect.poll(control.reads).toBe(1);
  await expect(control.intake).toHaveCount(0);
});

test('a restored video export exposes its download as soon as completion is confirmed',async({page})=>{
  test.skip(baseline,'Final notification check.');
  const heart=await mockHeart(page),control=await notifications(page);
  const job:Job={id:'speed-export',kind:'video_export',status:'running',progress:50,message:'Exporting video.',eta_seconds:null,result:null};
  await page.addInitScript(heart=>sessionStorage.setItem(`mymio:last-video-export:v1:${heart}`,JSON.stringify({id:'speed-export',name:'Earlier film',settings:'{}',saved_at:Date.now()})),HEART);
  let reads=0;
  await page.route(`${HEART}/api/jobs/${job.id}`,route=>{reads++;return route.fulfill({headers,json:job});});
  await page.goto(livePrefix?'/studio/editor/':'/studio/');
  await page.getByRole('tab',{name:/^Preview & export/}).click();
  await page.clock.install();
  await page.getByRole('button',{name:'Resume previous export',exact:true}).click();
  await expect.poll(()=>reads).toBe(1);
  await expect.poll(()=>control.sockets.filter(item=>!item.closed).length).toBe(1);
  await page.clock.pauseAt(await page.evaluate(()=>Date.now()+50));
  Object.assign(job,{status:'complete',progress:100,message:'Your video is ready.',result:{video_url:'/api/studio/exports/speed-export'}});
  control.event(job.id);
  await expect.poll(()=>reads).toBe(2);
  await expect(page.getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();
  expect(heart.requests.filter(item=>item.path==='/api/studio/export')).toEqual([]);
});

test('audio diagnostics show their saved results immediately without invoking the AI adviser',async({page})=>{
  test.skip(baseline,'Final notification check.');
  const heart=await mockHeart(page),control=await notifications(page),id='c'.repeat(32);
  const taxonomy=JSON.parse(readFileSync(resolve(__dirname,'../../../core/mymio_heart/audio_review_issues.json'),'utf8'));
  const job:Job={id:'speed-review',kind:'audio-review:analysis',status:'running',progress:null,message:'Inspecting recording.',eta_seconds:null,result:null};
  const session={id,revision:0,generated:{audio_url:`/api/audio-review/sessions/${id}/generated.wav`,duration:1,name:'test.wav'},context:{settings_known:false},issues:[],analysis:null as unknown,analysis_job:job,recommendation:null};
  let savedReads=0,advice=0;
  await page.route(`${HEART}/api/audio-review/**`,async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/config')){await route.fulfill({headers,json:{...taxonomy,capabilities:{max_seconds:300},model:{id:'ccore-qwen3.5-4b-3d-coder-q4',name:'Settings adviser',status:'available',runtime_available:false,size_bytes:null}}});return;}
    if(path.endsWith('.wav')){await route.fulfill({headers,contentType:'audio/wav',body:silentWav(1)});return;}
    if(path.endsWith('/recommend'))advice++;
    if(route.request().method()==='GET'&&path.endsWith(id))savedReads++;
    await route.fulfill({headers,json:session});
  });
  await page.route(`${HEART}/api/jobs/${job.id}`,route=>route.fulfill({headers,json:job}));
  await page.goto(livePrefix+'/voices/?section=review');
  await page.getByLabel('Generated speech WAV',{exact:true}).setInputFiles({name:'test.wav',mimeType:'audio/wav',buffer:silentWav(1)});
  await page.clock.install();await page.getByRole('button',{name:'Start audio review',exact:true}).click();
  await expect.poll(()=>control.sockets.filter(item=>!item.closed).length).toBe(1);
  await page.clock.pauseAt(await page.evaluate(()=>Date.now()+50));
  Object.assign(job,{status:'complete',progress:100,message:'Diagnostics complete.'});
  session.analysis={waveform:{duration:1,peaks:[.1,.3,.2]},flags:[],tools:[]};
  control.event(job.id);
  await expect.poll(()=>savedReads).toBe(1);
  await expect(page.getByText('Checks finished. Listen to the flagged intervals and add your own notes.',{exact:true})).toBeVisible();
  expect(advice).toBe(0);expect(heart.requests.filter(item=>item.path.includes('/chat/models/'))).toEqual([]);
});
