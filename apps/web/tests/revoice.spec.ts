import {readFile} from 'node:fs/promises';
import {expect,test,type Page,type Route} from '@playwright/test';
import {silentWav} from './heart-fixture';

const app='/live/revoice/index.html';
const root='/api/revoice';
const source={id:'original',kind:'audio',url:`${root}/projects/clip/artifacts/original`,label:'Original audio',stage:'Extract audio'};
const output={id:'dubbed',kind:'video',url:`${root}/projects/clip/artifacts/dubbed`,label:'Dubbed video',stage:'Create the dub'};
const cue={id:'cue-a',start:.5,end:2.4,speaker:'speaker-a',source_text:'Witajcie wszyscy.',target_text:''};
const matchingVoice={id:'voice-a',name:'Saved host'};
const base={id:'clip',name:'Opening excerpt',start:0,end:22.3,target_language:'en',cleanup:'standard',artifacts:[source],cues:[],speakers:[]};

async function mockRevoice(page: Page, lipSync=false, canSaveVoice=false){
  const posts:Array<{path:string;body:unknown}> = [];
  const result={...base,status:'running',stage:'Separating dialogue',progress:32};
  let current:Record<string, unknown>=result;
  let history:unknown[]=[];
  const voices=[matchingVoice];
  const review=(extra:Record<string, unknown>={})=>{
    current={...base,status:'ready',stage:'Review the dialogue',progress:100,cues:[cue],speakers:[{id:'speaker-a',label:'Speaker 1',profile_id:null,sample_artifact:source.id,sample_text:cue.source_text,can_save_voice:canSaveVoice,sample_duration:4}],translation:'manual',...extra};
  };
  const complete=(extra:Record<string, unknown>={})=>{
    current={...base,status:'complete',stage:'Dub complete',progress:100,artifacts:[source,output],...extra};
    history=[current];
  };
  const draft=(unresolved:boolean)=>{
    review();
    current={...current,cues:unresolved ? [cue,{...cue,id:'cue-b',start:3,end:4,source_text:'Drugi fragment.'}] : [cue],
      status:'complete',stage:'Draft ready for review',draft_review_required:true,
      unresolved_cues:Number(unresolved),draft_warnings:unresolved ? [{cue_id:cue.id,message:'Speaker or reference needs review.'}] : [],
      artifacts:[source,output]};
  };
  await page.route('**/api/profiles',route=>route.fulfill({json:voices}));
  await page.route('**/api/checkpoints',route=>route.fulfill({json:[{id:'fish-drama3',name:'Fish Audio Drama 3',status:'ready'},{id:'offline',name:'Offline engine',status:'downloadable'}]}));
  await page.route('**/api/revoice/**',async route=>{
    const request=route.request();
    const pathname=new URL(request.url()).pathname;
    if(pathname===source.url)return route.fulfill({body:silentWav(4),contentType:'audio/wav'});
    if(pathname===output.url)return route.fulfill({status:404});
    if(request.method()==='POST'){
      expect(request.headers()['x-mymio-revoice']).toBe('1');
      const body=pathname.endsWith('/uploads') ? request.postData() : request.postDataJSON();
      posts.push({path:pathname,body});
      if(pathname===`${root}/uploads`)return route.fulfill({json:{id:'upload-a',duration:25,name:'opening.mp4'}});
      if(pathname===`${root}/projects`){history=[result];return route.fulfill({json:result,status:202});}
      if(pathname===`${root}/projects/clip/render`){
        if(body?.repair_draft)current={...current,cues:body.cues,stage:'Updated draft ready for review'};
        else complete();
        return route.fulfill({json:current,status:202});
      }
      if(pathname===`${root}/projects/clip/autodub`){draft(false);return route.fulfill({json:current,status:202});}
      if(pathname===`${root}/projects/clip/prepare`){
        current={...current,status:'running',stage:'Retrying preparation'};
        return route.fulfill({json:current,status:202});
      }
      if(pathname===`${root}/projects/clip/accept-draft`){
        current={...current,draft_review_required:false,stage:'Dub accepted'};
        return route.fulfill({json:current});
      }
      if(pathname===`${root}/projects/clip/lipsync`)return route.fulfill({json:current,status:202});
      if(pathname===`${root}/projects/clip/speakers/speaker-a/save-voice`){
        const voice={id:'saved-sample',name:'Reviewed guest',reference_id:'saved-reference',checkpoint_id:'fish-drama3'};
        voices.push(voice);
        return route.fulfill({json:voice,status:201});
      }
    }
    if(pathname===`${root}/status`)return route.fulfill({json:{media_ready:true,youtube_ready:true,cleanup_modes:['standard'],lipsync_available:lipSync,auto_lipsync_available:lipSync,max_speaker_profiles:8,languages:[{id:'en',name:'English'},{id:'pl',name:'Polish'}]}});
    if(pathname===`${root}/projects`)return route.fulfill({json:history});
    if(pathname===`${root}/projects/clip`)return route.fulfill({json:current});
    return route.fulfill({status:404,json:{detail:'Unknown fixture route'}});
  });
  return {posts,review,complete,draft};
}

test('recovers unfinished recording setup, including typed bounds and selected voices without submitting it',async({page})=>{
  const fixture=await mockRevoice(page,true);
  await page.goto(app);
  await expect(page.locator('#connection')).toContainText('ready');
  await page.getByRole('radio',{name:'From YouTube'}).check();
  await page.locator('#source-url').fill('https://youtu.be/VtySi0i0Yjw?t=34');
  await page.locator('#source-url').press('Tab');
  await page.locator('#source-end').fill('1:05');
  await page.locator('#target-language').selectOption('pl');
  await page.getByText('Processing options',{exact:true}).click();
  await page.locator('#expected-speakers').fill('3');
  await page.locator('#auto-lipsync').uncheck();
  await page.locator('#known-speakers-options summary').click();
  await page.locator('#add-speaker-profile').click();
  await page.reload();
  await expect(page.locator('#source-url')).toHaveValue('https://youtu.be/VtySi0i0Yjw?t=34');
  await expect(page.locator('#source-start')).toHaveValue('0:34');
  await expect(page.locator('#source-end')).toHaveValue('1:05');
  await expect(page.locator('#target-language')).toHaveValue('pl');
  await expect(page.locator('#expected-speakers')).toHaveValue('3');
  await expect(page.locator('#auto-lipsync')).not.toBeChecked();
  await expect(page.locator('#known-speaker-list')).toContainText('Saved host');
  await expect(page.locator('#setup-save')).toHaveText('Setup restored');
  await page.locator('#source-url').fill('https://youtu.be/VtySi0i0Yjw?t=12');
  const persisted = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('yap:revoice:v1:setup:new') ?? '{}').fields?.['source-url']);
  expect(persisted).toBe('https://youtu.be/VtySi0i0Yjw?t=12');
  await page.reload();
  await expect(page.locator('#source-start')).toHaveValue('0:12');
  await expect(page.locator('#source-end')).toHaveValue('1:05');
  expect(fixture.posts).toEqual([]);
});

test('remembers classic script edits, protects another window and clears local edits on reset',async({page,context})=>{
  const fixture=await mockRevoice(page);
  fixture.review();
  await page.goto(app+'?project=clip');
  await expect(page.getByLabel('Translated line 1')).toBeVisible();
  const other=await context.newPage();
  const second=await mockRevoice(other);
  second.review();
  await other.goto(app+'?project=clip');
  await expect(other.getByLabel('Translated line 1')).toBeVisible();
  await page.getByLabel('Saved voice for speaker 1').selectOption('voice-a');
  await page.getByLabel('Translated line 1').fill('You had me at hello.');
  await page.reload();
  await expect(page.getByLabel('Translated line 1')).toHaveValue('You had me at hello.');
  await expect(page.getByLabel('Saved voice for speaker 1')).toHaveValue('voice-a');
  await other.getByLabel('Translated line 1').fill('Private translation');
  await expect(other.locator('#draft-notice')).toContainText('Another window');
  await other.getByLabel('Translated line 1').fill('Latest private translation');
  const download=other.waitForEvent('download');
  await other.getByRole('button',{name:'Download recovery copy'}).click();
  const recovered=JSON.parse(await readFile(await (await download).path(),'utf8'));
  expect(recovered.cues[0].target_text).toBe('Latest private translation');
  await other.reload();
  await expect(other.getByLabel('Translated line 1')).toHaveValue('Latest private translation');
  await page.goto(app);
  await page.locator('#resume-project').click();
  await expect(page.getByLabel('Translated line 1')).toHaveValue('You had me at hello.');
  await page.locator('#discard-edits').click();
  await page.reload();
  await expect(page.getByLabel('Translated line 1')).toHaveValue('');
  expect(fixture.posts).toEqual([]);
  expect(second.posts).toEqual([]);
});

test('retries an unsaved dialogue draft when storage recovers before leaving',async({page})=>{
  const fixture=await mockRevoice(page);
  fixture.review();
  await page.goto(app+'?project=clip');
  const line=page.getByLabel('Translated line 1');
  await expect(line).toBeVisible();
  await page.evaluate(()=>{
    const setItem=Storage.prototype.setItem;
    let failures=0;
    Storage.prototype.setItem=function(key,value){
      if(key.startsWith('yap:revoice:v1:script:')){
        if(++failures===2)Storage.prototype.setItem=setItem;
        throw new DOMException('Storage temporarily full','QuotaExceededError');
      }
      setItem.call(this,key,value);
    };
  });
  await line.fill('One more take.');
  await expect(page.locator('#script-save')).toHaveText('Dialogue not saved');
  await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
  await expect(page.locator('#script-save')).toHaveText('Dialogue saved locally');
  await expect(page.locator('#draft-notice')).toBeHidden();
  await page.reload();
  await expect(line).toHaveValue('One more take.');
  expect(fixture.posts).toEqual([]);
});

test('opens a Guest Room recording with one speaker and uses it without a browser upload',async({page})=>{
  const fixture=await mockRevoice(page);
  const id='b'.repeat(32);
  await page.route('**'+root+'/status',route=>route.fulfill({json:{media_ready:true,youtube_ready:true,cleanup_modes:['standard'],
    timeline_available:true,languages:[{id:'en',name:'English'},{id:'pl',name:'Polish'}]}}));
  await page.route('**'+root+'/uploads/'+id,route=>route.fulfill({json:{id,name:'Ada.wav',duration:25,has_video:false,
    origin:'guest_recording',expected_speakers:1}}));
  await page.goto(app+'?upload='+id);
  await expect(page.getByRole('radio',{name:'Guest Room recording'})).toBeChecked();
  await expect(page.getByLabel('Expected speakers')).toHaveValue('1');
  await page.getByLabel('Original language').selectOption('pl');
  await page.getByRole('button',{name:'Use whole guest recording'}).click();
  await page.getByRole('button',{name:'Prepare audio editor'}).click();
  await expect(page).toHaveURL(/\?project=clip$/);
  expect(fixture.posts).toEqual([{path:root+'/projects',body:{start:0,end:25,source_language:'pl',target_language:'en',
    cleanup:'standard',editor_workflow:true,expected_speakers:1,upload_id:id,automatic_draft:false}}]);
});

test('previews a stage while processing and creates a dub after a speaker and translation are reviewed',async({page})=>{
  const mock=await mockRevoice(page);
  await page.goto(app);
  await expect(page.getByRole('status').getByText('Local workspace ready')).toBeVisible();
  await page.getByLabel('Video or audio file',{exact:true}).setInputFiles({name:'opening.mp4',mimeType:'video/mp4',buffer:Buffer.from('Fixture')});
  await page.getByLabel('Excerpt end').fill('22.3');
  await page.getByLabel('Original language').selectOption('pl');
  await page.getByRole('button',{name:'Start draft dub'}).click();
  await expect(page.getByText('Separating dialogue',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Preview Original audio'}).click();
  await expect(page.getByLabel('Stage audio preview')).toBeVisible();
  expect(mock.posts[0].body).toContain('filename="opening.mp4"');
  expect(mock.posts[1].body).toMatchObject({upload_id:'upload-a',start:0,end:22.3,source_language:'pl',target_language:'en',cleanup:'standard'});

  const stagePreview=page.getByRole('button',{name:'Preview Original audio'});
  await stagePreview.focus();
  mock.review({artifacts:[source,{...source,id:'prepared',label:'Prepared dialogue',url:root+'/projects/clip/artifacts/prepared'}]});
  await expect(page.getByRole('heading',{name:'Review the dialogue'})).toBeVisible();
  await expect(stagePreview).toBeFocused();
  await expect(page.getByRole('button',{name:'Create dubbed video'})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Listen to sample for speaker 1'})).toBeVisible();
  await page.getByLabel('Name for speaker 1').fill('Host');
  await page.getByLabel('Saved voice for speaker 1').selectOption(matchingVoice.id);
  await page.getByLabel('Translated line 1').fill('Hello everyone.');
  await page.getByRole('button',{name:'Create dubbed video'}).click();
  await expect(page.getByText('Dub complete',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Preview Dubbed video'})).toBeVisible();
  expect(mock.posts[2].body).toEqual({cues:[{...cue,target_text:'Hello everyone.'}],speakers:[{id:'speaker-a',label:'Host',profile_id:'voice-a'}],audio_mode:'speech'});
  await page.getByRole('button',{name:'New project',exact:true}).click();
  await expect(page.getByLabel('Excerpt end')).toHaveValue('22.3');
  await page.getByRole('link',{name:'Resume last project'}).click();
  await expect(page).toHaveURL(/\?project=clip$/);
  await expect(page.getByText('Dub complete',{exact:true})).toBeVisible();
  expect(mock.posts).toHaveLength(3);
});

test('offers retry when project history cannot open a saved excerpt',async({page})=>{
  await mockRevoice(page);
  let reads=0;
  await page.route('**/api/revoice/projects/clip',route=>{
    if (++reads===1)return route.fulfill({status:503,json:{detail:'The local service is starting.'}});
    return route.fulfill({json:{...base,status:'ready',stage:'Review the dialogue',progress:100,cues:[cue]}});
  });
  await page.goto(app+'?project=clip');
  await expect(page.getByText('Could not open this project. The local service is starting.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Stop processing'})).toBeHidden();
  await page.getByRole('button',{name:'Retry project status'}).click();
  await expect(page.getByRole('heading',{name:'Opening excerpt'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Review the dialogue'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Retry project status'})).toBeHidden();
  await expect(page.getByLabel('Project history')).toHaveValue('clip');
});

test('keeps stop pending until an excerpt finishes stopping',async({page})=>{
  const mock=await mockRevoice(page);
  let stopped=false;
  let stopPosts=0;
  await page.route('**/api/revoice/projects/clip',route=>route.fulfill({json:{
    ...base,status:stopped?'cancelled':'running',stage:stopped?'Stopped':'Preparing audio',
    progress:42,error:stopped?'Stopped. Completed files are saved.':null,
  }}));
  await page.route('**/api/revoice/projects/clip/cancel',route=>{
    expect(route.request().method()).toBe('POST');
    stopPosts++;
    return route.fulfill({json:{stopping:true}});
  });
  await page.goto(app+'?project=clip');
  await page.getByRole('button',{name:'Stop processing'}).click();
  await expect(page.getByRole('button',{name:'Stopping…',exact:true})).toBeDisabled();
  await expect(page.getByText('Completed stages stay available while processing stops.')).toBeVisible();
  expect(stopPosts).toBe(1);
  stopped=true;
  await expect(page.getByText('Stopped. Completed files are saved.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Stopping…',exact:true})).toBeHidden();
  await expect(page.getByRole('button',{name:'Retry preparation'})).toBeVisible();
  expect(mock.posts).toEqual([]);
});

test('plays an audio-only dub and puts the current delivery files first',async({page})=>{
  const mock=await mockRevoice(page);
  const artifact=root+'/projects/clip/artifacts/';
  const audio={id:'mix-current',kind:'audio',label:'Timeline mix',stage:'Mix',url:artifact+'mix-current'};
  const earlier={...audio,id:'mix-earlier',url:artifact+'mix-earlier'};
  const subtitles={id:'subtitles-current',kind:'subtitles',label:'Translated subtitles',stage:'Dub',url:artifact+'subtitles-current'};
  mock.complete({latest_render:'current',latest_audio_mode:'mix',artifacts:[source,earlier,audio,subtitles]});
  await page.route('**'+audio.url,route=>playWaveFixture(route,silentWav(4)));
  await page.goto(app+'?project=clip');
  const delivery=page.getByRole('region',{name:'Latest dub'});
  await expect(delivery.getByRole('link',{name:'Download Timeline mix'})).toHaveAttribute('href',audio.url);
  await expect(delivery.getByRole('link',{name:'Download Translated subtitles'})).toHaveAttribute('href',subtitles.url);
  await expect(page.getByRole('list',{name:'Completed stages'}).getByText('Earlier version · Audio')).toBeVisible();
  await page.getByRole('button',{name:'Play latest dub'}).click();
  await expect(page.getByLabel('Stage audio preview')).toHaveAttribute('src',audio.url);
});

test('prefills a YouTube guest timestamp and rejects excerpts over six minutes',async({page})=>{
  const mock=await mockRevoice(page);
  await page.goto(app);
  await expect(page.getByRole('status').getByText('Local workspace ready')).toBeVisible();
  await page.getByRole('radio',{name:'From YouTube'}).check();
  const url=page.getByRole('textbox',{name:'YouTube link'});
  await url.fill('https://www.youtube.com/watch?v=VtySi0i0Yjw&t=4836s');
  await url.press('Tab');
  await expect(page.getByLabel('Excerpt start')).toHaveValue('1:20:36');
  await expect(page.getByLabel('Excerpt end')).toHaveValue('1:22:06');
  await page.getByLabel('Excerpt end').fill('1:30:00');
  await page.getByRole('button',{name:'Start draft dub'}).click();
  await expect(page.getByText('Choose a valid excerpt up to six minutes',{exact:false})).toBeVisible();
  expect(mock.posts).toEqual([]);
});

test('guides long-range input to an excerpt size that fits the project limit',async({page})=>{
  const mock=await mockRevoice(page);
  await page.goto(app);
  await page.getByRole('radio',{name:'From YouTube'}).check();
  await page.getByLabel('YouTube link').fill('https://youtu.be/VtySi0i0Yjw');
  await page.getByLabel('Processing range').selectOption('range');
  await page.getByLabel('Excerpt end').fill('4:00:00');
  await page.getByText('Processing options',{exact:true}).click();
  const size=page.getByLabel('Seconds per excerpt');
  await size.fill('30');
  await page.getByText('Processing options',{exact:true}).click();
  await page.getByRole('button',{name:'Start draft dub'}).click();
  await expect(page.getByText('For this range, use at least 60 seconds per excerpt.')).toBeVisible();
  await expect(size).toBeFocused();
  expect(mock.posts).toEqual([]);
});

test('replaces automatic YouTube timestamps while keeping an edited bound',async({page})=>{
  const mock=await mockRevoice(page);
  await page.goto(app);
  await page.getByRole('radio',{name:'From YouTube'}).check();
  const link=page.getByLabel('YouTube link');
  const start=page.getByLabel('Excerpt start');
  const end=page.getByLabel('Excerpt end');
  await link.fill('https://youtu.be/VtySi0i0Yjw#start=12.25');
  await link.press('Tab');
  await expect(start).toHaveValue('0:12.250');
  await expect(end).toHaveValue('1:42.250');
  await expect(page.getByText('Excerpt range set from the YouTube link.')).toBeVisible();
  await end.fill('2:00');
  await link.fill('https://www.youtube.com/watch?v=abcdefghijk');
  await link.press('Tab');
  await expect(start).toHaveValue('0:00');
  await expect(end).toHaveValue('2:00');
  await expect(page.locator('#source-range-origin')).toBeHidden();
  await link.fill('https://www.youtube.com/playlist?list=abcdefghijk');
  await page.getByRole('button',{name:'Start draft dub'}).click();
  await expect(page.getByText('Paste a secure YouTube link to one video.')).toBeVisible();
  await expect(link).toBeFocused();
  expect(mock.posts).toEqual([]);
});

test('uses the duration of a dropped audio file and keeps the form when tools are rechecked',async({page})=>{
  const mock=await mockRevoice(page);
  let mediaReady=false;
  await page.route('**/api/revoice/status',route=>route.fulfill({json:{
    media_ready:mediaReady,youtube_ready:true,cleanup_modes:['standard'],
    languages:[{id:'en',name:'English'},{id:'pl',name:'Polish'}],
  }}));
  await page.goto(app);
  await expect(page.getByText('Media tools unavailable',{exact:true})).toBeVisible();
  await page.getByLabel('Original language').selectOption('pl');
  const files=await page.evaluateHandle(bytes=>{
    const data=new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(bytes),character=>character.charCodeAt(0))],'guest.wav',{type:'audio/wav'}));
    return data;
  },silentWav(4).toString('base64'));
  await page.locator('.source-drop-target').dispatchEvent('drop',{dataTransfer:files});
  await expect(page.getByText('guest.wav',{exact:true})).toBeVisible();
  await expect(page.getByText('Duration 0:04.0',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Use whole file'}).click();
  await expect(page.getByLabel('Excerpt end')).toHaveValue('0:04.000');
  await expect(page.getByRole('button',{name:'Start draft dub'})).toBeDisabled();
  await page.getByText('Local tool availability',{exact:true}).click();
  mediaReady=true;
  await page.getByRole('button',{name:'Check availability'}).click();
  await expect(page.getByText('Local workspace ready',{exact:true})).toBeVisible();
  await expect(page.getByLabel('Original language')).toHaveValue('pl');
  await expect(page.getByText('guest.wav',{exact:true})).toBeVisible();
  await expect(page.getByLabel('Excerpt end')).toHaveValue('0:04.000');
  await page.getByLabel('Excerpt start').fill('0:05');
  await page.getByLabel('Excerpt end').fill('0:06');
  await page.getByRole('button',{name:'Start draft dub'}).click();
  await expect(page.getByText('Choose a start before the end of this file.')).toBeVisible();
  await expect(page.getByLabel('Excerpt start')).toBeFocused();
  expect(mock.posts).toEqual([]);
  await page.getByRole('button',{name:'Use whole file'}).click();
  await page.getByRole('button',{name:'Start draft dub'}).click();
  await expect.poll(()=>mock.posts[1]?.body).toMatchObject({source_language:'pl',start:0,end:4,upload_id:'upload-a'});
});

test('requests automatic lip-sync and sends selected known speakers',async({page})=>{
  const mock=await mockRevoice(page,true);
  await page.goto(app);
  await page.getByText('Processing options',{exact:true}).click();
  const lipSync=page.getByLabel('Lip-sync clear speaking shots automatically');
  await expect(lipSync).toBeChecked();
  await page.getByLabel('Create a draft dub automatically').uncheck();
  await expect(lipSync).toBeHidden();
  await page.getByLabel('Create a draft dub automatically').check();
  await expect(lipSync).toBeVisible();
  await page.getByText('Match known speakers',{exact:true}).click();
  await page.getByLabel('My Voices profile').selectOption(matchingVoice.id);
  await page.getByRole('button',{name:'Add known voice'}).click();
  await expect(page.getByRole('list',{name:'Known voices selected'})).toContainText(matchingVoice.name);
  await page.getByRole('radio',{name:'From YouTube'}).check();
  await page.getByLabel('YouTube link').fill('https://www.youtube.com/watch?v=VtySi0i0Yjw');
  await page.getByRole('button',{name:'Start draft dub'}).click();
  await expect.poll(()=>mock.posts[0]?.body).toMatchObject({automatic_draft:true,auto_lipsync:true,speaker_profile_ids:[matchingVoice.id]});
  mock.complete({automatic_lipsync_status:{state:'complete',applied:1,message:'Automatic lip-sync applied to one speaking shot.'}});
  await expect(page.getByText('Automatic lip-sync applied to one speaking shot.')).toBeVisible();
  await expect(page.getByLabel('Stage video preview')).toHaveAttribute('src',output.url);
});

test('plans a long video, opens a prepared excerpt and returns to the full project',async({page})=>{
  const fixture=await mockRevoice(page);
  fixture.review();
  const id='a'.repeat(32);
  const batchPath=`${root}/batches`;
  const batch={id,name:'Full source',start:0,end:180,status:'review',stage:'Review prepared excerpts',
    progress:100,prepared:1,rendered:0,artifacts:[],excerpts:[
      {id:'clip',index:1,start:0,end:90,status:'ready',cue_count:1,progress:100},
      {id:'b'.repeat(32),index:2,start:90,end:180,status:'failed',error:'The source timed out.',progress:0},
    ],
  };
  const calls:string[]=[];
  await page.route(/\/api\/revoice\/batches(?:\/[^?]*)?$/,async route=>{
    const request=route.request();
    const path=new URL(request.url()).pathname;
    if(request.method()==='POST'){
      calls.push(path);
      if(path===batchPath)expect(request.postDataJSON()).toEqual({start:0,source_language:'auto',target_language:'en',
        cleanup:'standard',youtube_url:'https://www.youtube.com/watch?v=VtySi0i0Yjw',excerpt_seconds:90});
      return route.fulfill({json:batch,status:202});
    }
    return route.fulfill({json:path===batchPath ? [] : batch});
  });
  await page.goto(app);
  await page.getByRole('radio',{name:'From YouTube'}).check();
  await page.getByRole('textbox',{name:'YouTube link'}).fill('https://www.youtube.com/watch?v=VtySi0i0Yjw');
  await page.getByLabel('Processing range').selectOption('full');
  await expect(page.getByLabel('Excerpt end')).toBeHidden();
  await page.getByLabel('Create a draft dub automatically').uncheck();
  await page.getByRole('button',{name:'Prepare long project'}).click();
  await expect(page.getByRole('heading',{name:'Full source'})).toBeVisible();
  await expect(page.getByText('The source timed out.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Resume preparation'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Export full project'})).toBeDisabled();
  expect(calls).toEqual([batchPath,`${batchPath}/${id}/prepare`]);
  await page.getByRole('link',{name:'Open excerpt 1'}).click();
  await expect(page.getByRole('heading',{name:'Opening excerpt'})).toBeVisible();
  await page.getByRole('link',{name:'Back to full project'}).click();
  await expect(page.getByRole('heading',{name:'Full source'})).toBeVisible();
});

test('opens the saved long project when its first preparation request fails',async({page})=>{
  await mockRevoice(page);
  const id='a'.repeat(32);
  const path=root+'/batches';
  const item={id,name:'Saved plan',start:0,end:180,status:'planned',stage:'Ready to prepare',progress:0,
    prepared:0,rendered:0,artifacts:[],excerpts:[{id:'b'.repeat(32),index:1,start:0,end:180,status:'planned'}]};
  let created=0;
  let started=0;
  await page.route(/\/api\/revoice\/batches(?:\/[^?]*)?$/,route=>{
    const request=route.request();
    const pathname=new URL(request.url()).pathname;
    if(request.method()==='POST'&&pathname===path){
      created++;
      return route.fulfill({json:item,status:202});
    }
    if(request.method()==='POST'&&pathname===path+'/'+id+'/prepare'){
      started++;
      if(started===1)return route.fulfill({json:{detail:'The queue is busy.'},status:429});
      item.status='running';
      item.stage='Preparing the saved plan';
      return route.fulfill({json:item,status:202});
    }
    return route.fulfill({json:pathname===path?(created?[item]:[]):item});
  });
  await page.goto(app);
  await page.getByRole('radio',{name:'From YouTube'}).check();
  await page.getByLabel('YouTube link').fill('https://www.youtube.com/watch?v=VtySi0i0Yjw');
  await page.getByLabel('Processing range').selectOption('full');
  await page.getByLabel('Create a draft dub automatically').uncheck();
  await page.getByRole('button',{name:'Prepare long project'}).click();
  await expect(page).toHaveURL(new RegExp('batch='+id));
  await expect(page.getByText('The project is saved. The queue is busy.')).toBeVisible();
  await page.getByRole('button',{name:'Prepare excerpts',exact:true}).click();
  await expect(page.getByText('Preparing the saved plan',{exact:true})).toBeVisible();
  await expect(page.getByText('The project is saved. The queue is busy.')).toBeHidden();
  expect([created,started]).toEqual([1,2]);
});

test('shows flagged draft lines and accepts only after a complete draft',async({page})=>{
  const mock=await mockRevoice(page);
  mock.draft(true);
  await page.goto(`${app}?project=clip`);
  await expect(page.getByText('Speaker or reference needs review.')).toBeVisible();
  await expect(page.getByLabel('Flagged lines only')).toBeChecked();
  await expect(page.getByLabel('Translated line 1')).toBeVisible();
  await expect(page.getByRole('button',{name:'Accept draft'})).toBeHidden();
  await page.getByRole('button',{name:'Create draft dub',exact:true}).click();
  await expect(page.getByLabel('Flagged lines only')).toBeHidden();
  await page.getByRole('button',{name:'Accept draft'}).click();
  await expect(page.getByText('Dub accepted',{exact:true})).toBeVisible();
  expect(mock.posts.map(post=>post.path)).toEqual([`${root}/projects/clip/autodub`,`${root}/projects/clip/accept-draft`]);
});

test('updates a flagged line without replacing the other draft voices or completing every translation',async({page})=>{
  const mock=await mockRevoice(page);
  mock.draft(true);
  await page.goto(`${app}?project=clip`);
  await page.getByLabel('Flagged lines only').uncheck();
  await expect(page.getByLabel('Saved voice for speaker 1')).toHaveValue('');
  await expect(page.getByLabel('Translated line 2')).toHaveValue('');
  await page.getByLabel('Translated line 1').fill('Hello everyone.');
  await page.getByRole('button',{name:'Update draft',exact:true}).click();
  await expect(page.getByText('Updated draft ready for review')).toBeVisible();
  expect(mock.posts[0]).toMatchObject({path:`${root}/projects/clip/render`,body:{repair_draft:true,
    speakers:[{id:'speaker-a',profile_id:null}],cues:[{id:'cue-a',target_text:'Hello everyone.'},{id:'cue-b',target_text:''}]}});
  await expect(page.getByText('Speaker or reference needs review.')).toBeVisible();
});

test('keeps whole-video review downloads available while final export remains unresolved',async({page})=>{
  const mock=await mockRevoice(page);
  mock.draft(true);
  const id='a'.repeat(32);
  const path=`${root}/batches/${id}`;
  await page.route(`**${path}`,route=>route.fulfill({json:{
    id,name:'Full source',start:0,end:180,status:'partial',stage:'Combined draft ready',progress:100,prepared:2,
    rendered:2,complete_dubs:1,draft_export:true,review_export:true,exportable:true,review_cues:3,verified_export:true,
    artifacts:[{id:'video',label:'Combined review draft'},{id:'review',label:'Review list'}],
    excerpts:[
      {id:'a'.repeat(32),index:1,start:0,end:90,status:'complete',rendered:true},
      {id:'clip',index:2,start:90,end:180,status:'complete',rendered:true,unresolved_cues:3},
    ],
  }}));
  await page.route(`**${path}/artifacts/review`,route=>route.fulfill({json:{excerpts:[{index:2,cues:[{
    cue_id:cue.id,start:90.5,end:92.4,source_text:cue.source_text,target_text:'Hello everyone.',message:'Speaker needs review.',
  }],processing_notes:[]}]}}));
  await page.goto(`${app}?batch=${id}`);
  await expect(page.getByRole('heading',{name:'Review draft downloads'})).toBeVisible();
  await expect(page.getByText('The full video and audio passed media verification.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Export latest dubs'})).toBeDisabled();
  await expect(page.getByRole('link',{name:'Combined review draft'})).toHaveAttribute('href',`${path}/artifacts/video`);
  await expect(page.getByRole('link',{name:'Review list'})).toHaveAttribute('href',`${path}/artifacts/review`);
  await expect(page.getByText('Draft includes original speech')).toBeVisible();
  await page.getByLabel('Excerpts needing attention only').check();
  await expect(page.getByRole('link',{name:'Open excerpt 1'})).toBeHidden();
  await expect(page.getByRole('link',{name:'Open excerpt 2'})).toBeVisible();
  await page.getByText('Watch the combined video',{exact:true}).click();
  await expect(page.getByLabel('Combined video preview')).toHaveAttribute('src',`${path}/artifacts/video`);
  await page.getByText('Review flagged dialogue',{exact:true}).click();
  await page.getByText('Excerpt 2 · 1:30.0–3:00.0 · 1 flagged line',{exact:true}).click();
  await page.getByRole('link',{name:'1:30.5 · Open line'}).click();
  await expect(page.getByLabel('Translated line 1')).toBeFocused();
  await expect(page.getByRole('link',{name:'Back to full project'})).toBeVisible();
});

test('keeps the playable draft when retrying incomplete preparation',async({page})=>{
  const mock=await mockRevoice(page);
  mock.complete({preparation_incomplete:true});
  await page.goto(`${app}?project=clip`);
  await expect(page.getByLabel('Stage video preview')).toHaveAttribute('src',output.url);
  await page.getByRole('button',{name:'Retry preparation'}).click();
  await expect(page.getByText('Retrying preparation',{exact:true})).toBeVisible();
  await expect(page.getByLabel('Stage video preview')).toHaveAttribute('src',output.url);
  expect(mock.posts.map(post=>post.path)).toEqual([`${root}/projects/clip/prepare`]);
});

test('assembles a stale full draft without retrying flagged speech',async({page})=>{
  await mockRevoice(page);
  const id='a'.repeat(32);
  const path=`${root}/batches/${id}`;
  let batch={id,name:'Full source',start:0,end:90,status:'complete',stage:'Full draft ready for review',progress:100,
    prepared:1,rendered:1,complete_dubs:0,exportable:true,export_current:false,export_revision:'saved-version',review_cues:3,
    artifacts:[{id:'video',label:'Full draft video'}],
    excerpts:[{id:'clip',index:1,start:0,end:90,status:'complete',rendered:true,unresolved_cues:3}]};
  await page.route(`**${path}`,route=>route.fulfill({json:batch}));
  await page.route(`**${path}/autodub?*`,route=>{
    expect(new URL(route.request().url()).searchParams.get('retry_existing')).toBe('false');
    batch={...batch,status:'running',stage:'Joining rendered excerpts',progress:91};
    return route.fulfill({json:batch,status:202});
  });
  await page.goto(`${app}?batch=${id}`);
  await expect(page.getByText('This preview uses an earlier version.',{exact:false})).toBeVisible();
  await page.getByRole('button',{name:'Assemble full draft'}).click();
  await expect(page.getByText('Joining rendered excerpts',{exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'Full draft video'})).toHaveAttribute('href',`${path}/artifacts/video?revision=saved-version`);
});

test('resumes a stopped flagged retry while keeping the previous full draft available',async({page})=>{
  await mockRevoice(page);
  const id='a'.repeat(32);
  const path=`${root}/batches/${id}`;
  let batch={id,name:'Full source',start:0,end:90,status:'cancelled',stage:'Stopped',progress:0,
    active_action:'autodub',retry_existing:true,prepared:0,rendered:1,complete_dubs:0,exportable:true,
    export_current:false,export_revision:'saved-version',review_cues:3,
    artifacts:[{id:'video',label:'Full draft video'}],
    excerpts:[{id:'clip',index:1,start:0,end:90,status:'complete',rendered:true,prepared:false,
      preparation_incomplete:true,unresolved_cues:3}]};
  await page.route(`**${path}`,route=>route.fulfill({json:batch}));
  await page.route(`**${path}/autodub?*`,route=>{
    expect(new URL(route.request().url()).searchParams.get('retry_existing')).toBe('true');
    batch={...batch,status:'running',stage:'Drafting excerpt 1 of 1'};
    return route.fulfill({json:batch,status:202});
  });
  await page.goto(`${app}?batch=${id}`);
  await expect(page.getByText('Preparation needs a retry',{exact:false})).toBeVisible();
  await expect(page.getByRole('button',{name:'Resume preparation'})).toBeEnabled();
  await page.getByRole('button',{name:'Retry flagged lines'}).click();
  await expect(page.getByText('Drafting excerpt 1 of 1',{exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'Full draft video'})).toHaveAttribute('href',`${path}/artifacts/video?revision=saved-version`);
});

test('starts a full-video draft with automatic lip-sync in one action',async({page})=>{
  await mockRevoice(page,true);
  const id='b'.repeat(32);
  const batchPath=`${root}/batches`;
  const calls:string[]=[];
  const progress={id,name:'Full draft',start:0,end:90,status:'running',active_action:'autodub',progress:16,
    stage:'Preparing your draft',prepared:0,rendered:0,artifacts:[],
    excerpts:[{id:'clip',index:1,start:0,end:90,status:'running',stage:'Separating audio',progress:18}]};
  await page.route(/\/api\/revoice\/batches(?:\/[^?]*)?$/,async route=>{
    const request=route.request();
    const path=new URL(request.url()).pathname;
    if(request.method()==='POST'){
      calls.push(path);
      if(path===batchPath)expect(request.postDataJSON()).toMatchObject({auto_lipsync:true,excerpt_seconds:90});
      return route.fulfill({json:progress,status:202});
    }
    return route.fulfill({json:path===batchPath ? [] : progress});
  });
  await page.goto(app);
  await page.getByRole('radio',{name:'From YouTube'}).check();
  await page.getByLabel('YouTube link').fill('https://www.youtube.com/watch?v=VtySi0i0Yjw');
  await page.getByLabel('Processing range').selectOption('full');
  await page.getByRole('button',{name:'Start draft dub'}).click();
  await expect(page.getByRole('heading',{name:'Full draft'})).toBeVisible();
  await expect(page.getByText('You can leave this page while Revoice works.',{exact:false})).toBeVisible();
  expect(calls).toEqual([batchPath,`${batchPath}/${id}/autodub`]);
});

test('sends a bounded lip-sync region for a completed dub when the worker is available',async({page})=>{
  const mock=await mockRevoice(page,true);
  mock.complete();
  await page.goto(app);
  await page.getByLabel('Project history').selectOption('clip');
  await expect(page.getByLabel('Stage video preview')).toBeVisible();
  await page.getByLabel('Stage video preview').evaluate((video: HTMLVideoElement)=>{video.currentTime=6;});
  await page.getByRole('button',{name:'Lip-sync a face'}).click();
  const dialog=page.getByRole('dialog',{name:'Lip-sync a face'});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Range start')).toHaveValue('0:06.000');
  await expect(dialog.getByLabel('Range end')).toHaveValue('0:08.000');
  await dialog.getByText('Fine-tune face box',{exact:true}).click();
  await dialog.getByLabel('Left (%)').fill('70');
  await dialog.getByRole('button',{name:'Render lip-sync'}).click();
  await expect(dialog.getByRole('alert')).toContainText('Keep the entire face box inside the image.');
  await dialog.getByLabel('Left (%)').fill('20');
  await dialog.getByLabel('Range start').fill('0:00');
  await dialog.getByLabel('Range end').fill('0:10');
  await dialog.getByRole('button',{name:'Render lip-sync'}).click();
  await expect(dialog.getByRole('alert')).toContainText('Choose a range from 0.4 to 8 seconds');
  await dialog.getByLabel('Range end').fill('0:04');
  await dialog.getByRole('button',{name:'Render lip-sync'}).click();
  await expect(dialog).not.toBeVisible();
  await expect.poll(()=>mock.posts[0]).toEqual({path:`${root}/projects/clip/lipsync`,body:{x:.2,y:.12,width:.5,height:.6,start:0,end:4}});
});

test('opens a linked project and saves an inspected speaker sample without losing the translation draft',async({page})=>{
  const mock=await mockRevoice(page,false,true);
  mock.review();
  await page.goto(`${app}?project=clip`);
  await expect(page.getByRole('heading',{name:'Opening excerpt'})).toBeVisible();
  await expect(page.getByLabel('Project history')).toHaveValue('clip');
  await page.getByLabel('Translated line 1').fill('Hello everyone.');
  await page.getByRole('button',{name:'Save speaker 1 as a voice'}).click();
  const dialog=page.getByRole('dialog',{name:'Save this speaker as a voice'});
  await expect(dialog.getByLabel('Exact transcript')).toHaveValue(cue.source_text);
  await expect(dialog.getByLabel('Speech model')).toHaveValue('fish-drama3');
  await expect(dialog.getByRole('option',{name:'Offline engine'})).toHaveCount(0);
  await dialog.getByLabel('Voice name').fill('Reviewed guest');
  await dialog.getByLabel('This sample contains only this speaker.').check();
  await dialog.getByLabel('I have permission to create a voice from this sample.').check();
  await page.reload();
  await page.getByRole('button',{name:'Save speaker 1 as a voice'}).click();
  await expect(dialog.getByLabel('Voice name')).toHaveValue('Reviewed guest');
  await expect(dialog.getByLabel('This sample contains only this speaker.')).not.toBeChecked();
  await expect(dialog.getByLabel('I have permission to create a voice from this sample.')).not.toBeChecked();
  await dialog.getByRole('button',{name:'Save to My Voices'}).click();
  expect(mock.posts).toEqual([]);
  await dialog.getByLabel('This sample contains only this speaker.').check();
  await dialog.getByLabel('I have permission to create a voice from this sample.').check();
  await dialog.getByRole('button',{name:'Save to My Voices'}).click();
  await expect(page.getByText('Reviewed guest is saved in My Voices and assigned to Speaker 1.')).toBeVisible();
  await expect(page.getByLabel('Saved voice for speaker 1')).toHaveValue('saved-sample');
  await expect(page.getByLabel('Translated line 1')).toHaveValue('Hello everyone.');
  expect(mock.posts[0]).toEqual({path:`${root}/projects/clip/speakers/speaker-a/save-voice`,body:{name:'Reviewed guest',transcript:cue.source_text,checkpoint_id:'fish-drama3',confirmed_single_speaker:true,rights_confirmed:true}});
});

test('saves a verified speaker from the timeline and assigns the voice to its stem',async({page})=>{
  const mock=await mockRevoice(page);
  const projectPath=root+'/projects/clip';
  const speakers=[{id:'speaker-a',label:'Speaker 1',profile_id:null,can_save_voice:true,
    sample_artifact:source.id,sample_text:cue.source_text,sample_duration:4}];
  let timeline={revision:0,duration:22.3,fish_ready:true,reviewed:true,unresolved:[],masks:[],
    tracks:[{id:'speaker-a',name:'Speaker 1',kind:'dialogue',profile_id:null,muted:false,gain_db:0}],
    regions:[{id:'region-a',track_id:'speaker-a',artifact_id:'original',source_start:.5,start:.5,end:2.4,muted:false,
      lines:[{id:'cue-a',track_id:'speaker-a',source_text:cue.source_text,target_text:'Hello everyone.',keep_original:false}]}],
    workflow:{stage:'approved',revision:0}};
  await page.route('**'+root+'/status',route=>route.fulfill({json:{media_ready:true,timeline_available:true,
    cleanup_modes:['standard'],languages:[{id:'en',name:'English'}]}}));
  await page.route('**'+projectPath,route=>route.fulfill({json:{...base,status:'ready',prepared_at:'prepared',
    source:{editor_workflow:true},speakers,cues:[cue],timeline_revision:timeline.revision,timeline_workflow:timeline.workflow}}));
  await page.route('**'+projectPath+'/timeline',route=>{
    if(route.request().method()==='PUT'){
      const body=route.request().postDataJSON();
      expect(body).toMatchObject({revision:0,reviewed:true,tracks:[{id:'speaker-a',profile_id:'saved-sample'}]});
      timeline={...timeline,...body,revision:1,workflow:{stage:'approved',revision:1}};
    }
    return route.fulfill({json:timeline});
  });
  await page.goto(app+'?project=clip');
  const editor=page.getByRole('region',{name:'Dub editor'});
  await editor.getByRole('button',{name:'Edit stem Speaker 1'}).click();
  await editor.getByRole('button',{name:'Save speaker as a voice'}).click();
  const dialog=page.getByRole('dialog',{name:'Save this speaker as a voice'});
  await expect(dialog.getByLabel('Exact transcript')).toHaveValue(cue.source_text);
  await dialog.getByLabel('Voice name').fill('Reviewed guest');
  await dialog.getByLabel('This sample contains only this speaker.').check();
  await dialog.getByLabel('I have permission to create a voice from this sample.').check();
  await dialog.getByRole('button',{name:'Save to My Voices'}).click();
  await expect(dialog).toBeHidden();
  await expect(editor.getByLabel('My Voices profile')).toHaveValue('saved-sample');
  expect(timeline.workflow).toEqual({stage:'approved',revision:1});
  expect(mock.posts.map(call=>call.path)).toEqual([projectPath+'/speakers/speaker-a/save-voice']);
});

test('reviews overlapping speakers on the timeline before approving and rendering separate dialogue',async({page},testInfo)=>{
  const fixture=await mockRevoice(page,true);
  fixture.review();
  const projectPath=`${root}/projects/clip`;
  const timelinePath=`${projectPath}/timeline`;
  const originalPicture={id:'picture',kind:'video',label:'Original video',stage:'Source',url:`${projectPath}/artifacts/picture`};
  const project={...base,status:'ready',stage:'Review tracks',duration:22.3,cues:[cue],speakers:[],artifacts:[source,originalPicture],source:{editor_workflow:true}};
  const mix={id:'mix-r1',kind:'audio',label:'Translated mix',stage:'Mix',url:`${projectPath}/artifacts/mix-r1`};
  const track=(id:string,name:string,kind:string,profile_id:string|null)=>({id,name,kind,profile_id,muted:false,hidden:false,gain_db:0});
  let timeline={revision:0,duration:22.3,reviewed:false,unresolved:['mixed'],fish_ready:true,
    tracks:[track('unassigned','Unassigned or overlapping speech','unassigned',null),track('a','Presenter','dialogue','voice-a'),track('b','Guest','dialogue',null)],
    regions:[{id:'mixed',track_id:'unassigned',artifact_id:'original',source_start:1,start:1,end:2.7,muted:false,
      lines:[{id:'mixed-a',track_id:'unassigned',source_text:'Halo, kto tam?',target_text:'',keep_original:false}]}],
    masks:[],workflow:{revision:0,stage:'draft'},separation:null as {status:string;message:string;proposals:never[]}|null};
  const requests:Array<{path:string;body:unknown}>=[];
  let loadAttempts=0;
  let finishSeparation=false;
  const profiles=[matchingVoice];
  await page.route('**/api/revoice/status',route=>route.fulfill({json:{media_ready:true,youtube_ready:true,cleanup_modes:['standard'],
    timeline_available:true,auto_lipsync_available:true,lipsync_available:true,languages:[{id:'en',name:'English'}]}}));
  await page.route('**/api/profiles',route=>route.fulfill({json:profiles}));
  await page.route(`**${projectPath}`,route=>route.fulfill({json:project}));
  await page.route(`**${mix.url}`,route=>playWaveFixture(route,silentWav(23)));
  await page.route(`**${source.url}`,route=>playWaveFixture(route,silentWav(4)));
  await page.route(`**${timelinePath}**`,async route=>{
    const request=route.request();
    const path=new URL(request.url()).pathname;
    if(path.includes('/waveform/'))return route.fulfill({json:{duration:22.3,peaks:[0,.7,.2,.4,0]}});
    if(request.method()==='GET'){
      if(!loadAttempts++)return route.fulfill({status:503,json:{detail:'Timeline tools are temporarily unavailable.'}});
      if(finishSeparation&&timeline.separation?.status==='running'){
        timeline.separation={status:'complete',message:'Selected-range analysis is ready.',proposals:[]};
      }
      return route.fulfill({json:timeline});
    }
    const body=request.postDataJSON();
    requests.push({path,body});
    if(request.method()==='PUT'){
      const approved=timeline.workflow.stage==='approved'&&body.reviewed;
      timeline={...timeline,...body,revision:timeline.revision+1,unresolved:[]};
      if(approved)timeline.workflow={revision:timeline.revision,stage:'approved'};
      return route.fulfill({json:timeline});
    }
    if(path.endsWith('/script')){
      timeline.regions[0].lines[0].target_text='Hello, who is that?';
      timeline.regions[0].lines[1].target_text='It is me.';
      timeline.revision+=1;
      timeline.workflow={revision:timeline.revision,stage:'draft'};
      return route.fulfill({json:project,status:202});
    }
    if(path.endsWith('/separation')){
      timeline.separation={status:'running',message:'Analyzing the selected range.',proposals:[]};
      return route.fulfill({json:timeline.separation,status:202});
    }
    if(path.endsWith('/approve')){
      timeline.workflow={revision:timeline.revision,stage:'approved'};
      timeline.fish_ready=false;
      return route.fulfill({json:project});
    }
    if(path.endsWith('/render')){
      timeline.workflow={revision:timeline.revision,stage:'rendered'};
      return route.fulfill({json:{...project,status:'complete',artifacts:[source,mix],
        source:{...project.source,upload_id:'audio-upload'},
        latest_render:'r1',timeline_rendered:{revision:timeline.revision}},status:202});
    }
    return route.fulfill({status:404,json:{detail:'Unknown editor route'}});
  });

  await page.goto(`${app}?project=clip`);
  const editor=page.getByRole('region',{name:'Dub editor'});
  await expect(editor.getByRole('alert')).toHaveText('Timeline tools are temporarily unavailable.');
  await editor.getByRole('button',{name:'Retry loading timeline'}).click();
  await expect(editor.getByLabel('Picture in the dub editor')).toHaveAttribute('src',originalPicture.url);
  await expect(editor.getByText('The selected picture could not load.')).toBeVisible();
  await expect(editor.getByRole('button',{name:'Confirm tracks'})).toBeDisabled();
  await editor.getByRole('button',{name:'Script and render',exact:true}).click();
  await editor.getByRole('button',{name:'Review speaker assignments'}).click();
  await expect(editor.locator('.timeline-clip').filter({hasText:'Halo, kto tam?'})).toBeFocused();
  await editor.getByLabel('Speaker stem').selectOption('a');
  await editor.getByRole('button',{name:'Add speaker line'}).click();
  await expect(editor.getByLabel('Speaker stem').nth(1)).toHaveValue('b');
  await editor.getByLabel('Original words').nth(1).fill('To ja.');
  await editor.getByLabel('Timeline start (seconds)').fill('1.1');
  await editor.getByLabel('Timeline start (seconds)').press('Tab');
  await editor.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(editor.getByLabel('Timeline start (seconds)')).toHaveValue('1');
  await editor.getByRole('button',{name:'Redo',exact:true}).click();
  await expect(editor.getByLabel('Timeline start (seconds)')).toHaveValue('1.1');
  await expect(editor.getByRole('button',{name:'Line assigned to Presenter: Halo, kto tam?'})).toBeVisible();
  await expect(editor.getByRole('button',{name:'Line assigned to Guest: To ja.'})).toBeVisible();
  await editor.getByText('Refine separation',{exact:true}).click();
  await editor.getByLabel('Scan from (seconds)').fill('1.4');
  await editor.getByLabel('Scan to (seconds)').fill('2.4');
  await editor.getByLabel('Expected speakers',{exact:true}).fill('2');
  await editor.getByRole('button',{name:'Queue separation'}).click();
  await expect(editor.getByText('Analyzing the selected range.')).toBeVisible();
  await editor.getByRole('button',{name:'Inspector',exact:true}).click();
  const originalWords=editor.getByLabel('Original words').nth(1);
  await originalWords.focus();
  finishSeparation=true;
  await expect(editor.getByRole('button',{name:'Separation',exact:true})).toHaveAttribute('data-state','complete');
  await expect(originalWords).toBeFocused();
  expect(requests[1].body).toEqual({revision:1,start:1.4,end:2.4,region_id:'mixed',expected_speakers:2});
  if (process.env.MYMIO_REVOICE_SCREENSHOT) {
    await testInfo.attach('Revoice timeline editor',{body:await page.screenshot(),contentType:'image/png'});
  }
  await editor.getByRole('button',{name:'Confirm tracks'}).click();
  await expect(editor.getByRole('heading',{name:'Review the translated script'})).toBeFocused();
  const listen=editor.getByRole('button',{name:'Listen to original script line 1'});
  const stopListening=editor.getByRole('button',{name:'Stop listening to original script line 1'});
  await listen.click();
  await expect.poll(()=>editor.locator('#timeline-audio').evaluate((audio:HTMLAudioElement)=>audio.paused)).toBe(false);
  await stopListening.click();
  await expect(listen).toBeVisible();
  await expect.poll(()=>editor.locator('#timeline-audio').evaluate((audio:HTMLAudioElement)=>audio.paused)).toBe(true);
  expect(requests[2].body).toMatchObject({reviewed:true,regions:[{start:1.1,source_start:1,
    lines:[{track_id:'a',source_text:'Halo, kto tam?'},{track_id:'b',source_text:'To ja.'}]}]});
  await expect(editor.getByRole('button',{name:'Approve script'})).toBeDisabled();
  await editor.getByRole('button',{name:'Go to untranslated line'}).click();
  await expect(editor.getByLabel('Translation for line 1')).toBeFocused();
  await editor.getByRole('button',{name:'Go to line 2 in the audio timeline'}).click();
  await expect(editor.getByRole('slider',{name:'Timeline playhead'})).toHaveValue('1.1');
  await expect(editor.locator('.timeline-clip').filter({hasText:'Halo, kto tam?'})).toBeFocused();
  await editor.getByRole('button',{name:'Script and render',exact:true}).click();
  await editor.getByRole('button',{name:'Prepare translated script'}).click();
  await expect(editor.getByLabel('Translation for line 2')).toHaveValue('It is me.');
  await expect(editor.getByRole('button',{name:'Generate dub'})).toBeDisabled();
  await editor.getByRole('button',{name:'Approve script'}).click();
  await expect(editor.getByRole('link',{name:'Set up Fish Audio'})).toHaveAttribute('href','/live/models/#fish-drama3');
  timeline.fish_ready=true;
  profiles.push({id:'voice-b',name:'Saved guest'});
  await editor.getByRole('button',{name:'Check voice setup'}).click();
  await expect(editor.getByRole('link',{name:'Set up Fish Audio'})).toBeHidden();
  await expect(editor.getByLabel('Translation for line 2')).toHaveValue('It is me.');
  await expect(editor.getByText('Guest needs a My Voices profile to generate the dub.')).toBeVisible();
  await editor.getByRole('button',{name:'Choose voice',exact:true}).click();
  await expect(editor.getByLabel('My Voices profile')).toBeFocused();
  await expect(editor.getByLabel('Stem name')).toHaveValue('Guest');
  await editor.getByLabel('My Voices profile').selectOption('voice-b');
  await editor.getByRole('button',{name:'Script and render',exact:true}).click();
  await expect(editor.getByRole('button',{name:'Approve script'})).toBeDisabled();
  await expect(editor.getByRole('button',{name:'Generate dub'})).toBeEnabled();
  await editor.getByLabel('Lip-sync clear shots').check();
  await editor.getByRole('button',{name:'Generate dub'}).click();
  await expect.poll(()=>requests.at(-1)?.path).toBe(`${timelinePath}/render`);
  await editor.getByRole('button',{name:'Play dub in timeline'}).click();
  await expect(editor.getByRole('button',{name:'B · Translated'})).toHaveAttribute('aria-pressed','true');
  await expect(editor.getByText('Audio-only excerpt')).toBeVisible();
  expect(requests.map(request=>request.path)).toEqual([timelinePath,`${timelinePath}/separation`,timelinePath,`${timelinePath}/script`,`${timelinePath}/approve`,timelinePath,`${timelinePath}/render`]);
  expect(requests.at(-2)?.body).toMatchObject({reviewed:true,tracks:expect.arrayContaining([expect.objectContaining({id:'b',profile_id:'voice-b'})])});
  expect(requests.at(-1)?.body).toEqual({revision:4,auto_lipsync:true});
});

function playWaveFixture(route: Route, wav: Buffer){
  const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || '');
  const headers={'accept-ranges':'bytes'};
  if(!range)return route.fulfill({body:wav,contentType:'audio/wav',headers});
  const start=Number(range[1]);
  const end=range[2]?Number(range[2]):wav.length-1;
  return route.fulfill({status:206,body:wav.subarray(start,end+1),contentType:'audio/wav',headers:{
    ...headers,'content-range':`bytes ${start}-${end}/${wav.length}`,
  }});
}

test('switches original and dubbed mixes and speaker tracks at the same playhead position',async({page})=>{
  const projectPath=`${root}/projects/clip`;
  const timelinePath=`${projectPath}/timeline`;
  const mix={id:'mix-r1',kind:'audio',url:`${projectPath}/artifacts/mix-r1`,label:'Translated mix',stage:'Mix'};
  const stem={id:'timeline-stem-r1-1',kind:'audio',url:`${projectPath}/artifacts/timeline-stem-r1-1`,label:'Host',stage:'Timeline stems',track_id:'host'};
  const originalTrack=`${timelinePath}/compare/host/original?revision=2&key=0123456789abcdef01234567`;
  const wav=silentWav(8);
  const item={...base,end:8,duration:8,status:'complete',prepared_at:'2026-12-15T10:00:00Z',latest_render:'r1',
    timeline_rendered:{revision:2},source:{editor_workflow:true},artifacts:[source,mix,stem]};
  const timeline={revision:2,duration:8,reviewed:true,unresolved:[],masks:[],fish_ready:true,
    workflow:{revision:2,stage:'rendered'},comparison:{original_tracks:['host'],translated_tracks:['host']},
    tracks:[{id:'host',name:'Host',kind:'dialogue',profile_id:'voice-a'}],regions:[
      {id:'voice',track_id:'host',artifact_id:'original',start:0,end:8,source_start:0,lines:[]},
    ]};
  let prepared=0;
  await page.route('**/api/profiles',route=>route.fulfill({json:[matchingVoice]}));
  await page.route('**/api/checkpoints',route=>route.fulfill({json:[]}));
  await page.route('**/api/revoice/**',route=>{
    const {pathname,search}=new URL(route.request().url());
    if(pathname===`${root}/status`)return route.fulfill({json:{media_ready:true,timeline_available:true,cleanup_modes:['standard'],languages:[{id:'en',name:'English'}]}});
    if(pathname===`${root}/projects`)return route.fulfill({json:[item]});
    if(pathname===projectPath)return route.fulfill({json:item});
    if(pathname===timelinePath)return route.fulfill({json:timeline});
    if(pathname===`${timelinePath}/compare/host`){
      prepared++;
      expect(route.request().postDataJSON()).toEqual({revision:2});
      return route.fulfill({json:{revision:2,original_url:originalTrack,translated_url:stem.url,original_is_shared:true}});
    }
    if([source.url,mix.url,stem.url,originalTrack].includes(pathname+search))return playWaveFixture(route,wav);
    if(pathname.includes('/waveform/'))return route.fulfill({json:{duration:8,peaks:[.2,.5,.1]}});
    return route.fulfill({status:404});
  });
  await page.goto(`${app}?project=clip`);
  const editor=page.getByRole('region',{name:'Dub editor'});
  const a=editor.getByRole('button',{name:'A · Original'});
  const b=editor.getByRole('button',{name:'B · Translated'});
  const player=page.locator('#timeline-audio');
  await expect(a).toBeEnabled();
  await editor.getByRole('slider',{name:'Timeline playhead'}).evaluate((input: HTMLInputElement)=>{
    input.value='3';
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await a.click();
  await expect(a).toHaveAttribute('aria-pressed','true');
  expect(await player.evaluate((audio: HTMLAudioElement)=>audio.currentTime)).toBeGreaterThanOrEqual(2.95);
  await editor.getByRole('button',{name:'Pause',exact:true}).click();
  const before=await player.evaluate((audio: HTMLAudioElement)=>audio.currentTime);
  await b.click();
  await expect(b).toHaveAttribute('aria-pressed','true');
  await expect(player).toHaveAttribute('src',mix.url);
  const after=await player.evaluate((audio: HTMLAudioElement)=>({time:audio.currentTime,paused:audio.paused}));
  expect(after.paused).toBe(true);
  expect(after.time).toBeCloseTo(before,1);
  await editor.getByRole('button',{name:'Compare Host audio'}).click();
  await expect(editor.getByRole('heading',{name:'Compare Host'})).toBeVisible();
  await a.click();
  await expect(player).toHaveAttribute('src',originalTrack);
  await expect(editor.getByText('The original includes voices that overlap on the source track.')).toBeVisible();
  await b.click();
  await expect(player).toHaveAttribute('src',stem.url);
  await expect(b).toHaveAttribute('aria-pressed','true');
  expect(await player.evaluate((audio: HTMLAudioElement)=>audio.currentTime)).toBeGreaterThanOrEqual(2.95);
  expect(prepared).toBe(1);
});

test('identifies edited excerpts and keeps the previous long-project export available',async({page})=>{
  await mockRevoice(page);
  const id='e'.repeat(32);
  const path=root+'/batches/'+id;
  await page.route('**'+path,route=>route.fulfill({json:{
    id,name:'Edited long project',start:0,end:180,status:'complete',stage:'Full project ready',progress:100,
    prepared:2,rendered:2,complete_dubs:1,export_current:false,export_revision:'previous-export',verified_export:true,
    source:{editor_workflow:true},artifacts:[{id:'video',label:'Full dubbed video'}],
    excerpts:[
      {id:'a'.repeat(32),index:1,start:0,end:90,status:'complete',rendered:true},
      {id:'clip',index:2,start:90,end:180,status:'complete',rendered:true,timeline_needs_render:true},
    ],
  }}));
  await page.goto(app+'?batch='+id);
  await expect(page.getByText('1 of 2 ready to export',{exact:false})).toBeVisible();
  await expect(page.getByText('Edited since last dub',{exact:true})).toBeVisible();
  await expect(page.getByText('The previous export is available. Finish one excerpt',{exact:false})).toBeVisible();
  await expect(page.getByRole('link',{name:'Continue with excerpt 2'})).toHaveAttribute('href','?batch='+id+'&project=clip');
  await expect(page.getByRole('heading',{name:'Previous export'})).toBeVisible();
  await expect(page.getByRole('link',{name:'Full dubbed video'})).toHaveAttribute('href',path+'/artifacts/video?revision=previous-export');
  await expect(page.getByRole('button',{name:'Export latest dubs'})).toBeDisabled();
  await page.getByLabel('Excerpts needing attention only').check();
  await expect(page.getByText('1 of 2 shown',{exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'Open excerpt 1'})).toBeHidden();
  await expect(page.getByRole('link',{name:'Open excerpt 2'})).toBeVisible();
});

test('retries loading a saved long project and identifies a missing dub',async({page})=>{
  await mockRevoice(page);
  const id='c'.repeat(32);
  const path=root+'/batches/'+id;
  let reads=0;
  await page.route('**'+path,route=>{
    reads++;
    if(reads===1)return route.fulfill({json:{detail:'Project status is temporarily unavailable.'},status:503});
    return route.fulfill({json:{
      id,name:'Saved session',start:0,end:90,status:'review',stage:'Review prepared excerpts',progress:100,
      prepared:1,rendered:1,complete_dubs:0,source:{editor_workflow:true},artifacts:[],
      excerpts:[{id:'clip',index:1,start:0,end:90,status:'complete',prepared:true,rendered:true,exportable:false}],
    }});
  });
  await page.goto(app+'?batch='+id);
  await expect(page.getByText('Project status is temporarily unavailable.')).toBeVisible();
  const retry=page.getByRole('button',{name:'Retry loading project'});
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(page.getByRole('heading',{name:'Saved session'})).toBeVisible();
  await expect(retry).toBeHidden();
  await expect(page.getByText('Dub files need a new render',{exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:'Continue with excerpt 1'})).toHaveAttribute('href','?batch='+id+'&project=clip');
  await expect(page.getByRole('button',{name:'Export full project'})).toBeDisabled();
  expect(reads).toBe(2);
});

test('shows a stop request while in-flight long-project status is replaced',async({page})=>{
  await mockRevoice(page);
  const id='f'.repeat(32);
  const path=root+'/batches/'+id;
  const running={id,name:'Processing long project',start:0,end:90,status:'running',stage:'Preparing excerpt 1',
    progress:34,prepared:0,rendered:0,artifacts:[],excerpts:[{id:'clip',index:1,start:0,end:90,status:'running'}]};
  const stopped={...running,status:'cancelled',stage:'Stopped'};
  let statusReads=0;
  let releaseRead=()=>{};
  let releaseStop=()=>{};
  await page.route('**'+path,async route=>{
    statusReads+=1;
    if(statusReads===2){
      await new Promise<void>(resolve=>{releaseRead=resolve;});
      return route.fulfill({json:{...running,stage:'Earlier status snapshot'}}).catch(()=>{});
    }
    return route.fulfill({json:statusReads===1?running:stopped});
  });
  await page.route('**'+path+'/cancel',async route=>{
    await new Promise<void>(resolve=>{releaseStop=resolve;});
    await route.fulfill({json:running,status:202});
  });
  try {
    await page.goto(app+'?batch='+id);
    await expect.poll(()=>statusReads).toBe(2);
    const stop=page.getByRole('button',{name:'Stop processing'});
    await stop.click();
    await expect(page.getByText('Requesting a stop…',{exact:true})).toBeVisible();
    releaseStop();
    await expect(page.getByText('Stopping…',{exact:true})).toBeVisible();
    await expect(stop).toBeDisabled();
    releaseRead();
    await expect(page.locator('#batch-stage')).toHaveText('Stopped');
    await expect(stop).toBeHidden();
  } finally {
    releaseRead();
    releaseStop();
  }
});

test('compares the original and translated audio of a long project at the same playhead',async({page})=>{
  const id='19191919191919191919191919191919';
  const batchPath=`${root}/batches/${id}`;
  const original=`${batchPath}/comparison/original`;
  const translated=`${batchPath}/artifacts/audio?revision=render-complete`;
  const wav=silentWav(8);
  const batch={id,name:'Full project',start:10,end:18,status:'complete',progress:100,stage:'Full project ready',
    prepared:2,rendered:2,complete_dubs:2,export_revision:'render-complete',original_comparison:true,
    artifacts:[{id:'audio',label:'Full dubbed audio'}],
    excerpts:[{id:'one',index:1,start:10,end:14,status:'complete',prepared:true,rendered:true},
      {id:'two',index:2,start:14,end:18,status:'complete',prepared:true,rendered:true}]};
  await page.route('**/api/profiles',route=>route.fulfill({json:[]}));
  await page.route('**/api/checkpoints',route=>route.fulfill({json:[]}));
  await page.route('**/api/revoice/**',route=>{
    const {pathname,search}=new URL(route.request().url());
    if(pathname===`${root}/status`)return route.fulfill({json:{media_ready:true,timeline_available:true,cleanup_modes:['standard'],languages:[{id:'en',name:'English'}]}});
    if(pathname===`${root}/projects` || pathname===`${root}/batches`)return route.fulfill({json:[]});
    if(pathname===batchPath)return route.fulfill({json:batch});
    if(pathname===original || pathname+search===translated)return playWaveFixture(route,wav);
    return route.fulfill({status:404});
  });
  await page.goto(`${app}?batch=${id}`);
  const preview=page.locator('#batch-preview');
  await preview.getByText('Compare full project audio',{exact:true}).click();
  const player=preview.locator('audio');
  await preview.getByRole('button',{name:'Play',exact:true}).click();
  await preview.getByRole('button',{name:'Pause',exact:true}).click();
  await preview.getByRole('slider',{name:'Full project playhead'}).evaluate((input: HTMLInputElement)=>{
    input.value='4.2';
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  const a=preview.getByRole('button',{name:'A · Original'});
  const b=preview.getByRole('button',{name:'B · Translated'});
  await a.click();
  await expect(a).toHaveAttribute('aria-pressed','true');
  await expect(player).toHaveAttribute('src',original);
  await expect.poll(()=>player.evaluate((media: HTMLAudioElement)=>media.currentTime)).toBeCloseTo(4.2,2);
  await b.click();
  await expect(b).toHaveAttribute('aria-pressed','true');
  await expect(player).toHaveAttribute('src',translated);
  await expect.poll(()=>player.evaluate((media: HTMLAudioElement)=>media.currentTime)).toBeCloseTo(4.2,2);
  await page.reload();
  await expect(b).toBeVisible();
  await expect.poll(()=>player.evaluate((media: HTMLAudioElement)=>media.currentTime)).toBeCloseTo(4.2,2);
  await expect(player).toHaveJSProperty('paused',true);
});

test('edits from context menus and keeps new shortcut bindings across reloads',async({page})=>{
  const projectPath=`${root}/projects/clip`;
  const item={...base,end:12,duration:12,status:'ready',prepared_at:'2026-12-15T10:00:00Z',source:{editor_workflow:true}};
  const audioClip={id:'voice',track_id:'host',artifact_id:'original',start:1,end:5,source_start:1,muted:false,
    lines:[{id:'speech',track_id:'host',source_text:'Good afternoon everyone today',target_text:'Buenos días a todos',keep_original:false}]};
  let timeline={revision:0,duration:12,reviewed:false,unresolved:[],masks:[],fish_ready:true,
    tracks:[{id:'host',name:'Host',kind:'dialogue',profile_id:'voice-a',muted:false,gain_db:0}],regions:[audioClip]};
  await page.route('**/api/profiles',route=>route.fulfill({json:[matchingVoice]}));
  await page.route('**/api/checkpoints',route=>route.fulfill({json:[]}));
  await page.route('**/api/revoice/**',route=>{
    const request=route.request();
    const {pathname}=new URL(request.url());
    if(pathname===`${root}/status`)return route.fulfill({json:{media_ready:true,timeline_available:true,cleanup_modes:['standard'],languages:[{id:'en',name:'English'}]}});
    if(pathname===`${root}/projects`)return route.fulfill({json:[item]});
    if(pathname===projectPath)return route.fulfill({json:item});
    if(pathname===`${projectPath}/timeline`){
      if(request.method()==='PUT')timeline={...timeline,...request.postDataJSON(),revision:timeline.revision+1};
      return route.fulfill({json:timeline});
    }
    if(pathname.includes('/waveform/'))return route.fulfill({json:{duration:12,peaks:[.2,.5,.1]}});
    return route.fulfill({status:404});
  });
  await page.goto(`${app}?project=clip`);
  const editor=page.getByRole('region',{name:'Dub editor'});
  const scroll=editor.getByLabel('Audio timeline',{exact:true});
  const clip=editor.getByRole('button',{name:/Good afternoon everyone today/});
  await expect(clip).toBeVisible();
  const width=(await clip.boundingBox())!.width;
  await clip.click({button:'right',position:{x:Math.floor(width/2),y:15}});
  const clipMenu=page.getByRole('menu',{name:'Clip actions'});
  await expect(clipMenu.getByRole('menuitem',{name:'Refine separation'})).toBeVisible();
  await clipMenu.getByRole('menuitem',{name:'Split here'}).click();
  await expect(editor.getByText(/Check the words on both sides of the cut/)).toBeVisible();
  await expect(editor.getByLabel('Original words',{exact:true})).toHaveValue('everyone today');
  expect(Number(await editor.getByLabel('Source offset (seconds)').inputValue())).toBeCloseTo(3,1);

  await scroll.press('Control+z');
  await expect(clip).toBeVisible();
  await seekAt(3);
  await scroll.press('Control+k');
  await expect(editor.locator('.timeline-clip')).toHaveCount(2);
  await scroll.press('Control+z');
  await expect(clip).toBeVisible();
  await clip.press('Shift+F10');
  await expect(clipMenu.getByRole('menuitem',{name:'Copy clip'})).toBeVisible();
  await clipMenu.getByRole('menuitem',{name:'Copy clip'}).click();

  async function seekAt(seconds: number){
    await editor.getByRole('slider',{name:'Timeline playhead'}).evaluate((input: HTMLInputElement, at)=>{
      input.value=String(at);
      input.dispatchEvent(new Event('input',{bubbles:true}));
    },seconds);
  }
  await seekAt(6);
  await scroll.press('Control+v');
  await expect(clip).toHaveCount(2);
  await clip.first().press('Delete');
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAccessibleName(/0:06.00/);
  await scroll.press('Control+z');
  await seekAt(2);
  await scroll.press('i');
  await seekAt(4);
  await scroll.press('o');
  await expect(editor.getByText('Marked range 0:02.00 – 0:04.00')).toBeVisible();
  await editor.getByRole('button',{name:'Edit stem Host'}).click({button:'right'});
  const stemMenu=page.getByRole('menu',{name:'Stem actions'});
  await expect(stemMenu.getByRole('menuitem',{name:'Compare original and translated'})).toBeVisible();
  await stemMenu.getByRole('menuitem',{name:'Add range mask'}).click();
  await expect(editor.getByLabel('Timeline start (seconds)')).toHaveValue('2');
  await expect(editor.getByLabel('Timeline end (seconds)')).toHaveValue('4');
  await editor.getByRole('button',{name:/Mute range, 0:02.00/}).click({button:'right'});
  await page.getByRole('menu',{name:'Range mask actions'}).getByRole('menuitem',{name:'Remove mask'}).click();
  await editor.getByRole('button',{name:'Save changes'}).click();
  await expect(editor.getByRole('button',{name:'Save changes'})).toBeDisabled();
  expect(timeline.regions.map(({start,source_start})=>[start,source_start])).toEqual([[1,1],[6,1]]);
  expect(new Set(timeline.regions.map(region=>region.lines[0].id)).size).toBe(2);
  expect(timeline.masks).toHaveLength(0);

  const shortcutDialog=page.getByRole('dialog',{name:'Keyboard shortcuts'});
  await editor.getByRole('button',{name:'Keyboard shortcuts'}).click();
  await shortcutDialog.getByRole('button',{name:/^Zoom in, /}).click();
  await page.keyboard.press('g');
  await expect(shortcutDialog.getByRole('button',{name:'Zoom in, G'})).toBeVisible();
  await shortcutDialog.getByRole('button',{name:'Done'}).click();
  await expect(editor.getByRole('button',{name:'Fit timeline'})).toBeDisabled();
  await scroll.press('g');
  await expect(editor.getByRole('button',{name:'Fit timeline'})).toBeEnabled();
  await page.reload();
  await expect(editor.getByRole('button',{name:'Fit timeline'})).toBeEnabled();
  await editor.getByRole('button',{name:'Fit timeline'}).click();
  await expect(editor.getByRole('button',{name:'Fit timeline'})).toBeDisabled();
  await editor.getByRole('button',{name:'Edit stem Host'}).click();
  const name=editor.getByLabel('Stem name');
  await name.press('End');
  await name.press('g');
  await expect(name).toHaveValue('Hostg');
  await expect(editor.getByRole('button',{name:'Fit timeline'})).toBeDisabled();
  await scroll.press('g');
  await expect(editor.getByRole('button',{name:'Fit timeline'})).toBeEnabled();
  await seekAt(3);
  await page.reload();
  await expect(editor.getByLabel('Stem name')).toHaveValue('Hostg');
  await expect(editor.getByRole('slider',{name:'Timeline playhead'})).toHaveValue('3');
  await expect(editor.getByText('Marked range 0:02.00 – 0:04.00')).toBeVisible();
  await expect(editor.getByRole('button',{name:'Save changes'})).toBeEnabled();
  expect(timeline.tracks[0].name).toBe('Host');
  await editor.getByRole('button',{name:'Script and render'}).click();
  await editor.getByLabel('Translation for line 1',{exact:true}).fill('Słuchajcie wszyscy.');
  await page.reload();
  await expect(editor.getByLabel('Translation for line 1',{exact:true})).toHaveValue('Słuchajcie wszyscy.');
  timeline.revision++;
  await page.reload();
  await expect(page.locator('#draft-notice')).toContainText('project changed');
  await expect(editor.getByLabel('Translation for line 1',{exact:true})).not.toHaveValue('Słuchajcie wszyscy.');
});

test('restores a clip range and downloads, previews and adds native scene stems',async({page})=>{
  await page.addInitScript(()=>{
    const players:HTMLAudioElement[]=[];
    (window as Window&{stemPreviewPlayers?:HTMLAudioElement[]}).stemPreviewPlayers=players;
    window.Audio=new Proxy(window.Audio,{
      construct(Audio,args){
        const player=Reflect.construct(Audio,args) as HTMLAudioElement;
        players.push(player);
        return player;
      },
    });
  });
  const projectPath=`${root}/projects/clip`;
  const timelinePath=`${projectPath}/timeline`;
  const nativePath=`${timelinePath}/audio-tools`;
  const restored={id:'restored-slice',artifact_id:'restored-slice',url:`${projectPath}/artifacts/restored-slice`,
    start:3,end:5,source_start:0,label:'Restored dialogue',role:'restored'};
  const music={id:'scene-music',artifact_id:'scene-music',url:`${projectPath}/artifacts/scene-music`,
    start:3,end:5,source_start:0,label:'Music',role:'music'};
  const effects={...music,id:'scene-effects',artifact_id:'scene-effects',url:`${projectPath}/artifacts/scene-effects`,
    label:'Effects',role:'effects'};
  const before=`${projectPath}/artifacts/slice-original`;
  const models={scene:{ready:false,message:'Download the scene model.'}};
  let toolJob: object|null=null;
  const part={id:'voice',track_id:'host',artifact_id:'original',start:2,end:6,source_start:1,muted:false,
    lines:[{id:'speech',track_id:'host',source_text:'One two three four',target_text:'Uno dos tres cuatro',keep_original:false}]};
  const track={id:'host',name:'Host',kind:'dialogue',profile_id:'voice-a',muted:false,gain_db:0};
  const smallWave=silentWav(2);
  const wholeWave=silentWav(10);
  let timeline={revision:0,duration:10,reviewed:true,unresolved:[],masks:[],fish_ready:true,tracks:[track],regions:[part]};
  let artifacts=[source];
  const item={...base,end:10,duration:10,status:'ready',prepared_at:'2026-12-15T10:00:00Z',source:{editor_workflow:true}};
  await page.route('**/api/profiles',route=>route.fulfill({json:[matchingVoice]}));
  await page.route('**/api/checkpoints',route=>route.fulfill({json:[]}));
  await page.route('**/api/revoice/**',route=>{
    const request=route.request();
    const {pathname}=new URL(request.url());
    if(pathname===`${root}/status`)return route.fulfill({json:{media_ready:true,timeline_available:true,timeline_audio_tools:true,
      cleanup_modes:['standard'],languages:[{id:'en',name:'English'}]}});
    if(pathname===`${root}/projects`)return route.fulfill({json:[{...item,artifacts}]});
    if(pathname===projectPath)return route.fulfill({json:{...item,artifacts}});
    if(pathname===timelinePath){
      if(request.method()==='PUT')timeline={...timeline,...request.postDataJSON(),revision:timeline.revision+1};
      return route.fulfill({json:timeline});
    }
    if(pathname===nativePath){
      if(request.method()==='GET')return route.fulfill({json:{models,job:toolJob,
        capabilities:{restore:true,split:true,denoise:true,dereverb:false,detail:false}}});
      const input=request.postDataJSON();
      const cleaning=input.mode==='restore';
      if(cleaning)expect(input).toMatchObject({revision:0,region_id:'voice',start:3,end:5,mode:'restore',profile:'wind'});
      else expect(input).toMatchObject({revision:timeline.revision,start:3,end:5,mode:'scene'});
      const proposals=cleaning?[restored]:[music,effects];
      artifacts=[...artifacts,...proposals.map(stem=>({...stem,kind:'audio',stage:'Timeline audio tools'}))];
      toolJob={id:cleaning?'clean':'separate',kind:'process',status:'complete',...input,original_url:before,proposals};
      return route.fulfill({status:202,json:toolJob});
    }
    if(pathname===`${nativePath}/install`){
      expect(request.postDataJSON()).toEqual({mode:'scene'});
      models.scene={ready:true,message:'Scene separator ready.'};
      toolJob={id:'model-setup',kind:'install',status:'complete',mode:'scene',progress:100};
      return route.fulfill({status:202,json:toolJob});
    }
    if([before,restored.url,music.url,effects.url].includes(pathname))return playWaveFixture(route,smallWave);
    if(pathname===source.url)return playWaveFixture(route,wholeWave);
    if(pathname.includes('/waveform/'))return route.fulfill({json:{duration:10,peaks:[.2,.5,.1]}});
    return route.fulfill({status:404});
  });
  await page.goto(`${app}?project=clip`);
  const editor=page.getByRole('region',{name:'Dub editor'});
  const scroll=editor.getByLabel('Audio timeline',{exact:true});
  const audioTools=page.getByRole('dialog',{name:'Audio tools'});
  await editor.getByRole('button',{name:/One two three four/}).click();
  for(const [at,key] of [[3,'i'],[5,'o']] as const){
    await editor.getByRole('slider',{name:'Timeline playhead'}).evaluate((input: HTMLInputElement, point)=>{
      input.value=String(point);
      input.dispatchEvent(new Event('input',{bubbles:true}));
    },at);
    await scroll.press(key);
  }
  await editor.getByRole('button',{name:'Audio tools',exact:true}).click();
  await audioTools.getByLabel('Recording problem').selectOption('wind');
  const strength=audioTools.getByRole('slider',{name:'Strength'});
  await strength.focus();
  await strength.press('Home');
  await expect(audioTools.getByRole('button',{name:'Process dialogue'})).toBeDisabled();
  await expect(audioTools.getByText('Raise Strength to process the recording.')).toBeVisible();
  await strength.press('ArrowRight');
  await audioTools.getByRole('button',{name:'Process dialogue'}).click();
  await expect(audioTools.getByRole('heading',{name:'Restore dialogue'})).toBeVisible();
  await audioTools.getByRole('button',{name:'Close audio tools'}).click();
  await editor.getByRole('button',{name:'Audio tools',exact:true}).click();
  await expect(audioTools.getByRole('heading',{name:'Restore dialogue'})).toBeFocused();
  await audioTools.getByRole('button',{name:'B · Processed'}).click();
  await expect(audioTools.getByLabel('Audio tools preview')).toHaveAttribute('src',restored.url);
  await audioTools.getByRole('button',{name:'Replace selected clip'}).click();
  await expect(audioTools).toBeHidden();
  expect(timeline.regions.map(({start,end,source_start,artifact_id})=>[start,end,source_start,artifact_id])).toEqual([
    [2,3,1,'original'],[3,5,0,'restored-slice'],[5,6,4,'original'],
  ]);
  expect(timeline.regions.map(region=>region.lines[0].source_text).join(' ')).toBe(part.lines[0].source_text);
  expect(timeline.reviewed).toBe(false);

  await editor.locator('[data-editor-ruler]').click({button:'right'});
  await page.getByRole('menuitem',{name:'Audio tools for original audio'}).click();
  await audioTools.getByLabel('Audio tool',{exact:true}).selectOption('scene');
  await audioTools.getByRole('button',{name:'Download model',exact:true}).click();
  await audioTools.getByRole('button',{name:'Separate dialogue, music and effects'}).click();
  await expect(audioTools.getByText('To replace audio in place, select one clip before opening Audio tools.')).toBeVisible();
  await expect(audioTools.getByLabel('Processed audio')).toHaveValue('stem-mix');
  const processed=audioTools.getByRole('button',{name:'B · Processed'});
  const preview=audioTools.getByLabel('Audio tools preview');
  await processed.click();
  await expect(processed).toHaveAttribute('aria-pressed','true');
  const effectsVolume=()=>page.evaluate(path=>{
    const players=(window as Window&{stemPreviewPlayers?:HTMLAudioElement[]}).stemPreviewPlayers || [];
    return players.find(player=>player.src.endsWith(path))?.volume;
  },effects.url);
  await expect.poll(effectsVolume).toBe(1);
  const keepEffects=audioTools.getByRole('checkbox',{name:'Keep Effects',exact:true});
  const keepMusic=audioTools.getByRole('checkbox',{name:'Keep Music',exact:true});
  await keepEffects.uncheck();
  await expect.poll(effectsVolume).toBe(0);
  await preview.evaluate((player:HTMLAudioElement)=>{player.currentTime=.75;});
  await keepMusic.uncheck();
  await expect(processed).toBeDisabled();
  await expect(audioTools.getByText('Check a stem to hear the mix.')).toBeVisible();
  await expect(preview).not.toHaveAttribute('src',/.+/);
  await expect(audioTools.getByRole('button',{name:'Add as reference stems'})).toBeDisabled();
  await keepEffects.check();
  await expect(processed).toBeEnabled();
  await expect.poll(()=>preview.evaluate((player:HTMLAudioElement)=>player.currentTime)).toBeCloseTo(.75);
  await keepMusic.check();
  await audioTools.getByRole('button',{name:'Listen to Music',exact:true}).click();
  await expect(preview).toHaveAttribute('src',music.url);
  await audioTools.getByRole('button',{name:'Add as reference stems'}).click();
  await expect(audioTools).toBeHidden();
  expect(timeline.tracks.slice(-2)).toMatchObject([{kind:'background',name:'Music',muted:true},
    {kind:'background',name:'Effects',muted:true}]);
  expect(timeline.regions.slice(-2)).toMatchObject([music,effects].map(({artifact_id})=>({start:3,end:5,source_start:0,artifact_id})));

  const range=timeline.regions.find(region=>region.artifact_id===restored.artifact_id)!;
  await editor.locator(`[data-timeline-selection="clip:${range.id}"]`).click();
  await editor.getByRole('button',{name:'Audio tools',exact:true}).click();
  await audioTools.getByLabel('Audio tool',{exact:true}).selectOption('scene');
  await audioTools.getByRole('button',{name:'Separate dialogue, music and effects'}).click();
  await audioTools.getByRole('checkbox',{name:'Keep Effects',exact:true}).uncheck();
  await audioTools.getByRole('button',{name:'Use selected stems in timeline'}).click();
  await expect(audioTools).toBeHidden();
  expect(timeline.regions.find(region=>region.id===range.id)).toMatchObject({muted:true,artifact_id:restored.artifact_id});
  expect(timeline.tracks.at(-1)).toMatchObject({name:'Music',muted:false});
});

async function mockDenseEditor(page: Page){
  const projectPath=`${root}/projects/clip`;
  const picture={id:'picture',kind:'video',url:`${projectPath}/artifacts/picture`,label:'Original video',stage:'Source'};
  const words='continuousuncuttranscription'.repeat(20);
  const tracks=Array.from({length:20},(_,i)=>({id:`host-${i}`,name:`Speaker ${i+1} ${'longName'.repeat(8)}`,
    kind:'dialogue',profile_id:matchingVoice.id,muted:false,hidden:false,gain_db:0}));
  const timeline={revision:0,duration:22.3,reviewed:false,unresolved:[],masks:[],fish_ready:true,tracks,
    regions:tracks.map((track,i)=>({id:`clip-${i}`,track_id:track.id,artifact_id:'original',start:i+.3,end:i+.9,
      source_start:i+.3,muted:false,lines:[{id:`line-${i}`,track_id:track.id,source_text:words,target_text:`Translation ${i+1}`,keep_original:false}]}))};
  const artifacts=[source,picture,...Array.from({length:25},(_,i)=>({id:`step-${i}`,kind:'audio',
    url:`${projectPath}/artifacts/step-${i}`,label:`Saved audio version ${i+1}`,stage:'Cleanup'}))];
  const project={...base,duration:22.3,status:'ready',prepared_at:'2026-12-15T10:00:00Z',stage:'Ready to review',
    artifacts,source:{editor_workflow:true}};
  await page.route('**/api/profiles',route=>route.fulfill({json:[matchingVoice]}));
  await page.route('**/api/checkpoints',route=>route.fulfill({json:[]}));
  await page.route('**/api/revoice/**',route=>{
    const {pathname}=new URL(route.request().url());
    if(pathname===`${root}/status`)return route.fulfill({json:{media_ready:true,timeline_available:true,timeline_audio_tools:true,
      cleanup_modes:['standard'],languages:[{id:'en',name:'English'}]}});
    if(pathname===`${root}/projects`)return route.fulfill({json:[project]});
    if(pathname===projectPath)return route.fulfill({json:project});
    if(pathname===`${projectPath}/timeline`)return route.fulfill({json:timeline});
    if(pathname.includes('/waveform/'))return route.fulfill({json:{duration:22.3,peaks:[.2,.5,.1,.4]}});
    if(pathname===source.url)return playWaveFixture(route,silentWav(23));
    return route.fulfill({status:404});
  });
  await page.setViewportSize({width:1280,height:720});
  await page.goto(`${app}?project=clip`);
  await expect(page.locator('body')).toHaveClass(/\btimeline-ready\b/);
  return page.getByRole('region',{name:'Dub editor'});
}

function pageOverflow(page: Page){
  return page.evaluate(()=>{
    const root=document.documentElement;
    return Math.max(root.scrollHeight-root.clientHeight,root.scrollWidth-root.clientWidth);
  });
}

test('recovers focused timing edits and falls back to the saved timeline if a local line is damaged',async({page})=>{
  const editor=await mockDenseEditor(page);
  await editor.locator('.timeline-clip').first().click();
  const start=editor.getByLabel('Timeline start (seconds)');
  await start.fill('0.425');
  await expect(start).toBeFocused();
  await page.reload();
  await expect(start).toHaveValue('0.425');
  await expect(editor.getByRole('button',{name:'Save changes'})).toBeEnabled();
  await page.evaluate(()=>{
    const key='yap:revoice:v1:timeline:clip';
    const copy=JSON.parse(localStorage.getItem(key)!);
    copy.regions[0].lines[0].target_text=null;
    localStorage.setItem(key,JSON.stringify(copy));
  });
  await page.reload();
  await expect(page.locator('#draft-notice')).toContainText('damaged');
  await expect(page.getByRole('button',{name:'Download recovery copy'})).toBeVisible();
  await expect(start).toHaveValue('0.3');
  await expect(editor.getByRole('button',{name:'Save changes'})).toBeDisabled();
});

test('keeps the editor and review actions in the viewport when tracks and scripts overflow',async({page},testInfo)=>{
  const editor=await mockDenseEditor(page);
  const scroll=editor.locator('#timeline-scroll');
  const ruler=scroll.locator('.timeline-ruler');
  const first=scroll.locator('.timeline-row').first();
  const confirm=editor.getByRole('button',{name:'Confirm tracks'});
  await expect(editor.locator('.timeline-screen')).toBeInViewport({ratio:.95});
  await expect(first).toBeInViewport({ratio:.95});
  await expect(confirm).toBeInViewport({ratio:.95});
  expect(await pageOverflow(page)).toBeLessThanOrEqual(2);
  if(process.env.MYMIO_REVOICE_SCREENSHOT){
    await page.screenshot({path:testInfo.outputPath('editor-desktop.png')});
  }

  await first.locator('.timeline-clip').click();
  const inspector=editor.locator('#timeline-inspector');
  await expect(inspector.getByRole('heading',{name:'Region settings'})).toBeVisible();
  expect(await inspector.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(2);
  const divider=editor.getByRole('separator',{name:'Resize preview and timeline'});
  const previewBefore=await editor.locator('.timeline-editor-grid').evaluate(element=>element.clientHeight);
  await divider.press('ArrowUp');
  expect(await editor.locator('.timeline-editor-grid').evaluate(element=>element.clientHeight)).toBeLessThan(previewBefore);

  await editor.getByRole('button',{name:'Zoom in timeline'}).click();
  const axes=await scroll.evaluate(element=>{
    element.scrollBy({left:220,top:240});
    return {x:element.scrollLeft,y:element.scrollTop};
  });
  expect(axes.x).toBeGreaterThan(0);
  expect(axes.y).toBeGreaterThan(0);
  const [scrollBox,rulerBox,labelBox]=await Promise.all([scroll.boundingBox(),ruler.boundingBox(),ruler.locator('.timeline-label').boundingBox()]);
  expect(Math.abs(rulerBox!.y-scrollBox!.y)).toBeLessThanOrEqual(2);
  expect(Math.abs(labelBox!.x-scrollBox!.x)).toBeLessThanOrEqual(2);
  await expect(confirm).toBeInViewport({ratio:.95});
  expect(await pageOverflow(page)).toBeLessThanOrEqual(2);

  await editor.getByRole('button',{name:'Script and render'}).click();
  const script=editor.locator('#timeline-script-rows');
  const generate=editor.getByRole('button',{name:'Generate dub'});
  await expect(generate).toBeInViewport({ratio:.95});
  await expect(script.locator('.timeline-script-row')).toHaveCount(20);
  const scriptOffset=await script.evaluate(element=>{
    element.scrollTop=element.scrollHeight;
    return element.scrollTop;
  });
  expect(scriptOffset).toBeGreaterThan(0);
  await expect(generate).toBeInViewport({ratio:.95});
  expect(await pageOverflow(page)).toBeLessThanOrEqual(2);

  await page.setViewportSize({width:1024,height:600});
  await expect(generate).toBeInViewport({ratio:.95});
  await editor.getByRole('button',{name:'Audio timeline',exact:true}).click();
  await expect(confirm).toBeInViewport({ratio:.95});
  await expect(ruler.locator('.timeline-label')).toBeInViewport({ratio:.95});
  expect(await pageOverflow(page)).toBeLessThanOrEqual(2);
});

test('opens saved stages without shifting the editor playhead or extending the document',async({page})=>{
  const editor=await mockDenseEditor(page);
  const playhead=editor.getByRole('slider',{name:'Timeline playhead'});
  await playhead.evaluate((input: HTMLInputElement)=>{
    input.value='6.4';
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await expect(playhead).toHaveValue('6.4');
  await page.getByRole('button',{name:'Files & downloads',exact:true}).click();
  const files=page.getByRole('dialog',{name:'Files & downloads'});
  await expect(files).toBeInViewport({ratio:.95});
  await files.getByRole('button',{name:'Preview Saved audio version 25'}).scrollIntoViewIfNeeded();
  await expect(files).toBeInViewport({ratio:.95});
  expect(await pageOverflow(page)).toBeLessThanOrEqual(2);

  await page.keyboard.press('Escape');
  await expect(files).toBeHidden();
  await expect(playhead).toHaveValue('6.4');
  await expect(editor.getByRole('button',{name:'Confirm tracks'})).toBeInViewport({ratio:.95});
});
