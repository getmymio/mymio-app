import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {mockHeart,HEART,silentWav} from './heart-fixture';
import {parseVideoTime,videoTime,speechCuts,mergeAnalysis,newVideoDraft,sequenceProblem} from '../src/lib/studio-video';
import {rippleTranscriptCuts,transcriptCleanup} from '../src/lib/studio-transcript-cuts';

test('an older running service preserves the last recording and recovers after the tray reopens',async({page})=>{
  await mockHeart(page);
  const id='1'.repeat(32),root='/api/studio/video/sources',key='mymio:studio-video:v1:'+HEART+':library';
  const source={id,name:'Saved recording.mp4',duration:6,width:160,height:90,has_audio:true,media_url:root+'/'+id+'/media'};
  await page.addInitScript(({id,key})=>localStorage.setItem(key,JSON.stringify({items:[{id,name:'Saved recording.mp4'}],active:id})),{id,key});
  let upgraded=false;
  await page.route(HEART+root,route=>upgraded?route.fulfill({json:{sources:[source]}}):route.fulfill({status:404,json:{detail:'Not Found'}}));
  await page.route(HEART+root+'/'+id,route=>route.fulfill({json:source}));
  await page.route(HEART+source.media_url,route=>route.fulfill({contentType:'audio/wav',body:silentWav(6)}));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video');
  await expect(page.getByText('Reopen Yap! to finish updating Studio')).toBeVisible();
  await expect(page.getByText(/Quit MyMio Core/)).toBeVisible();
  await expect(page.getByLabel('Recent recordings',{exact:true})).toBeDisabled();
  expect(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)!).active,key)).toBe(id);
  upgraded=true;
  await page.getByRole('button',{name:'Check connection'}).click();
  await expect(page.getByRole('heading',{name:'Source monitor'})).toBeVisible();
  await expect(page.getByLabel('Recent recordings',{exact:true})).toHaveValue(id);
  await expect(page.getByText('Reopen Yap! to finish updating Studio')).toHaveCount(0);
});

test('edits use source times across hours, recognize silence gaps and preserve previous analysis windows',()=>{
  expect(parseVideoTime('1:02:03.125')).toBe(3723.125);
  expect(videoTime(3723.125,true)).toBe('1:02:03.125');
  expect(parseVideoTime('0:60')).toBeNaN();
  const cues=[{start:.25,end:1,text:'First'},{start:1.5,end:2,text:'phrase'},{start:12,end:14,text:'Later'}];
  expect(speechCuts(cues)).toEqual([{start:.25,end:2},{start:12,end:14}]);
  const prior=mergeAnalysis(newVideoDraft('a'.repeat(32)),{cues,suggestions:[],language:'en',start:0,end:15});
  const updated=mergeAnalysis(prior,{cues:[{start:12,end:13,text:'Corrected'}],suggestions:[],language:'en',start:10,end:20});
  expect(updated.windows).toEqual([{start:0,end:20}]);
  expect(updated.cues.map(c=>c.text)).toEqual(['First','phrase','Corrected']);
  expect(sequenceProblem([{start:.5,end:.45}],15)).toMatch(/end/);
  expect(sequenceProblem([{start:0,end:31*60}],4000)).toMatch(/30 minutes/);
});

test('speech cleanup respects analyzed windows and subtracts repeats in source time',()=>{
  const early={start:0,end:1,text:'Um yes',words:[{start:0,end:.24,text:'Um'},{start:.4,end:1,text:' yes'}]};
  const next={start:2.1,end:3,text:'Not yet.'};
  const late={start:8,end:9,text:'Hmm'};
  const candidates=transcriptCleanup([early,next,late],[{start:0,end:4},{start:7,end:10}],'en',[{start:0,end:9}],.9);
  expect(candidates.map(item=>[item.kind,item.label])).toEqual([['filler','Um'],['pause','1.1 s gap']]);
  const first={start:2,end:4,key:'first',title:'First'};
  const second={start:0,end:1,key:'second',title:'Second'};
  let sequence=0;
  expect(rippleTranscriptCuts([first,second,first],[{start:2.7,end:3.1},{start:0,end:.24}],()=>String(++sequence))).toEqual([
    {...first,end:2.7},{...first,start:3.1,key:'1'},{...second,start:.24},{...first,end:2.7},{...first,start:3.1,key:'2'},
  ]);
});

test('an episode keeps reversible transcript cuts and exports the saved speaker mix',async({page})=>{
  await mockHeart(page);
  const id='3'.repeat(32),asrId='4'.repeat(32),exportId='5'.repeat(32),cameraId='6'.repeat(32),audioId='7'.repeat(32);
  const api='/api/studio/video',routePath=api+'/sources/'+id;
  const source={id,name:'Guest review.mp4',duration:4,width:320,height:180,has_audio:true,media_url:routePath+'/media',episode_id:'8'.repeat(32),episode_duration:4,episode_tracks:[
    {source_id:cameraId,name:'Ada camera',kind:'camera',offset_seconds:0,duration:4,participant_id:'ada',has_audio:false},
    {source_id:audioId,name:'Ada microphone',kind:'audio',offset_seconds:0,duration:4,participant_id:'ada',has_audio:true},
  ]};
  let published:unknown;
  await page.route(HEART+api+'/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path===api+'/sources')return route.fulfill({json:{sources:[source]}});
    if(path===routePath)return route.fulfill({json:source});
    if(path.endsWith('/media'))return route.fulfill({contentType:'audio/wav',body:silentWav(4)});
    if(path.endsWith('/analyze'))return route.fulfill({json:{id:asrId,status:'queued'}});
    if(path.endsWith('/export')){published=route.request().postDataJSON();return route.fulfill({json:{id:exportId,status:'queued'}});}
    return route.abort();
  });
  await page.route(HEART+'/api/jobs/*',async route=>{
    const spoken=route.request().url().endsWith(asrId);
    return route.fulfill({json:{id:spoken?asrId:exportId,status:'complete',progress:100,result:spoken?
      {language:'en',start:0,end:4,suggestions:[],cues:[
        {start:.3,end:1.45,text:'We um start.',words:[{start:.3,end:.5,text:'We'},{start:.55,end:.8,text:' um'},{start:.82,end:1.45,text:' start.'}]},
        {start:2.55,end:3.1,text:'Next.'},
      ]}:{video_url:api+'/exports/'+exportId+'/video',srt_url:null,duration:3.75}}});
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video');
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(id);
  await page.getByRole('tab',{name:'Captions',exact:true}).click();
  await page.getByRole('button',{name:'Analyze speech',exact:true}).click();
  const review=page.locator('details').filter({has:page.getByText('Review pauses and filler words',{exact:true})});
  await review.locator('summary').click();
  await expect(review.getByLabel(/Filler.*um/)).toBeVisible();
  await expect(review.getByLabel(/1\.1 s gap/)).toBeVisible();
  const cutWord=page.getByRole('button',{name:'Cut words in line 1'});
  await cutWord.click();
  await review.getByLabel(/Filler.*um/).check();
  await page.getByRole('button',{name:'um',exact:true}).click();
  await page.reload();
  await expect(review.getByLabel(/Filler.*um/)).toBeChecked();
  await expect(page.getByRole('button',{name:'um',exact:true})).toHaveAttribute('aria-pressed','true');
  async function cutFiller(){
    await page.getByRole('button',{name:'um',exact:true}).click();
    await page.getByRole('button',{name:'Cut from edit',exact:true}).click();
  }
  await cutFiller();
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  const cuts=page.getByRole('list',{name:'Cuts in export order'});
  await expect(cuts.getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(cuts.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('tab',{name:'Captions',exact:true}).click();
  await cutFiller();
  await page.getByRole('tab',{name:'Tools',exact:true}).click();
  await page.getByText('Episode layout and sound',{exact:false}).click();
  await page.getByRole('button',{name:'Active speaker',exact:true}).click();
  await page.getByLabel('Ada microphone cleanup').selectOption('room');
  await page.getByText('Saved layouts',{exact:true}).click();
  await page.getByLabel('Layout name',{exact:true}).fill('Interview');
  await page.getByRole('button',{name:'Save current layout',exact:true}).click();
  await expect(page.getByText('Layout saved.',{exact:true})).toBeVisible();
  await page.reload();
  await page.getByRole('tab',{name:'Tools',exact:true}).click();
  await page.getByText('Episode layout and sound',{exact:false}).click();
  await expect(page.getByRole('button',{name:'Active speaker',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByLabel('Ada microphone cleanup')).toHaveValue('room');
  await page.getByRole('button',{name:'Original view',exact:true}).click();
  await page.getByText('Saved layouts',{exact:true}).click();
  await page.getByRole('combobox',{name:'Layout preset',exact:true}).selectOption({label:'Interview'});
  await page.getByRole('button',{name:'Apply layout',exact:true}).click();
  await expect(page.getByRole('button',{name:'Active speaker',exact:true})).toHaveAttribute('aria-pressed','true');
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await page.getByRole('button',{name:'Export MP4',exact:true}).click();
  await expect(page.getByRole('link',{name:'Download MP4',exact:true})).toBeVisible();
  expect(published).toMatchObject({ranges:[{start:0,end:.55},{start:.8,end:4}],episode:{
    layout:'speaker',mix:{[audioId]:{cleanup:'room',gain_db:0,muted:false}},
  }});
});

test('a streamer can preview, reorder, correct captions, export and restore the finished edit',async({page})=>{
  await mockHeart(page);
  const sourceId='a'.repeat(32),asrId='b'.repeat(32),exportId='c'.repeat(32);
  const root='/api/studio/video',sourceUrl=root+'/sources/'+sourceId;
  const source={id:sourceId,name:'rehearsal.mp4',duration:4,width:160,height:90,has_audio:true,media_url:sourceUrl+'/media'};
  const media=process.env.MYMIO_STUDIO_BROWSER_FIXTURE?readFileSync(process.env.MYMIO_STUDIO_BROWSER_FIXTURE):silentWav(4);
  let uploaded=false,analysisCalls=0;let exportPayload:unknown=null;
  await page.route(HEART+root+'/**',async route=>{
    const path=new URL(route.request().url()).pathname,method=route.request().method();
    if(path.endsWith('/media')){
      const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range??'');
      const first=range?Number(range[1]):0,last=range?.[2]?Math.min(media.length-1,Number(range[2])):media.length-1;
      const headers:Record<string,string>={'accept-ranges':'bytes'};if(range)headers['content-range']='bytes '+first+'-'+last+'/'+media.length;
      await route.fulfill({status:range?206:200,headers,contentType:process.env.MYMIO_STUDIO_BROWSER_FIXTURE?'video/mp4':'audio/wav',body:media.subarray(first,last+1)});return;
    }
    if(path===root+'/sources'&&method==='GET'){await route.fulfill({json:{sources:uploaded?[source]:[]}});return;}
    if(path===root+'/sources'&&method==='POST'){uploaded=true;await route.fulfill({json:source});return;}
    if(path===sourceUrl&&method==='GET'){await route.fulfill({json:source});return;}
    if(path.endsWith('/analyze')){analysisCalls++;await route.fulfill({json:{id:asrId,status:'queued'}});return;}
    if(path.endsWith('/export')){exportPayload=route.request().postDataJSON();await route.fulfill({json:{id:exportId,status:'queued'}});return;}
    await route.abort();
  });
  await page.route(HEART+'/api/jobs/*',async route=>{
    const asr=route.request().url().endsWith(asrId);
    await route.fulfill({json:{id:asr?asrId:exportId,status:'complete',progress:100,result:asr?
      {language:'en',start:0,end:4,cues:[{start:1.5,end:2,text:'Mimeo wins!'}],suggestions:[{start:1.5,end:2,title:'Last round',reason:'An excited line'}]}:
      {video_url:root+'/exports/'+exportId+'/video',srt_url:root+'/exports/'+exportId+'/captions',duration:1}}});
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video');
  await expect(page.getByRole('heading',{name:'Edit a recording'})).toBeVisible();
  await page.getByLabel('Import recording',{exact:true}).setInputFiles({name:source.name,mimeType:'video/mp4',buffer:media});
  await expect(page.getByRole('heading',{name:'Source monitor'})).toBeVisible();
  const player=page.getByLabel('Original recording');
  await expect.poll(()=>player.evaluate((e:HTMLVideoElement)=>e.readyState)).toBeGreaterThan(0);
  await page.getByText('Exact times',{exact:true}).click();
  await page.getByLabel('In point',{exact:true}).fill('0.25');
  await page.getByLabel('Out point',{exact:true}).fill('0.75');
  await page.getByRole('button',{name:'Add to edit',exact:true}).click();
  await page.getByRole('button',{name:'Trim cut 1'}).click();
  await page.getByLabel('Cut name').fill('Opening');
  await player.evaluate((e:HTMLVideoElement)=>{e.currentTime=.5;});
  await page.getByRole('button',{name:'Split at playhead'}).click();
  await expect(page.getByRole('list',{name:'Cuts in export order'}).getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await page.getByRole('tab',{name:'Captions',exact:true}).click();
  await page.getByRole('button',{name:'Analyze speech'}).click();
  await page.getByRole('button',{name:'Correct caption 1'}).click();
  await page.getByLabel('Caption text').fill('Mymio wins!');
  await page.getByRole('button',{name:'Save caption'}).click();
  await page.getByRole('button',{name:'Add transcript line 1 to edit'}).click();
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  await page.getByRole('button',{name:'Move cut 2 earlier'}).click();
  const cuts=page.getByRole('list',{name:'Cuts in export order'});
  await expect(cuts.locator('li').first()).toContainText('Mymio wins!');
  await page.getByRole('button',{name:'Preview edit'}).click();
  await expect.poll(()=>player.evaluate((e:HTMLVideoElement)=>e.currentTime)).toBeGreaterThanOrEqual(1.5);
  await expect.poll(()=>player.evaluate((e:HTMLVideoElement)=>e.paused&&e.currentTime<1.1)).toBe(true);
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await page.getByRole('radio',{name:'Vertical Short',exact:true}).check();
  await page.getByRole('radio',{name:'Fill frame',exact:true}).check();
  await page.getByRole('radio',{name:'Right side',exact:true}).check();
  await expect(player).toHaveCSS('object-fit','cover');
  await expect(player).toHaveCSS('object-position','100% 50%');
  const size=await player.boundingBox();
  expect(size!.width/size!.height).toBeCloseTo(9/16,2);
  await page.getByRole('button',{name:'Export MP4'}).click();
  await expect(page.getByRole('link',{name:'Download MP4'})).toHaveAttribute('href',new RegExp(exportId+'/video$'));
  expect(exportPayload).toEqual({ranges:[{start:1.5,end:2},{start:.25,end:.75}],format:'vertical',framing:'fill',focus:'right',captions:[{start:1.5,end:2,text:'Mymio wins!'}]});
  await page.reload();
  await expect(page.getByRole('tab',{name:'Export',exact:true})).toHaveAttribute('aria-selected','true');
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  await expect(cuts.locator('li')).toHaveCount(2);
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await expect(page.getByRole('link',{name:'Download SRT'})).toBeVisible();
  await expect(page.getByRole('radio',{name:'Right side',exact:true})).toBeChecked();
  expect(analysisCalls).toBe(1);
});

test('reopens a local recording and preserves manual cuts after missing recognition tools or a stopped render',async({page})=>{
  await mockHeart(page);
  const id='d'.repeat(32),job='e'.repeat(32),base='/api/studio/video',sourceUrl=base+'/sources/'+id;
  const source={id,name:'Saved recording.webm',duration:8,width:320,height:180,has_audio:true,media_url:sourceUrl+'/media'};
  const installId='f'.repeat(32);
  let stopped=false,downloadDone=false,analysisTries=0;const installRequests:unknown[]=[];
  await page.route(HEART+'/api/voice-import/config',route=>route.fulfill({json:{runtime:{
    python_ready:downloadDone,packages_ready:downloadDone,ready:false,models:[
      {id:'whisper-base',name:'Multilingual Whisper Base',ready:downloadDone,size_bytes:147881000},
      {id:'sherpa-diarization',name:'Speaker model',ready:false}
    ]}}}));
  await page.route(HEART+'/api/voice-import/runtime/install',route=>{installRequests.push(route.request().postDataJSON());return route.fulfill({json:{id:installId,status:'queued',progress:null}});});
  await page.route(HEART+'/api/jobs/'+installId,route=>route.fulfill({json:{id:installId,kind:'voice-import:install',status:downloadDone?'complete':'running',progress:downloadDone?100:37,message:'Downloading selected speech model.'}}));
  await page.route(HEART+base+'/**',async route=>{
    const url=new URL(route.request().url()).pathname;
    if(url===base+'/sources'){await route.fulfill({json:{sources:[source]}});return;}
    if(url===sourceUrl){await route.fulfill({json:source});return;}
    if(url.endsWith('/media')){await route.fulfill({contentType:'audio/wav',body:silentWav(8)});return;}
    if(url.endsWith('/analyze')){analysisTries++;await route.fulfill({status:409,json:{detail:{code:'studio_whisper_setup',message:'Install the local import tools with Whisper.'}}});return;}
    if(url.endsWith('/export')){await route.fulfill({json:{id:job,status:'queued',progress:0}});return;}
    if(url.endsWith('/cancel')){stopped=true;await route.fulfill({json:{id:job,status:'cancelled'}});return;}
    await route.abort();
  });
  await page.route(HEART+'/api/jobs/'+job,route=>route.fulfill({json:{id:job,status:stopped?'cancelled':'running',progress:1,message:'Encoding the edit.',eta_seconds:null}}));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video');
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(id);
  await page.getByRole('tab',{name:'Captions',exact:true}).click();
  await page.getByRole('button',{name:'Analyze speech'}).click();
  await expect(page.getByRole('complementary',{name:'Speech recognition setup'})).toBeVisible();
  await page.getByRole('button',{name:'Set up speech analysis'}).click();
  const setup=page.getByRole('dialog',{name:'Set up speech analysis'});
  await expect(setup).toContainText('Multilingual Whisper Base');
  await expect(setup).toContainText('142 MiB');
  expect(installRequests).toEqual([]);
  await setup.getByRole('button',{name:'Keep editing'}).click();
  await page.getByRole('button',{name:'Set up speech analysis'}).click();
  await setup.getByRole('button',{name:'Install speech tools'}).click();
  await expect(page.getByRole('progressbar',{name:'Speech setup progress'})).toHaveAttribute('value','37');
  expect(installRequests).toEqual([{model_ids:['whisper-base']}]);
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  await page.getByText('Exact times',{exact:true}).click();
  await page.getByLabel('In point',{exact:true}).fill('6');
  await page.getByLabel('Out point',{exact:true}).fill('3');
  await expect(page.getByRole('button',{name:'Add to edit',exact:true})).toBeDisabled();
  await page.getByLabel('Out point',{exact:true}).fill('7');
  await page.getByRole('button',{name:'Add to edit',exact:true}).click();
  downloadDone=true;
  await expect(page.getByText('Speech analysis is ready',{exact:true})).toBeVisible();
  expect(analysisTries).toBe(1);
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await page.getByRole('button',{name:'Export MP4'}).click();
  await expect(page.getByRole('progressbar',{name:'Task progress'})).toHaveAttribute('value','1');
  await page.getByRole('button',{name:'Stop task'}).click();
  await expect(page.getByRole('button',{name:'Export MP4'})).toBeEnabled();
  expect(stopped).toBe(true);
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  await expect(page.getByRole('list',{name:'Cuts in export order'}).getByRole('listitem')).toHaveCount(1);
});
