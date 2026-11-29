import {test,expect,type Page} from '@playwright/test';
import {closeLogSocket,emitGap,emitLog,emitOperation,mockObservability,sourceState} from './observability-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const activeSources=async(page:Page)=>(await sourceState(page)).filter(source=>!source.closed);
const activeModes=async(page:Page)=>(await activeSources(page)).filter(source=>source.opened).map(source=>new URL(source.url).searchParams.get('mode')??'logs');

test('disabled live drawer mounts no subscriber and performs no log or history work',async({page})=>{
  const heart=await mockObservability(page);await page.goto(livePrefix+'/voices/');
  await expect.poll(()=>heart.control.reads.filter(value=>value.endsWith('/settings')).length).toBe(1);
  await expect(page.locator('.observability-footer')).toHaveCount(0);
  await expect(page.locator('.observability-top-toggle')).toHaveCount(0);
  expect(await sourceState(page)).toEqual([]);
  expect(heart.control.reads.filter(value=>!value.endsWith('/settings'))).toEqual([]);
  expect(heart.requests).toEqual([]);
});

test('browser failure counts exclude private text and are limited without activating the disabled viewer',async({page})=>{
  const heart=await mockObservability(page);await page.goto(livePrefix+'/voices/');
  await expect.poll(()=>heart.control.reads.length).toBe(1);
  await page.evaluate(()=>{
    for(let index=0;index<4;index++)window.dispatchEvent(new ErrorEvent('error',{error:new TypeError('PRIVATE prompt'),message:'PRIVATE message'}));
    window.dispatchEvent(new PromiseRejectionEvent('unhandledrejection',{promise:Promise.resolve(),reason:'PRIVATE rejection'}));
    for(let index=0;index<3;index++)window.dispatchEvent(new ErrorEvent('error',{error:new Error('PRIVATE overflow')}));
  });
  await expect.poll(()=>heart.control.clientReports.length).toBe(5);
  expect(heart.control.clientReports.slice(0,4)).toEqual(Array.from({length:4},()=>({event:'browser_error',error_type:'TypeError'})));
  expect(heart.control.clientReports[4]).toEqual({event:'unhandled_rejection'});
  expect(JSON.stringify(heart.control.clientReports)).not.toContain('PRIVATE');
  expect(await sourceState(page)).toEqual([]);expect(heart.control.reads.filter(value=>!value.endsWith('/settings'))).toEqual([]);
});

test('the folded toolbar follows speech stages and opens recent logs on demand',async({page})=>{
  const heart=await mockObservability(page,{show_live_logs:true,record_history:true});await page.goto(livePrefix+'/voices/');
  const drawer=page.locator('.observability-footer');await expect(drawer).toBeVisible();
  const toolbar=drawer.getByRole('button',{name:'Expand live log drawer',exact:true});
  await expect.poll(()=>activeModes(page)).toEqual(['operations']);
  const operation={id:'sandbox-qa',kind:'speech',label:'Private speech preview',status:'running' as const,stage:'Generating speech',progress:25,remaining_percent:75,elapsed_seconds:2,eta_seconds:null,progress_basis:'steps' as const,details:{scope:'stage'}};
  await emitOperation(page,operation);
  await expect(toolbar).toContainText('Private speech preview · Generating speech');
  await expect(toolbar).toContainText('25% of stage');
  await expect(drawer.locator('#live-log-drawer')).toBeHidden();
  await emitOperation(page,{...operation,progress:6.25,remaining_percent:93.75,details:{scope:'stage',chunk_index:2,chunk_total:4}});
  await expect(toolbar).toContainText('Generating speech · Chunk 2 of 4');
  await expect(toolbar).toContainText('6% of chunk');
  await emitOperation(page,{...operation,stage:'Decoding audio',progress:null,remaining_percent:null,progress_basis:'unknown'});
  await expect(toolbar).toContainText('Private speech preview · Decoding audio');
  await expect(toolbar).not.toContainText('25%');
  await emitLog(page,{id:80,timestamp:'2026-11-11T12:00:00Z',level:'info',category:'speech',event:'legacy.packet',message:'Unrequested log packet'});
  await toolbar.click();await expect.poll(()=>activeModes(page)).toEqual(['logs']);
  expect((await activeSources(page))[0].url).not.toContain('after_id=80');
  await expect(drawer).not.toContainText('Unrequested log packet');
  await emitLog(page,{id:90,timestamp:'2026-11-11T12:00:00Z',level:'info',category:'speech',event:'render.complete',message:'Speech is ready.'});
  await expect(drawer).toContainText('Speech is ready.');
  await drawer.getByRole('button',{name:'Collapse live log drawer',exact:true}).click();await expect.poll(()=>activeModes(page)).toEqual(['operations']);
  await toolbar.click();await expect.poll(()=>activeModes(page)).toEqual(['logs']);
  expect((await activeSources(page))[0].url).toContain('after_id=90');
  expect(heart.control.reads.filter(value=>value.includes('/events'))).toEqual([]);
});

test('page history is available with the drawer off, supports filters and older pagination, and shows measured stage progress',async({page})=>{
  const heart=await mockObservability(page);await page.goto(livePrefix+'/observability/');
  await expect(page.getByRole('heading',{name:'Observability',exact:true})).toBeVisible();
  await expect(page.getByRole('list',{name:'Log entries',exact:true})).toContainText('Session event 6');
  await page.getByRole('button',{name:'Load older entries',exact:true}).click();
  await expect(page.getByRole('button',{name:'Resume live',exact:true})).toBeVisible();
  await expect(page.getByRole('list',{name:'Log entries',exact:true})).toContainText('Session event 3');
  expect(heart.control.reads.some(value=>value.includes('before_id=5'))).toBe(true);
  await page.getByRole('combobox',{name:'Log level',exact:true}).selectOption('error');
  await page.getByRole('textbox',{name:'Search logs',exact:true}).fill('speech');
  await page.getByRole('button',{name:'Apply filters',exact:true}).click();
  await expect(page.getByRole('list',{name:'Log entries',exact:true}).locator('li')).toHaveCount(1);
  await expect(page.getByRole('list',{name:'Log entries',exact:true})).toContainText('Speech generation failed safely.');
  await page.getByRole('button',{name:'Resume live',exact:true}).click();
  await expect.poll(async()=>(await sourceState(page)).some(value=>!value.closed)).toBe(true);
  await emitOperation(page,{id:'speech',kind:'speech',label:'Generate speech',status:'running',stage:'Speech pass 1',progress:25,remaining_percent:75,elapsed_seconds:2,eta_seconds:null,progress_basis:'steps',details:{scope:'stage'}});
  const progress=page.getByRole('article',{name:'Generate speech',exact:true});
  await expect(progress).toContainText('Current stage: 25% complete');await expect(progress).toContainText('75% remaining in this stage');
  await expect(progress).toContainText('Time remaining is not available yet.');
  await emitOperation(page,{id:'speech',kind:'speech',label:'Generate speech',status:'running',stage:'Decoding audio',progress:null,remaining_percent:null,elapsed_seconds:4,eta_seconds:null,progress_basis:'unknown'});
  await expect(progress.getByRole('progressbar')).not.toHaveAttribute('value');
  expect(heart.control.writes).toEqual([]);
});

test('Advanced Observability summarizes measured local AI waits and model switches',async({page})=>{
  await mockObservability(page);
  await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','advanced'));
  await page.goto(livePrefix+'/observability/');
  await expect.poll(async()=>(await sourceState(page)).some(value=>!value.closed)).toBe(true);
  const meta={timestamp:'2026-11-27T12:00:00Z',category:'model'};
  await emitLog(page,{...meta,id:101,level:'info',event:'llm_completed',message:'Local AI result is ready.',
    details:{queue_wait_seconds:.25,reused_model:true,worker_transition:'reused_worker'}});
  await emitLog(page,{...meta,id:102,level:'info',event:'llm_completed',message:'Local AI result is ready.',
    details:{queue_wait_seconds:1.75,reused_model:false,worker_transition:'model_switch'}});
  await emitLog(page,{...meta,id:103,level:'error',event:'llm_failed',message:'Local AI operation failed.',
    details:{queue_priority:'live_review',reason_code:'queue_deadline'}});
  const timing=page.locator('details.observability-ai-timings');
  await timing.getByText('Local AI timings',{exact:true}).click();
  await expect(timing).toContainText('2 completed calls with measured queue time.');
  await expect(timing).toContainText('95th-percentile queue wait · 1.75 s');
  await expect(timing).toContainText('Model switches · 1');
  await expect(timing).toContainText('Warm model reuses · 1');
  await expect(timing).toContainText('Calls declined at admission · 1');
});

test('log browsing keeps session entries on a failed page and retries the same history range',async({page})=>{
  const heart=await mockObservability(page);
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:()=>Promise.reject(new Error('Clipboard denied'))}}));
  let failOlder=true;
  await page.route('**/api/observability/events?**',route=>{
    if(!failOlder||!new URL(route.request().url()).searchParams.has('before_id'))return route.fallback();
    failOlder=false;
    return route.fulfill({status:503,headers:{'Access-Control-Allow-Origin':'*'},json:{detail:'History storage is busy.'}});
  });
  await page.goto(livePrefix+'/observability/');
  const log=page.getByRole('list',{name:'Log entries',exact:true});
  await expect(log).toContainText('Session event 6');
  await expect.poll(async()=>(await sourceState(page)).length).toBe(1);
  await emitLog(page,{id:91,timestamp:'2026-11-27T12:00:00Z',level:'info',category:'speech',event:'fixture.live',message:'Live session entry'});
  await expect(log).toContainText('Live session entry');
  const older=page.getByRole('button',{name:'Load older entries',exact:true});
  await page.getByRole('button',{name:'Copy displayed logs',exact:true}).click();
  await expect(page.getByRole('alert').filter({hasText:'Copy is unavailable'})).toBeVisible();
  await expect(older).toBeEnabled();
  await older.click();
  await expect(page.getByRole('alert').filter({hasText:'History storage is busy.'})).toBeVisible();
  await expect(log).toContainText('Live session entry');
  await page.getByRole('button',{name:'Retry loading older entries',exact:true}).click();
  await expect(log).toContainText('Session event 3');
  await expect(log).toContainText('Live session entry');
  expect(heart.control.reads.some(value=>value.includes('before_id=5'))).toBe(true);
});

test('page and opened drawer share the log stream, then the folded bar follows operations',async({page})=>{
  await mockObservability(page,{show_live_logs:true,record_history:true});await page.goto(livePrefix+'/observability/');
  await expect.poll(()=>activeModes(page)).toEqual(['logs']);
  const drawer=page.locator('.observability-footer');await drawer.getByRole('button',{name:'Expand live log drawer',exact:true}).click();
  await page.getByRole('button',{name:'Pause live',exact:true}).click();
  expect(await activeModes(page)).toEqual(['logs']);
  await drawer.getByRole('button',{name:'Collapse live log drawer',exact:true}).click();await expect.poll(()=>activeModes(page)).toEqual(['operations']);
});

test('already enabled logging stays checked and clean when opening Settings',async({page})=>{
  const heart=await mockObservability(page,{show_live_logs:true,record_history:true});await page.goto(livePrefix+'/observability/');
  await expect(page.locator('.observability-footer')).toBeVisible();
  await page.locator('.sidebar-bottom').getByRole('link',{name:'Settings',exact:true}).click();
  await page.getByRole('navigation',{name:'Settings sections',exact:true}).getByRole('link',{name:'Logs & progress',exact:true}).click();
  const preferences=page.getByRole('region',{name:'Logging preferences',exact:true});
  await expect(preferences.getByRole('checkbox',{name:'Show live log viewer',exact:true})).toBeChecked();
  await expect(preferences.getByRole('checkbox',{name:'Save log history on this computer',exact:true})).toBeChecked();
  await expect(preferences.getByRole('button',{name:'Save logging preferences',exact:true})).toBeDisabled();
  expect(heart.control.writes).toEqual([]);
});

test('fatal closed live stream has an explicit retry that opens a fresh connection',async({page})=>{
  await mockObservability(page);await page.goto(livePrefix+'/observability/');
  await expect.poll(async()=>(await sourceState(page)).length).toBe(1);
  await closeLogSocket(page,1008);
  await expect(page.getByRole('status').filter({hasText:'Live connection stopped.'})).toBeVisible();
  await page.getByRole('button',{name:'Reconnect live',exact:true}).click();
  await expect.poll(async()=>(await sourceState(page)).length).toBe(2);
  expect((await sourceState(page))[0].closed).toBe(true);
  await expect(page.getByRole('status').filter({hasText:'Live updates connected.'})).toBeVisible();
});

test('logging settings save only after acknowledgement and keep history independent of the viewer',async({page})=>{
  const heart=await mockObservability(page);await page.goto(livePrefix+'/settings/#observability-settings');
  const preferences=page.getByRole('region',{name:'Logging preferences',exact:true});
  const viewer=preferences.getByRole('checkbox',{name:'Show live log viewer',exact:true});
  await expect(viewer).toBeEnabled();await expect(viewer).not.toBeChecked();
  await expect(preferences.getByRole('checkbox',{name:'Save log history on this computer',exact:true})).toBeChecked();
  await viewer.check();expect(heart.control.writes).toEqual([]);
  let release!:()=>void;heart.control.gate=new Promise(resolve=>{release=resolve;});
  await preferences.getByRole('button',{name:'Save logging preferences',exact:true}).click();
  await expect.poll(()=>heart.control.writes.length).toBe(1);await expect(page.locator('.observability-footer')).toHaveCount(0);
  release();await expect(page.locator('.observability-footer')).toBeVisible();await expect.poll(()=>activeModes(page)).toEqual(['operations']);
  expect(heart.control.settings).toEqual({show_live_logs:true,record_history:true});
  await page.locator('.observability-footer').getByRole('button',{name:'Expand live log drawer',exact:true}).click();await expect.poll(()=>activeModes(page)).toEqual(['logs']);
  await viewer.uncheck();await preferences.getByRole('button',{name:'Save logging preferences',exact:true}).click();
  await expect(page.locator('.observability-footer')).toHaveCount(0);await expect.poll(()=>activeModes(page)).toEqual([]);
  expect(heart.control.settings.record_history).toBe(true);
});

test('Observability is available from More in Simple view without horizontal overflow',async({page})=>{
  await mockObservability(page);await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','simple'));
  await page.setViewportSize({width:320,height:900});await page.goto(livePrefix+'/voices/');
  await page.getByRole('button',{name:'More tools and settings',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'More tools & settings',exact:true});await expect(dialog.getByRole('link',{name:'Observability',exact:true})).toBeVisible();
  await dialog.getByRole('link',{name:'Observability',exact:true}).click();await expect(page.getByRole('heading',{name:'Observability',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

for(const mode of ['simple','advanced'] as const)test(`fixed log bar and right toggle remain usable on long pages in ${mode} view`,async({page})=>{
  const heart=await mockObservability(page,{show_live_logs:true,record_history:true});
  await page.addInitScript(value=>localStorage.setItem('mymio-interface-mode',value),mode);
  await page.goto(livePrefix+'/settings/');const drawer=page.locator('.observability-footer');
  await expect(drawer).toBeVisible();await expect(page.locator('.observability-top-toggle')).toBeVisible();
  await page.evaluate(()=>scrollTo(0,document.documentElement.scrollHeight));
  const collapsed=await drawer.boundingBox();expect(collapsed!.y+collapsed!.height).toBeCloseTo(982,0);
  await drawer.getByRole('button',{name:'Expand live log drawer',exact:true}).click();
  await expect(page.locator('.observability-top-toggle')).toHaveAttribute('aria-expanded','true');
  await expect.poll(()=>activeModes(page)).toEqual(['logs']);
  for(let index=0;index<15;index++)await emitLog(page,{id:100+index,timestamp:'2026-11-11T12:00:00Z',level:'info',category:'speech',event:'stage.test',message:`Visible live entry ${index}: ${'Details '.repeat(20)}`});
  await expect(drawer).toContainText('Visible live entry 14');
  const expanded=await drawer.boundingBox();expect(expanded!.height).toBeLessThanOrEqual(570);expect(expanded!.y+expanded!.height).toBeCloseTo(982,0);
  expect(await drawer.locator('.observability-footer-body').evaluate(element=>element.scrollHeight>element.clientHeight)).toBe(true);
  expect(await page.locator('.observability-drawer-space').evaluate(element=>element.getBoundingClientRect().height)).toBeCloseTo(expanded!.height,0);
  await drawer.getByRole('button',{name:'Reconnect live logs',exact:true}).focus();await page.keyboard.press('Escape');
  await expect(drawer.getByRole('button',{name:'Expand live log drawer',exact:true})).toBeFocused();
  await expect.poll(()=>activeModes(page)).toEqual(['operations']);
  expect(heart.control.writes).toEqual([]);
});

test('fixed drawer clears mobile navigation and reserves space for the final form controls',async({page})=>{
  await mockObservability(page,{show_live_logs:true,record_history:true});await page.setViewportSize({width:320,height:900});
  await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','simple'));await page.goto(livePrefix+'/settings/#observability-settings');
  const drawer=page.locator('.observability-footer'),navigation=page.getByRole('navigation',{name:'Mobile navigation',exact:true});
  await expect(drawer).toBeVisible();await expect(page.locator('.observability-top-toggle')).toBeVisible();
  await drawer.getByRole('button',{name:'Expand live log drawer',exact:true}).click();
  const bar=await drawer.boundingBox(),nav=await navigation.boundingBox();expect(bar!.y+bar!.height).toBeLessThanOrEqual(nav!.y+1);
  const save=page.getByRole('region',{name:'Logging preferences',exact:true}).getByRole('button',{name:'Refresh logging preferences',exact:true});
  await save.focus();await save.scrollIntoViewIfNeeded();
  const button=await save.boundingBox();expect(button!.y+button!.height).toBeLessThanOrEqual((await drawer.boundingBox())!.y+1);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await drawer.getByRole('button',{name:'Collapse live log drawer',exact:true}).click();
});

test('drawer open state follows navigation without storing preferences and shares the page WebSocket',async({page})=>{
  const heart=await mockObservability(page,{show_live_logs:true,record_history:true});await page.goto(livePrefix+'/voices/');
  await page.locator('.observability-top-toggle').click();
  await expect(page.locator('.observability-footer').getByRole('button',{name:'Collapse live log drawer',exact:true})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.observability-footer').getByRole('button',{name:'Expand live log drawer',exact:true})).toBeFocused();
  await page.locator('.observability-top-toggle').click();
  await expect.poll(async()=>(await sourceState(page)).filter(value=>!value.closed).length).toBe(1);
  await page.locator(livePrefix?'.sidebar-bottom':'.desktop-workspace-navigation').getByRole('link',{name:'Observability',exact:true}).click();
  await expect(page.locator('.observability-footer').getByRole('button',{name:'Collapse live log drawer',exact:true})).toBeVisible();
  await expect.poll(async()=>(await sourceState(page)).filter(value=>!value.closed).length).toBe(1);
  await page.getByRole('button',{name:'Pause live',exact:true}).click();
  expect((await sourceState(page)).filter(value=>!value.closed)).toHaveLength(1);
  await page.locator('.observability-top-toggle').click();await expect.poll(()=>activeModes(page)).toEqual(['operations']);
  expect(heart.control.writes).toEqual([]);
  expect(await page.evaluate(()=>Object.keys(localStorage).filter(key=>/log|drawer/i.test(key)))).toEqual([]);
});

test('transient WebSocket shutdown retries once with the last received log cursor',async({page})=>{
  await mockObservability(page);await page.goto(livePrefix+'/observability/');await expect.poll(async()=>(await sourceState(page)).length).toBe(1);
  await emitLog(page,{id:97,timestamp:'2026-11-11T12:00:00Z',level:'info',category:'system',event:'replay.test',message:'Cursor test'});
  await expect(page.getByRole('list',{name:'Log entries',exact:true})).toContainText('Cursor test');
  await closeLogSocket(page,1013);await expect.poll(async()=>(await sourceState(page)).length).toBe(2);
  expect((await sourceState(page))[1].url).toContain('after_id=97');
  await page.getByRole('button',{name:'Pause live',exact:true}).click();await expect.poll(async()=>(await sourceState(page)).every(value=>value.closed)).toBe(true);
});

test('reset server cursor clears stale session rows so smaller fresh IDs remain visible',async({page})=>{
  await mockObservability(page,{show_live_logs:true,record_history:true});await page.goto(livePrefix+'/voices/');
  const drawer=page.locator('.observability-footer');await drawer.getByRole('button',{name:'Expand live log drawer',exact:true}).click();
  await expect.poll(()=>activeModes(page)).toEqual(['logs']);
  await emitLog(page,{id:900,timestamp:'2026-11-11T12:00:00Z',level:'info',category:'system',event:'old.test',message:'Previous server session'});
  await expect(drawer).toContainText('Previous server session');const before=(await sourceState(page)).length;
  await emitGap(page,{reason:'cursor_ahead',latest_id:0});
  await expect.poll(async()=>(await sourceState(page)).length).toBe(before+1);await expect(drawer).not.toContainText('Previous server session');
  await emitLog(page,{id:1,timestamp:'2026-11-11T12:01:00Z',level:'info',category:'system',event:'new.test',message:'Fresh server session'});
  await expect(drawer).toContainText('Fresh server session');
});

test('active stages stay open and finished history folds into a readable operation',async({page})=>{
  const heart=await mockObservability(page);
  await page.goto(livePrefix+'/observability/');
  await expect.poll(async()=>(await sourceState(page)).some(value=>!value.closed)).toBe(true);
  const task={id:'preview',kind:'speech',label:'Speech preview',status:'running',stage:'Generating speech',progress:25,progress_basis:'steps',elapsed_seconds:3} as const;
  const row={timestamp:'2026-11-27T12:00:00Z',level:'info',category:'speech',operation_id:task.id} as const;
  const stage={...row,id:92,event:'stage_changed',message:'Generating two passages',details:{operation_label:task.label,stage:task.stage}};
  const done={...row,id:93,event:'operation_complete',message:'Audio is ready for playback.',details:{operation_label:task.label,elapsed_seconds:5}};
  await emitOperation(page,task);
  await emitLog(page,{...row,id:91,event:'operation_started',message:task.label});
  await emitLog(page,stage);
  const group=page.locator('[data-operation-id="preview"] details.observability-operation-group');
  const summary=group.locator('summary').first();
  await expect(group).toHaveAttribute('open','');
  await expect(summary).toContainText('Running');
  await expect(group.getByRole('list',{name:'Speech preview recorded stages'})).toContainText('Generating two passages');
  await emitLog(page,done);
  await expect(group).not.toHaveAttribute('open');
  await expect(summary).toContainText('Completed');
  await expect(summary).toContainText('3 entries · 5s');
  await expect(summary).toContainText('Audio is ready for playback.');
  await summary.click();
  await expect(group.locator('[data-log-id]')).toHaveText([/Started/,/Generating speech/,/Completed/]);
  heart.events.push(stage,done);
  await page.reload();
  await expect(summary).toContainText('2 entries · 5s');
  await expect(group).not.toHaveAttribute('open');
  await expect(summary).toContainText('Speech preview');
});
