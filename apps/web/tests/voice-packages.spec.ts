import {test,expect,type Page} from '@playwright/test';
import type {Job} from '../src/lib/api';
import {packageProblem,saveVoicePackage} from '../src/lib/voice-packages';
import {HEART,mockHeart} from './heart-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
const zip=Buffer.from('PK\x03\x04mymio-voice-package-fixture');
const profile=(id:string,name:string)=>({id,name,reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
const job=(status='complete',progress:number|null=100,extra:Record<string,unknown>={}):Job=>({id:'package-1',kind:'voice_package_export',status,progress,message:status==='complete'?'Your voice ZIP is ready.':status==='failed'?'The ZIP is damaged. Export it again from My Voices and try the new file.':'Copying your WAV recordings.',eta_seconds:status==='running'?2:null,result:status==='complete'?{filename:'mymio-voices.zip',download_url:'/api/voice-packages/exports/package-1',profile_count:1,reference_count:1,warnings:[]}:null,...extra});
const dialog=(page:Page)=>page.getByRole('dialog',{name:'Import / export voices',exact:true});

async function setup(page:Page,picker:'normal'|'cancel'|'save-fail'|'unavailable'='normal'){
  const heart=await mockHeart(page);heart.profiles.push(profile('voice-one','Polish storyteller'),profile('voice-two','Calm narrator'));
  const requests:{path:string;body:Record<string,unknown>|string}[]=[],state={polls:0,exportStatus:'complete',importStatus:'complete',downloadStatus:200,importLost:false,firstSaveFails:false};
  let exportJob=job(),importJob=job('complete',100,{kind:'voice_package_import',message:'1 voice and 1 recording imported.',result:{profile_count:1,reference_count:1,imported_profile_ids:['voice-imported'],warnings:[]}}),imported=false;
  await page.route(`${HEART}/api/voice-packages/**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname,json=(value:unknown,status=200)=>route.fulfill({headers,status,contentType:'application/json',body:JSON.stringify(value)});
    if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(path.includes('/exports/')){if(state.downloadStatus!==200){await json({detail:'This voice export expired. Create another export.'},state.downloadStatus);return;}await route.fulfill({headers:{...headers,'Content-Length':String(zip.length),'Content-Disposition':'attachment; filename="mymio-voices.zip"'},contentType:'application/zip',body:zip});return;}
    if(path.endsWith('/cancel')){requests.push({path,body:{}});exportJob=job('cancelled',null,{message:'The export was stopped. Your voices are kept.'});await json(exportJob);return;}
    if(path.endsWith('/export')){const body=request.postDataJSON();requests.push({path,body});exportJob=job(state.exportStatus,state.exportStatus==='complete'?100:0,{request_id:body.request_id});await json(exportJob,202);return;}
    if(path.endsWith('/import')){
      const multipart=request.postDataBuffer()?.toString()??'';requests.push({path,body:multipart});
      const request_id=multipart.match(/name="request_id"\r\n\r\n([a-f0-9]{32})/)?.[1];
      importJob={...importJob,status:state.importStatus,request_id,message:state.importStatus==='failed'?'The ZIP is damaged. Export it again from My Voices and try the new file.':'1 voice and 1 recording imported.'};
      if(state.importStatus==='complete'&&!imported){heart.profiles.push(profile('voice-imported','Imported Polish voice'));imported=true;}
      if(state.importLost){state.importLost=false;await route.abort('failed');return;}
      await json(importJob,202);return;
    }
    await route.fallback();
  });
  await page.route(`${HEART}/api/jobs/package-1`,async route=>{
    state.polls++;
    if(exportJob.status==='queued')exportJob=state.polls===1?job('running',55):job();
    else if(exportJob.status==='running')exportJob=job();
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(exportJob)});
  });
  await page.addInitScript(picker=>{
    const events:unknown[]=[];(window as unknown as {packageEvents:unknown[]}).packageEvents=events;
    let saves=0;
    Object.defineProperty(window,'showSaveFilePicker',{configurable:true,value:picker==='unavailable'?undefined:async()=>{
      if(picker==='cancel')throw new DOMException('Cancelled','AbortError');
      events.push('picker');return{name:picker==='save-fail'?'another-folder.zip':'my-voices-backup.zip',createWritable:async()=>{events.push('writer');return{write:async(value:Uint8Array)=>events.push({write:Array.from(value)}),close:async()=>{if(picker==='save-fail'&&saves++===0)throw new Error('The disk is full.');events.push('closed');},abort:async()=>events.push('aborted')};}};
    }});
  },picker);
  return {heart,requests,state,get exportJob(){return exportJob;},get importJob(){return importJob;},setImportWarnings(warnings:string[]){importJob={...importJob,result:{...importJob.result!,warnings}};}};
}

test('exports only chosen voices, opens the save picker before work, shows progress and commits the complete ZIP',async({page})=>{
  const fixture=await setup(page);fixture.state.exportStatus='queued';await page.goto('/voices/');
  await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();
  const modal=dialog(page);await expect(modal).toBeVisible();expect(fixture.requests).toHaveLength(0);
  await modal.getByRole('checkbox',{name:/Calm narrator/}).uncheck();await modal.getByRole('button',{name:'Choose location & export…',exact:true}).click();
  await expect(modal.getByRole('progressbar',{name:'Export progress',exact:true})).toBeVisible();
  await expect(modal.getByText('55% complete',{exact:false})).toBeVisible();
  await expect(modal.getByText('Saved my-voices-backup.zip. The ZIP includes voice JSON and WAV recordings.',{exact:true})).toBeVisible();
  expect(fixture.requests.filter(value=>value.path.endsWith('/export'))).toHaveLength(1);
  expect(fixture.requests[0].body).toMatchObject({profile_ids:['voice-one'],request_id:expect.stringMatching(/^[a-f0-9]{32}$/)});
  const events=await page.evaluate(()=>(window as unknown as {packageEvents:unknown[]}).packageEvents);
  expect(events[0]).toBe('picker');expect(events).toContain('writer');expect(events.at(-1)).toBe('closed');
  expect(events.filter(value=>value&&typeof value==='object').flatMap(value=>(value as {write:number[]}).write)).toEqual(Array.from(zip));
});

test('cancelling the save-location picker never starts an export',async({page})=>{
  const fixture=await setup(page,'cancel');await page.goto('/voices/');
  await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();await dialog(page).getByRole('button',{name:'Choose location & export…',exact:true}).click();
  await expect(dialog(page).getByText('Export was not started. Choose a save location when you are ready.',{exact:true})).toBeVisible();expect(fixture.requests).toHaveLength(0);await expect(dialog(page).getByRole('alert')).toHaveCount(0);
});

test('imports a selected ZIP, refreshes the library and explains a missing model without changing earlier voices',async({page})=>{
  const fixture=await setup(page);fixture.setImportWarnings(['This voice needs its original speech model. Open Speech models to install it before generating speech.']);await page.goto('/voices/');
  await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();const modal=dialog(page);await modal.getByRole('button',{name:'Import voices',exact:true}).click();
  await modal.getByLabel('Voice ZIP file',{exact:true}).setInputFiles({name:'polish-voice.zip',mimeType:'application/zip',buffer:zip});
  await modal.getByRole('button',{name:'Import selected ZIP',exact:true}).click();
  await expect(modal.getByText('Import complete',{exact:true})).toBeVisible();await expect(modal.getByText(/This voice needs its original speech model/)).toBeVisible();
  expect(fixture.requests[0].body).toContain('polish-voice.zip');expect(fixture.requests[0].body).toMatch(/name="request_id"\r\n\r\n[a-f0-9]{32}/);
  await modal.getByRole('button',{name:'Close voice package transfer',exact:true}).click();
  await expect(page.getByRole('article',{name:'Voice profile Imported Polish voice',exact:true})).toBeVisible();
  await expect(page.getByRole('article',{name:'Voice profile Polish storyteller',exact:true})).toBeVisible();expect(fixture.heart.profiles).toHaveLength(3);
});

test('a failed import keeps the selected ZIP and gives an actionable explanation',async({page})=>{
  const fixture=await setup(page);fixture.state.importStatus='failed';await page.goto('/voices/');await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();const modal=dialog(page);
  await modal.getByRole('button',{name:'Import voices',exact:true}).click();await modal.getByLabel('Voice ZIP file',{exact:true}).setInputFiles({name:'broken.zip',mimeType:'application/zip',buffer:zip});await modal.getByRole('button',{name:'Import selected ZIP',exact:true}).click();
  await expect(modal.getByText('The ZIP is damaged. Export it again from My Voices and try the new file.',{exact:true})).toBeVisible();await expect(modal.getByText(/broken.zip ·/)).toBeVisible();
  expect(fixture.heart.profiles).toHaveLength(2);await modal.getByRole('button',{name:'Import another ZIP',exact:true}).click();await expect(modal.getByText(/broken.zip ·/)).toHaveCount(0);
});

test('a local save failure can save the already-created ZIP again without exporting twice',async({page})=>{
  const fixture=await setup(page,'save-fail');await page.goto('/voices/');await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();const modal=dialog(page);await modal.getByRole('button',{name:'Choose location & export…',exact:true}).click();
  await expect(modal.getByRole('alert')).toContainText('The disk is full.');await expect(modal.getByRole('alert')).toContainText('choose another save location');
  await modal.getByRole('button',{name:'Save ZIP…',exact:true}).click();await expect(modal.getByText('Saved another-folder.zip. The ZIP includes voice JSON and WAV recordings.',{exact:true})).toBeVisible();expect(fixture.requests.filter(value=>value.path.endsWith('/export'))).toHaveLength(1);
});

test('an unconfirmed import retries the same request reference instead of creating a duplicate',async({page})=>{
  const fixture=await setup(page);fixture.state.importLost=true;await page.goto('/voices/');await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();const modal=dialog(page);await modal.getByRole('button',{name:'Import voices',exact:true}).click();
  await modal.getByLabel('Voice ZIP file',{exact:true}).setInputFiles({name:'polish-voice.zip',mimeType:'application/zip',buffer:zip});await modal.getByRole('button',{name:'Import selected ZIP',exact:true}).click();await expect(modal.getByRole('button',{name:'Retry the same request',exact:true})).toBeVisible();await expect(modal.getByLabel('Voice ZIP file',{exact:true})).toBeDisabled();
  await modal.getByRole('button',{name:'Retry the same request',exact:true}).click();await expect(modal.getByText('Import complete',{exact:true})).toBeVisible();
  const ids=fixture.requests.filter(value=>value.path.endsWith('/import')).map(value=>String(value.body).match(/name="request_id"\r\n\r\n([a-f0-9]{32})/)?.[1]);expect(ids).toHaveLength(2);expect(ids[0]).toBe(ids[1]);expect(fixture.heart.profiles.filter(value=>value.id==='voice-imported')).toHaveLength(1);
});

test('browser-download fallback explains its save location and never claims a confirmed local save',async({page})=>{
  await setup(page,'unavailable');await page.goto('/voices/');await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();const modal=dialog(page);
  await expect(modal).toContainText('Ask where to save each file');const downloaded=page.waitForEvent('download');await modal.getByRole('button',{name:'Choose location & export…',exact:true}).click();await downloaded;
  await expect(modal.getByText('Download started. Your browser controls the final save location; Mymio cannot confirm that the file was saved.',{exact:true})).toBeVisible();await expect(modal.getByText(/You can move this ZIP/)).toHaveCount(0);
});

test('the transfer dialog stays usable on a narrow screen and returns focus on Escape',async({page})=>{
  await setup(page);await page.setViewportSize({width:390,height:844});await page.goto('/voices/');const entry=page.getByRole('button',{name:'Import / export ZIP',exact:true});await entry.click();const modal=dialog(page);await expect(modal).toBeVisible();
  expect(await modal.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);await page.keyboard.press('Escape');await expect(modal).toHaveCount(0);await expect(entry).toBeFocused();
});

test('an unconfirmed import can recover after reload by choosing the same ZIP and retaining its request reference',async({page})=>{
  const fixture=await setup(page);fixture.state.importLost=true;await page.goto('/voices/');await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();let modal=dialog(page);
  await modal.getByRole('button',{name:'Import voices',exact:true}).click();await modal.getByLabel('Voice ZIP file',{exact:true}).setInputFiles({name:'polish-voice.zip',mimeType:'application/zip',buffer:zip});await modal.getByRole('button',{name:'Import selected ZIP',exact:true}).click();await expect(modal.getByRole('button',{name:'Retry the same request',exact:true})).toBeVisible();
  await page.reload();await page.getByRole('button',{name:'Voice package status',exact:true}).click();modal=dialog(page);await expect(modal.getByLabel('Voice ZIP file',{exact:true})).toBeEnabled();
  await modal.getByLabel('Voice ZIP file',{exact:true}).setInputFiles({name:'polish-voice.zip',mimeType:'application/zip',buffer:zip});await modal.getByRole('button',{name:'Retry the same request',exact:true}).click();await expect(modal.getByText('Import complete',{exact:true})).toBeVisible();
  const ids=fixture.requests.filter(value=>value.path.endsWith('/import')).map(value=>String(value.body).match(/name="request_id"\r\n\r\n([a-f0-9]{32})/)?.[1]);expect(ids).toHaveLength(2);expect(ids[0]).toBe(ids[1]);expect(fixture.heart.profiles.filter(value=>value.id==='voice-imported')).toHaveLength(1);
});

test('stopping an export keeps the existing library and never claims the ZIP was saved',async({page})=>{
  const fixture=await setup(page);fixture.state.exportStatus='queued';await page.goto('/voices/');await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();const modal=dialog(page);await modal.getByRole('button',{name:'Choose location & export…',exact:true}).click();
  await modal.getByRole('button',{name:'Stop transfer',exact:true}).click();await expect(modal.getByText('The export was stopped. Your voices are kept.',{exact:true})).toBeVisible();expect(fixture.heart.profiles).toHaveLength(2);await expect(modal.getByText(/You can move this ZIP/)).toHaveCount(0);
});

test('a short ZIP body never commits a file and leaves the destination unchanged',async()=>{
  const original=globalThis.fetch;let closed=false,aborted=false;
  globalThis.fetch=async()=>new Response(new Uint8Array([80,75]),{headers:{'Content-Length':'10'}});
  try{
    await expect(saveVoicePackage(job(),{name:'backup.zip',createWritable:async()=>({write:async()=>{},close:async()=>{closed=true;},abort:async()=>{aborted=true;}})},()=>{},new AbortController().signal)).rejects.toThrow('whole file arrived');
    expect(closed).toBe(false);expect(aborted).toBe(true);
  }finally{globalThis.fetch=original;}
});

test('browser file errors explain permission, missing-folder and disk-space recovery in human language',()=>{
  expect(packageProblem(new DOMException('createWritable access denied','NotAllowedError'))).toContain('Choose another folder');
  expect(packageProblem(new DOMException('file handle is not a valid entry','NotFoundError'))).toContain('Choose a save location again');
  expect(packageProblem(new DOMException('quota exceeded at FileSystemWritableFileStream','QuotaExceededError'))).toContain('Free some space or choose another drive');
  expect(packageProblem(new DOMException('not writable','NoModificationAllowedError'))).toContain('read-only');
});
