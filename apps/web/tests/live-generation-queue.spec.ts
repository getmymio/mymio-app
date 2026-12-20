import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import type {OperatorAlert,OperatorQueue,QueueSettings} from '../src/lib/live-queue';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const endpoint='/api/live/queue';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};
const alert=(id:string,user:string,status:OperatorAlert['status']):OperatorAlert=>({
  id,user,status,kind:'donation',text:'Thanks for the stream!',review_reason:status==='held'?'Awaiting moderator.':null,
  reviewed_by:status==='queued'?'human':null,amount:5,currency:'PLN',
});

test('the Live queue keeps playback, generation and moderation independent in the side panel',async({page})=>{
  test.skip(!process.env.MYMIO_TEST_PACKAGED_LIVE,'The side panel is part of the packaged Live workspace.');
  await mockHeart(page);
  const settings:QueueSettings={paused:false,display_seconds:8,cooldown_seconds:2,max_pending:100,review_mode:'manual',
    generation_paused:false,generate_while_paused:false};
  const rows=[alert('ready','Ready viewer','queued'),alert('waiting','Waiting viewer','queued'),alert('visual','Visual viewer','queued'),alert('held','Held viewer','held')];
  const audioReady=new Set(['ready']);
  const writes:Array<{method:string;path:string;body:unknown}>=[];
  const snapshot=():OperatorQueue=>{
    const ready_ids=rows.filter(row=>row.status==='queued'&&audioReady.has(row.id)).map(row=>row.id);
    const waiting_ids=rows.filter(row=>row.status==='queued'&&row.id!=='visual'&&!audioReady.has(row.id)).map(row=>row.id);
    return {settings:{...settings},active:null,items:rows,counts:{reviewing:0,held:rows.filter(row=>row.status==='held').length,
      queued:rows.filter(row=>row.status==='queued').length,delivering:0,rejected:rows.filter(row=>row.status==='rejected').length,delivered:0,failed:0},
      classifier:null,generation:{active_id:null,ready_ids,waiting_ids,waiting_count:waiting_ids.length}};
  };
  await page.route(`${HEART}${endpoint}**`,async route=>{
    const request=route.request(),method=request.method(),url=new URL(request.url());
    if(method==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(method==='GET'){await route.fulfill({headers,json:snapshot()});return;}
    const body:unknown=request.postDataJSON();
    writes.push({method,path:url.pathname,body});
    if(url.pathname===`${endpoint}/settings`){
      Object.assign(settings,body);await route.fulfill({headers,json:settings});return;
    }
    expect(url.searchParams.get('view')).toBe('operator');
    if(url.pathname===`${endpoint}/pause`){
      settings.paused=true;await route.fulfill({headers,json:snapshot()});return;
    }
    if(url.pathname===`${endpoint}/generation`){
      Object.assign(settings,body);await route.fulfill({headers,json:snapshot()});return;
    }
    const [id,decision]=url.pathname.slice(endpoint.length+1).split('/');
    const row=rows.find(value=>value.id===id);
    if(!row){await route.fulfill({headers,status:404,json:{detail:'Review item was not found.'}});return;}
    row.status=decision==='hold'?'held':decision==='approve'?'queued':'rejected';
    row.review_reason=decision==='hold'?'Held for review.':null;
    row.reviewed_by=decision==='hold'?null:'human';
    if(decision==='hold'||decision==='reject')audioReady.delete(id);
    await route.fulfill({headers,json:row});
  });

  await page.goto(prefix+'/voices/');
  await page.getByRole('button',{name:'Open generation queue',exact:true}).click();
  const drawer=page.getByRole('complementary',{name:'Live queue',exact:true});
  const controls=drawer.getByRole('region',{name:'Speech generation controls',exact:true});
  const queueView=drawer.getByRole('combobox',{name:'Queue view',exact:true});
  await expect(controls).toContainText('1 waiting');
  await drawer.getByRole('button',{name:'Pause upcoming alerts',exact:true}).click();
  await expect(drawer.getByRole('button',{name:'Resume upcoming alerts',exact:true})).toBeVisible();
  await expect(controls).toContainText('Waiting for playback to resume');
  const generateWhilePaused=controls.getByRole('checkbox',{name:'Generate while playback is paused',exact:true});
  await generateWhilePaused.click();
  await expect(generateWhilePaused).toBeChecked();
  await expect(controls).toContainText('Waiting to generate');
  await controls.getByRole('button',{name:'Hold generation',exact:true}).click();
  await expect(controls).toContainText('On hold');
  await expect(drawer.getByRole('button',{name:'Resume upcoming alerts',exact:true})).toBeVisible();
  await controls.getByRole('button',{name:'Resume generation',exact:true}).click();
  await expect(controls).toContainText('Waiting to generate');

  await queueView.selectOption('generation');
  const ready=drawer.getByRole('article',{name:'Alert from Ready viewer',exact:true});
  await expect(ready).toContainText('Audio ready');
  await expect(drawer.getByRole('article',{name:'Alert from Visual viewer',exact:true})).toHaveCount(0);
  await ready.getByRole('button',{name:'Hold for review',exact:true}).click();
  await expect(ready).toHaveCount(0);
  await queueView.selectOption('review');
  await expect(ready).toContainText('Needs approval');
  await ready.getByRole('button',{name:'Approve alert',exact:true}).click();
  await expect(ready).toHaveCount(0);
  const held=drawer.getByRole('article',{name:'Alert from Held viewer',exact:true});
  await held.getByRole('button',{name:'Reject alert',exact:true}).click();
  await expect(held).toHaveCount(0);
  await drawer.getByRole('button',{name:'Queue settings',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Queue settings',exact:true});
  await dialog.getByRole('combobox',{name:'Review mode',exact:true}).selectOption('off');
  await dialog.getByRole('button',{name:'Save queue settings',exact:true}).click();
  await expect(dialog).toContainText('Queue settings saved');
  await dialog.getByRole('button',{name:'Close queue settings',exact:true}).click();
  await expect(drawer.getByRole('button',{name:'Resume upcoming alerts',exact:true})).toBeVisible();
  await expect(generateWhilePaused).toBeChecked();
  expect(writes).toEqual([
    {method:'POST',path:`${endpoint}/pause`,body:null},
    {method:'PUT',path:`${endpoint}/generation`,body:{generate_while_paused:true}},
    {method:'PUT',path:`${endpoint}/generation`,body:{generation_paused:true}},
    {method:'PUT',path:`${endpoint}/generation`,body:{generation_paused:false}},
    {method:'POST',path:`${endpoint}/ready/hold`,body:null},
    {method:'POST',path:`${endpoint}/ready/approve`,body:null},
    {method:'POST',path:`${endpoint}/held/reject`,body:null},
    {method:'PUT',path:`${endpoint}/settings`,body:{review_mode:'off',review_model_id:null,display_seconds:8,cooldown_seconds:2,max_pending:100,prepare_next:false,caption_timing:'precise',audio_retention_days:0}},
  ]);
});

test('the Live queue can mute audio, skip exactly the active alert and confirm a replay',async({page})=>{
  test.skip(!process.env.MYMIO_TEST_PACKAGED_LIVE,'Yap! Live owns the on-air alert controls.');
  await mockHeart(page);
  const displaying={...alert('active','On-air viewer','delivering'),delivery_phase:'displaying'} as const;
  const delivered={...alert('past','Earlier viewer','delivered'),delivery_phase:'finished'} as const;
  let state:OperatorQueue={muted:false,settings:{paused:false,display_seconds:8,cooldown_seconds:2,max_pending:100,review_mode:'manual'},
    active:displaying,items:[displaying,delivered],classifier:null,
    counts:{reviewing:0,held:0,queued:0,delivering:1,rejected:0,delivered:1,failed:0}};
  const writes:string[]=[];
  await page.route(`${HEART}${endpoint}**`,async route=>{
    const request=route.request(),url=new URL(request.url()),method=request.method();
    if(method==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(method==='GET'){await route.fulfill({headers,json:state});return;}
    expect(url.searchParams.get('view')).toBe('operator');
    writes.push(`${method} ${url.pathname}`);
    if(url.pathname===`${endpoint}/mute`){
      state={...state,muted:request.postDataJSON().muted};
    }else if(url.pathname===`${endpoint}/${displaying.id}/skip`){
      state={...state,active:null,items:[{...displaying,status:'rejected',delivery_phase:'skipped'},delivered]};
    }else if(url.pathname===`${endpoint}/${delivered.id}/replay`){
      state={...state,items:[{...alert('new-replay',delivered.user,'held'),is_test:true},...state.items]};
    }
    await route.fulfill({headers,json:state});
  });
  await page.goto(`${prefix}/streamer/?tab=queue`);
  await page.getByRole('button',{name:'Mute alert audio',exact:true}).click();
  await expect(page.getByText('Alert audio is muted. The queue still shows alerts on your overlay.')).toBeVisible();
  await page.getByRole('button',{name:'Skip current alert',exact:true}).click();
  await expect(page.getByRole('button',{name:'Skip current alert',exact:true})).toHaveCount(0);
  await page.getByRole('combobox',{name:'Queue view',exact:true}).selectOption('all');
  await expect(page.getByRole('article',{name:'Alert from On-air viewer',exact:true})).toContainText('Skipped');
  const replay=page.getByRole('article',{name:'Alert from Earlier viewer',exact:true}).getByRole('button',{name:'Replay alert',exact:true});
  await replay.click();
  const confirmation=page.getByRole('dialog',{name:'Replay alert',exact:true});
  await expect(confirmation).toContainText('leaves donation totals unchanged');
  await confirmation.getByRole('button',{name:'Cancel',exact:true}).click();
  expect(writes).toHaveLength(2);
  await replay.click();
  await confirmation.getByRole('button',{name:'Queue replay',exact:true}).click();
  await expect(confirmation).toHaveCount(0);
  await expect(page.getByRole('article',{name:'Alert from Earlier viewer',exact:true}).filter({hasText:'Test alert'})).toContainText('Needs approval');
  expect(writes).toEqual([`PUT ${endpoint}/mute`,`POST ${endpoint}/${displaying.id}/skip`,`POST ${endpoint}/${delivered.id}/replay`]);
});
