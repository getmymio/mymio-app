import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart,reference,silentWav} from './heart-fixture';
import {trainingReceiptKey} from '../src/lib/training-recovery';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
const audio={name:'original.wav',mimeType:'audio/wav',buffer:silentWav(2)};
function gate(){let release!:()=>void;return{promise:new Promise<void>(resolve=>{release=resolve;}),release:()=>release()};}
const imported=(id:string,name:string,request_id:string)=>({id,name,request_id,clip_count:3,duration:6,source_duration:6,alignment:'clip-transcript',clips:[1,2,3].map(index=>({id:`${id}-${index}`,name:`Clip ${index}`,duration:2,transcript:`The exact recorded words for sentence ${index}.`,url:`/api/training/datasets/${id}/clips/${id}-${index}/audio`,quality:{warnings:[],rms_dbfs:-20,peak_dbfs:-2,clipped_fraction:0}}))});
const training=(id:string,request_id:string)=>({id,kind:'training',request_id,status:'running',message:'Training the submitted voice.',progress:1,eta_seconds:null,result:null});
async function fixture(page:Page){
  const heart=await mockHeart(page),datasets:ReturnType<typeof imported>[]=[],jobs:Array<ReturnType<typeof training>>=[];
  const control={importGate:null as ReturnType<typeof gate>|null,trainingGate:null as ReturnType<typeof gate>|null,importCommitBefore:false,trainingCommitBefore:false,importCommitAfter:true,trainingCommitAfter:true,jobsGate:null as ReturnType<typeof gate>|null,datasetsGate:null as ReturnType<typeof gate>|null,datasetGateFirstOnly:false,jobsError:false};
  const importPosts:string[]=[],trainingPosts:Array<Record<string,unknown>>=[],receiptSeen:Array<{id:string;kind:string}>=[];let jobGets=0,datasetGets=0,datasetResponses=0;
  await page.route(`${HEART}/api/health`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify({status:'ok',engine_available:true,training_available:true,device:'cuda'})}));
  await page.route(`${HEART}/api/references`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify([1,2,3].map(index=>({...reference,id:`saved-${index}`,name:`Saved clip ${index}`,transcript:`A different sentence for saved clip ${index}.`})))}));
  await page.route(`${HEART}/api/jobs`,async route=>{jobGets++;if(control.jobsGate)await control.jobsGate.promise;if(control.jobsError){await route.fulfill({status:503,headers,contentType:'application/json',body:JSON.stringify({detail:'Training status is temporarily unavailable.'})}).catch(()=>{});return;}await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(jobs)}).catch(()=>{});});
  await page.route(`${HEART}/api/training/datasets`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(route.request().method()==='GET'){datasetGets++;const snapshot=JSON.stringify(datasets);if(control.datasetsGate&&(!control.datasetGateFirstOnly||datasetGets===1))await control.datasetsGate.promise;await route.fulfill({headers,contentType:'application/json',body:snapshot}).catch(()=>{});datasetResponses++;return;}
    const body=route.request().postDataBuffer()!.toString('utf8');importPosts.push(body);const request_id=body.match(/name="request_id"\r\n\r\n([a-f0-9]{32})/)![1],name=body.match(/name="name"\r\n\r\n([^\r]+)/)![1];
    const receipt=await page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)!),trainingReceiptKey('import'));expect(receipt.request_id).toBe(request_id);expect(receipt.payload.name).toBe(name);receiptSeen.push({id:request_id,kind:'import'});
    const result=imported(`import-${importPosts.length}`,name,request_id),waiting=control.importGate;
    if(control.importCommitBefore)datasets.push(result);if(waiting)await waiting.promise;
    if(control.importCommitAfter&&!datasets.some(item=>item.request_id===request_id))datasets.push(result);
    await route.fulfill({status:201,headers,contentType:'application/json',body:JSON.stringify(result)}).catch(()=>{});
  });
  await page.route(`${HEART}/api/training/preflight`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify({ready:true,clip_count:3,distinct_transcripts:3,duration_seconds:6,duplicate_transcripts:0,language_ids:['pl'],unknown_language_count:0,issues:[]})}));
  await page.route(`${HEART}/api/training`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const body=route.request().postDataJSON() as Record<string,unknown>;trainingPosts.push(body);const request_id=body.request_id as string;
    const receipt=await page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)!),trainingReceiptKey('training'));expect(receipt.request_id).toBe(request_id);expect(receipt.payload.name).toBe(body.name);receiptSeen.push({id:request_id,kind:'training'});
    const result=training(`training-${trainingPosts.length}`,request_id),waiting=control.trainingGate;
    if(control.trainingCommitBefore)jobs.push(result);if(waiting)await waiting.promise;
    if(control.trainingCommitAfter&&!jobs.some(item=>item.request_id===request_id))jobs.push(result);
    await route.fulfill({status:202,headers,contentType:'application/json',body:JSON.stringify(result)}).catch(()=>{});
  });
  return{heart,control,datasets,jobs,importPosts,trainingPosts,receiptSeen,get jobGets(){return jobGets;},get datasetGets(){return datasetGets;},get datasetResponses(){return datasetResponses;}};
}
async function importForm(page:Page,name='Original import'){
  if(!await page.locator('.training-aligned-route').evaluate(element=>(element as HTMLDetailsElement).open))await page.locator('.training-aligned-route>summary').click();
  await page.getByLabel('Training transcript format',{exact:true}).selectOption('clip');
  await page.getByLabel('Training recording name',{exact:true}).fill(name);
  await page.getByLabel('Training WAV file',{exact:true}).setInputFiles(audio);
  await page.getByLabel('Exact training clip transcript',{exact:true}).fill('The exact original recorded words.');
}
async function setup(page:Page){
  for(const name of ['Saved clip 1','Saved clip 2','Saved clip 3'])await page.locator('.training-reference').filter({hasText:name}).getByRole('checkbox').check();
  await page.getByRole('button',{name:'Continue to setup',exact:true}).click();
  await page.getByRole('button',{name:'Check dataset',exact:true}).click();
  await expect(page.getByText('Dataset check complete',{exact:true})).toBeVisible();
}

test('explains missing setup values and lets epoch input remain empty until corrected',async({page})=>{
  await fixture(page);await page.goto('/training/');
  await expect(page.locator('#training-continue-reasons')).toContainText('Choose 3 more transcribed clips');
  await setup(page);await page.getByLabel('Adapter name',{exact:true}).fill('');
  const epochs=page.getByRole('spinbutton',{name:'Training epochs',exact:true});await epochs.fill('');
  await expect(epochs).toHaveValue('');await expect(epochs).toHaveAttribute('aria-invalid','true');
  await expect(page.locator('#training-start-reasons')).toContainText('Give the new voice model a name');
  await expect(page.locator('#training-start-reasons')).toContainText('whole number of epochs');
  await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeDisabled();
  await page.getByLabel('Adapter name',{exact:true}).fill('My named voice');await epochs.fill('2');
  await page.getByRole('button',{name:'Check dataset',exact:true}).click();
  await expect(page.getByText('Dataset check complete',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeEnabled();
});

test('locks submitted import fields and preserves newer input when a stopped request is later confirmed',async({page})=>{
  const state=await fixture(page),wait=gate();state.control.importGate=wait;state.datasets.push(imported('unrelated','Original import','f'.repeat(32)));
  try{
    await page.setViewportSize({width:320,height:900});await page.goto('/training/');await importForm(page);
    await page.getByRole('button',{name:'Import training recording',exact:true}).click();await expect.poll(()=>state.importPosts.length).toBe(1);
    await expect(page.getByLabel('Training recording name',{exact:true})).toBeDisabled();await expect(page.getByLabel('Training WAV file',{exact:true})).toBeDisabled();
    await page.getByRole('button',{name:'Stop waiting for import',exact:true}).click();
    await page.getByLabel('Training recording name',{exact:true}).fill('My newer import draft');await page.getByLabel('Exact training clip transcript',{exact:true}).fill('These are my newer words.');
    await page.getByRole('button',{name:'Check saved imports',exact:true}).click();
    await expect(page.getByRole('button',{name:'Retry same import',exact:true})).toBeVisible();
    await expect(page.getByTestId('training-dataset-unrelated').getByRole('checkbox')).not.toBeChecked();
    wait.release();await expect.poll(()=>state.datasets.length).toBe(2);
    await expect(page.getByLabel('Training recording name',{exact:true})).toHaveValue('My newer import draft');
    await page.getByRole('button',{name:'Check saved imports',exact:true}).click();
    await expect(page.getByTestId('training-dataset-import-1').getByRole('checkbox')).toBeChecked();
    await expect(page.getByLabel('Exact training clip transcript',{exact:true})).toHaveValue('These are my newer words.');
    await expect(page.getByLabel('Training recording name',{exact:true})).toHaveValue('My newer import draft');
    expect(state.importPosts).toHaveLength(1);expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1)).toBe(false);
  }finally{wait.release();}
});

test('restores an uncertain import receipt and checks its committed result without reselecting files',async({page})=>{
  const state=await fixture(page),wait=gate();state.control.importGate=wait;state.control.importCommitBefore=true;
  try{
    await page.goto('/training/');await importForm(page);await page.getByRole('button',{name:'Import training recording',exact:true}).click();await expect.poll(()=>state.importPosts.length).toBe(1);
    await page.getByRole('button',{name:'Stop waiting for import',exact:true}).click();
    page.on('dialog',dialog=>dialog.accept());await page.reload();
    await expect(page.getByRole('region',{name:'Pending training import',exact:true})).toBeVisible();
    expect(await page.getByLabel('Training WAV file',{exact:true}).evaluate(element=>(element as HTMLInputElement).files?.length)).toBe(0);
    expect(state.importPosts).toHaveLength(1);
    await page.getByRole('button',{name:'Check saved imports',exact:true}).click();
    await expect(page.getByTestId('training-dataset-import-1').getByRole('checkbox')).toBeChecked();
    await expect(page.getByRole('region',{name:'Pending training import',exact:true})).toHaveCount(0);expect(state.importPosts).toHaveLength(1);
  }finally{wait.release();}
});

test('requires original file reselect before explicitly retrying a restored import with the same token',async({page})=>{
  const state=await fixture(page),wait=gate();state.control.importGate=wait;state.control.importCommitAfter=false;
  try{
    await page.goto('/training/');await importForm(page);await page.getByRole('button',{name:'Import training recording',exact:true}).click();await expect.poll(()=>state.importPosts.length).toBe(1);
    await page.getByRole('button',{name:'Stop waiting for import',exact:true}).click();wait.release();state.control.importGate=null;
    page.on('dialog',dialog=>dialog.accept());await page.reload();await page.getByRole('button',{name:'Check saved imports',exact:true}).click();
    await expect(page.getByRole('button',{name:'Retry same import',exact:true})).toBeDisabled();await expect(page.getByText(/Reselect the original WAV “original.wav”/)).toBeVisible();
    await page.getByLabel('Training WAV file',{exact:true}).setInputFiles(audio);await expect(page.getByRole('button',{name:'Retry same import',exact:true})).toBeEnabled();
    state.control.importCommitAfter=true;await page.getByRole('button',{name:'Retry same import',exact:true}).click();
    await expect(page.getByTestId('training-dataset-import-2').getByRole('checkbox')).toBeChecked();
    expect(state.importPosts).toHaveLength(2);expect(state.receiptSeen[1].id).toBe(state.receiptSeen[0].id);
  }finally{wait.release();}
});

test('bounds training-start waiting and retries only the original snapshot after explicit token reconciliation',async({page})=>{
  await page.clock.install();const state=await fixture(page),wait=gate();state.control.trainingGate=wait;state.control.trainingCommitAfter=false;state.jobs.push({...training('unrelated','f'.repeat(32)),status:'complete'});
  try{
    await page.goto('/training/');await setup(page);await page.getByLabel('Adapter name',{exact:true}).fill('Submitted voice');
    await page.getByRole('button',{name:'Start training',exact:true}).click();await expect.poll(()=>state.trainingPosts.length).toBe(1);
    await page.clock.fastForward(31000);
    await expect(page.getByRole('region',{name:'Pending training request',exact:true})).toBeVisible();await expect(page.locator('main').getByRole('alert')).toContainText('did not confirm this request in time');
    wait.release();state.control.trainingGate=null;
    await page.getByLabel('Adapter name',{exact:true}).fill('Newer setup draft');
    await page.getByRole('button',{name:'Check saved training',exact:true}).click();await expect(page.getByRole('button',{name:'Retry same training request',exact:true})).toBeEnabled();
    expect(state.trainingPosts).toHaveLength(1);state.control.trainingCommitAfter=true;
    await page.getByRole('button',{name:'Retry same training request',exact:true}).click();await expect(page.locator('.job-progress.running').filter({hasText:'Training the submitted voice.'})).toBeVisible();
    expect(state.trainingPosts).toHaveLength(2);expect(state.trainingPosts[1]).toEqual(state.trainingPosts[0]);
    expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('mymio-training-setup-v1')!).name)).toBe('Newer setup draft');
  }finally{wait.release();}
});

test('surfaces job status failure separately from healthy Heart and retries without losing setup',async({page})=>{
  const state=await fixture(page);state.control.jobsError=true;await page.goto('/training/');
  await expect(page.getByRole('heading',{name:'Fine-tuning',exact:true})).toBeVisible();await expect(page.locator('main').getByRole('alert')).toContainText('Last loaded training and download statuses are kept');
  await setup(page);await page.getByLabel('Adapter name',{exact:true}).fill('Retained setup');await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeDisabled();
  state.control.jobsError=false;await page.getByRole('button',{name:'Retry training status',exact:true}).click();
  await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeEnabled();await expect(page.getByLabel('Adapter name',{exact:true})).toHaveValue('Retained setup');expect(state.trainingPosts).toHaveLength(0);
});

test('times out a stalled dataset list while keeping the import form and offering retry',async({page})=>{
  await page.clock.install();const state=await fixture(page),wait=gate();state.control.datasetsGate=wait;
  try{
    await page.goto('/training/');await importForm(page,'My retained import');await page.clock.fastForward(9000);
    await expect(page.locator('main').getByRole('alert')).toContainText('Loading training datasets timed out');
    await expect(page.getByRole('button',{name:'Retry loading datasets',exact:true})).toBeEnabled();
    wait.release();state.control.datasetsGate=null;await page.getByRole('button',{name:'Retry loading datasets',exact:true}).click();
    await expect(page.getByRole('button',{name:'Retry loading datasets',exact:true})).toHaveCount(0);await expect(page.getByLabel('Training recording name',{exact:true})).toHaveValue('My retained import');expect(state.importPosts).toHaveLength(0);
  }finally{wait.release();}
});

test('bounds and coalesces stalled job polling before an explicit status retry',async({page})=>{
  await page.clock.install();const state=await fixture(page),wait=gate();state.control.jobsGate=wait;
  try{
    await page.goto('/training/');await expect(page.getByRole('heading',{name:'Fine-tuning',exact:true})).toBeVisible();await expect.poll(()=>state.jobGets).toBe(1);
    await page.clock.fastForward(9000);
    await expect(page.locator('main').getByRole('alert')).toContainText('Training and download status timed out');
    expect(state.jobGets).toBe(1);await expect(page.getByRole('button',{name:'Retry training status',exact:true})).toBeEnabled();
    wait.release();state.control.jobsGate=null;await page.getByRole('button',{name:'Retry training status',exact:true}).click();
    await expect(page.getByRole('button',{name:'Retry training status',exact:true})).toHaveCount(0);expect(state.jobGets).toBe(2);expect(state.trainingPosts).toHaveLength(0);
  }finally{wait.release();}
});

test('keeps a newly acknowledged dataset when an earlier list response arrives late',async({page})=>{
  const state=await fixture(page),wait=gate();state.control.datasetsGate=wait;state.control.datasetGateFirstOnly=true;
  try{
    await page.goto('/training/');await importForm(page);await page.getByRole('button',{name:'Import training recording',exact:true}).click();
    await expect(page.getByTestId('training-dataset-import-1').getByRole('checkbox')).toBeChecked();await expect.poll(()=>state.datasetGets).toBe(2);
    wait.release();await expect.poll(()=>state.datasetResponses).toBe(2);
    await expect(page.getByTestId('training-dataset-import-1').getByRole('checkbox')).toBeChecked();expect(state.importPosts).toHaveLength(1);
  }finally{wait.release();}
});

test('can stop tracking a checked lost-file import only after explicit confirmation without submitting anything',async({page})=>{
  const state=await fixture(page),key=trainingReceiptKey('import'),request_id='b'.repeat(32),posts:string[]=[];
  page.on('request',request=>{if(request.method()==='POST')posts.push(request.url());});
  await page.addInitScript(({key,request_id})=>{
    sessionStorage.setItem(key,JSON.stringify({version:1,request_id,created_at:Date.now(),payload:{name:'Lost original import',mode:'clip',transcript:'The original words.',file:{name:'lost-original.wav',size:100,type:'audio/wav',last_modified:100},manifest:null}}));
    localStorage.setItem('mymio-training-setup-v1',JSON.stringify({datasetName:'Lost original import',datasetMode:'clip',datasetTranscript:'The original words.'}));
  },{key,request_id});
  await page.goto('/training/');const pending=page.getByRole('region',{name:'Pending training import',exact:true});
  await expect(pending.getByRole('button',{name:'Start a different import',exact:true})).toHaveCount(0);
  await pending.getByRole('button',{name:'Check saved imports',exact:true}).click();
  await expect(pending.getByRole('button',{name:'Retry same import',exact:true})).toBeDisabled();
  const different=pending.getByRole('button',{name:'Start a different import',exact:true});await different.click();
  const confirm=pending.getByRole('group',{name:'Confirm starting a different import',exact:true});
  await expect(confirm).toContainText('earlier import may still finish');
  await expect(confirm.getByRole('button',{name:'Keep tracking previous import',exact:true})).toBeFocused();
  await confirm.getByRole('button',{name:'Keep tracking previous import',exact:true}).click();
  await expect(different).toBeFocused();await expect(pending).toBeVisible();
  expect(await page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)!).request_id,key)).toBe(request_id);
  await different.click();await confirm.getByRole('button',{name:'Stop tracking and continue',exact:true}).click();
  await expect(pending).toHaveCount(0);await expect(page.getByText(/Stopped tracking “Lost original import”/)).toBeVisible();
  expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).toBeNull();
  expect(await page.evaluate(key=>JSON.parse(sessionStorage.getItem(`${key}:previous`)!).request_id,key)).toBe(request_id);
  await importForm(page,'A different import');await expect(page.getByRole('button',{name:'Import training recording',exact:true})).toBeEnabled();
  expect(posts).toHaveLength(0);expect(state.importPosts).toHaveLength(0);expect(state.trainingPosts).toHaveLength(0);
});
