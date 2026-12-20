import {test,expect,type Page} from '@playwright/test';
import {mkdirSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';
import {annotationProblem,parseReviewTimestamp,reviewTimestamp,type ReviewConfig,type ReviewSession} from '../src/lib/audio-generation-review';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {HEART,silentWav} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const taxonomy=JSON.parse(readFileSync(resolve(__dirname,'../../../core/mymio_heart/audio_review_issues.json'),'utf8'));
const verification=resolve(__dirname,'../../../.runtime/verification/audio-review-2026-11-15');
mkdirSync(verification,{recursive:true});
const identifier='a'.repeat(32),script='Cześć wszystkim! Dziękuję za świetny stream.';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,DELETE,OPTIONS'};
const complete=(kind:string)=>({id:`audio-review-${kind}`,kind:`audio_review_${kind}`,status:'complete',progress:100,message:'The review task is ready.',eta_seconds:null,result:{}});

async function mockReview(page:Page){
  const heart=await mockSpeechSandbox(page);
  const requests:Array<{path:string;method:string;body:Record<string,unknown>}>=[];
  const config:ReviewConfig={...taxonomy,capabilities:{upload_max_bytes:64*1024*1024,max_seconds:300,reference_max_seconds:30},model:{id:'ccore-qwen3.5-4b-3d-coder-q4',name:'Qwen3.5 4B 3D Coder',status:'available',runtime_available:false,size_bytes:2500000000}};
  let session:ReviewSession={id:identifier,revision:0,generated:{audio_url:`/api/audio-review/sessions/${identifier}/generated.wav`,duration:12,name:'generated.wav'},reference:{audio_url:`/api/audio-review/sessions/${identifier}/reference.wav`,duration:1,name:'reference.wav'},context:{settings_known:false,expected_text:script},issues:[],analysis:{waveform:{duration:12,peaks:[.1,.2,.8,.3,0,0,.8,.4],resolution_seconds:1.5},flags:[{id:'measured-gap',issue_id:'gap_long',start:3,end:5,message:'A quiet interval needs listening review.',evidence:{duration_seconds:2},source:'signal',severity:'review',confidence:'measured',target:'generated'}],reference_flags:[{id:'reference-clip',issue_id:'clipping',start:.1,end:.3,message:'Reference-only finding.',source:'signal',severity:'review',confidence:'measured',target:'reference'}],tools:[{id:'signal',label:'Signal measurements',status:'complete',message:'Measured the complete recording.'},{id:'asr',label:'Word accuracy',status:'unavailable',message:'The local speech-recognition tool is not installed.'}]},analysis_job:complete('analyse'),recommendation:null};
  const control={saveError:false,uploadedGenerated:false,uploadedReference:false};
  await page.route(`${HEART}/api/audio-review/**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    const json=(value:unknown,status=200)=>route.fulfill({headers,status,json:value});
    if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(path.endsWith('.wav')){
      const wav=silentWav(path.includes('reference')?1:12);
      const range=/^bytes=(\d+)-(\d*)$/.exec(request.headers().range??'');
      const start=range?Number(range[1]):0,end=range?.[2]?Math.min(wav.length-1,Number(range[2])):wav.length-1;
      await route.fulfill({status:range?206:200,headers:{...headers,'Accept-Ranges':'bytes','Content-Length':String(end-start+1),...(range?{'Content-Range':`bytes ${start}-${end}/${wav.length}`}:{})},contentType:'audio/wav',body:wav.subarray(start,end+1)});return;
    }
    if(path.endsWith('/config')){requests.push({path,method:'GET',body:{}});await json(config);return;}
    if(path==='/api/audio-review/sessions'&&request.method()==='POST'){
      const multipart=request.postDataBuffer()!.toString('utf8'),context=/name="context"\r\n\r\n([\s\S]*?)\r\n--/.exec(multipart);
      if(!context)throw new Error('The UI did not include review context.');
      control.uploadedGenerated=multipart.includes('name="generated"');
      control.uploadedReference=multipart.includes('name="reference"');
      session={...session,context:JSON.parse(context[1])};requests.push({path,method:'POST',body:session.context});await json(session,201);return;
    }
    if(request.method()==='GET'){await json(session);return;}
    if(request.method()==='DELETE'){requests.push({path,method:'DELETE',body:{}});await json({deleted:true});return;}
    const body=request.postDataJSON() as Record<string,unknown>;requests.push({path,method:request.method(),body});
    if(path.endsWith('/issues')){
      if(control.saveError){await json({detail:'Could not save right now. Your listening note is kept.'},503);return;}
      if(session.notes_revision!==undefined&&body.notes_revision!==session.notes_revision){await json({detail:'Saved notes changed.'},409);return;}
      session={...session,issues:body.issues as ReviewSession['issues'],revision:session.revision!+1,
        ...(session.notes_revision===undefined?{}:{notes_revision:session.notes_revision+1}),recommendation:null};await json(session);return;
    }
    if(path.endsWith('/analyse')){session={...session,revision:session.revision!+1,recommendation:null};await json(complete('analyse'));return;}
    if(path.endsWith('/recommend')){
      session={...session,recommendation:{generation:{...NATIVE_GENERATION_DEFAULTS,num_step:64},speed:1,changes:[{key:'num_step',before:session.context.settings_known?32:null,after:64,reason:'A controlled private test may improve artifacts; compare the voice before keeping it.'}],actions:[{title:'Check the reference',detail:'Listen for another speaker or a noisy breath in the source recording.'}],warnings:['This proposal has not been auditioned.'],limitations:['The text model receives evidence and listening notes, not the WAV.'],source:body.use_model?'model':'rules',base_settings_known:session.context.settings_known,speed_known:session.context.settings_known&&session.context.speed!=null,based_on_revision:session.revision}};
      await json(complete('recommend'));return;
    }
    await json({detail:'Unexpected audio-review request.'},404);
  });
  return {heart,requests,config,control,get session(){return session;}};
}

async function startUploadReview(page:Page,voiceId='',useAI=false){
  await expect(page.getByRole('combobox',{name:'What would you like to test?'})).toBeEnabled();
  await page.goto(livePrefix+'/voices/?section=review');
  await expect(page.getByRole('tab',{name:'Review generated audio',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('heading',{name:'Review and tune generated speech',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Hide audio review',exact:true})).toHaveCount(0);
  await page.getByLabel('Generated speech WAV',{exact:true}).setInputFiles({name:'generated.wav',mimeType:'audio/wav',buffer:silentWav(12)});
  await page.getByLabel('Original cloning reference WAV',{exact:true}).setInputFiles({name:'reference.wav',mimeType:'audio/wav',buffer:silentWav(1)});
  await page.getByRole('textbox',{name:'Audio review expected text',exact:true}).fill(script);
  await page.getByRole('combobox',{name:'Audio review language',exact:true}).selectOption('pl');
  if(voiceId)await page.getByRole('combobox',{name:'Audio review saved voice',exact:true}).selectOption(voiceId);
  await page.getByRole('button',{name:'Start audio review',exact:true}).click();
  await expect(page.getByRole('heading',{name:'2. Listen and inspect automatic flags',exact:true})).toBeVisible();
  const adviser=page.getByRole('checkbox',{name:'Ask the local Qwen model to explain and refine the proposal',exact:true});
  await expect(adviser).toBeChecked();
  if(!useAI)await adviser.uncheck();
}

test('supports precise time syntax and point annotations without accepting reversed or out-of-file ranges',()=>{
  expect(parseReviewTimestamp('00:03.125')).toBe(3.125);
  expect(parseReviewTimestamp('3.125')).toBe(3.125);
  expect(parseReviewTimestamp('1:02.5')).toBe(62.5);
  expect(parseReviewTimestamp('00:60.100')).toBeNull();
  expect(parseReviewTimestamp('NaN')).toBeNull();
  expect(reviewTimestamp(59.9996)).toBe('01:00.000');
  expect(annotationProblem('3.125','3.125',12,['gap_long'])).toBeNull();
  expect(annotationProblem('3.125','3.124',12,['gap_long'])).toContain('at or after');
  expect(annotationProblem('12.002','12.002',12,['gap_long'])).toContain('inside');
});

test('starts a fresh recommendation after the previous result was acknowledged',async({page})=>{
  const fixture=await mockReview(page);
  await page.goto(livePrefix+'/sandbox/?tab=tts');
  await startUploadReview(page);
  const suggest=page.getByRole('button',{name:'Suggest generation settings',exact:true});
  const proposal=page.getByRole('region',{name:'Proposed generation settings',exact:true});
  await suggest.click();
  await expect(proposal).toBeVisible();
  await suggest.click();
  await expect(proposal).toBeVisible();
  const requests=fixture.requests.filter(item=>item.path.endsWith('/recommend'));
  expect(requests).toHaveLength(2);
  expect(requests.map(item=>item.body.request_id)).toEqual([expect.stringMatching(/^[a-f0-9]{32}$/),expect.stringMatching(/^[a-f0-9]{32}$/)]);
  expect(requests[0].body.request_id).not.toEqual(requests[1].body.request_id);
});

test('keeps automatic flags separate and prepares a private baseline without overwriting an existing draft',async({page})=>{
  const fixture=await mockReview(page);await page.goto(livePrefix+'/sandbox/?tab=tts');
  await expect(page.getByRole('combobox',{name:'What would you like to test?'})).toBeEnabled();
  expect(fixture.requests).toEqual([]);
  await startUploadReview(page);
  expect(fixture.session.context).toMatchObject({settings_known:false,expected_text:script,language:'pl'});
  await expect(page.getByRole('region',{name:'Saved listening notes',exact:true})).toContainText('No confirmed listening notes yet');
  await page.getByRole('button',{name:'Use as a listening note',exact:true}).click();
  await expect(page.getByRole('heading',{name:'3. Mark what sounds wrong',exact:true})).toBeFocused();
  await page.getByRole('textbox',{name:'Issue start timestamp',exact:true}).fill('00:03.125');
  await page.getByRole('textbox',{name:'Issue end timestamp',exact:true}).fill('4.875');
  await page.getByRole('textbox',{name:'Audio issue listening note',exact:true}).fill('Przerwa przed słowem brzmi nienaturalnie.');
  await page.getByRole('button',{name:'Save timestamped notes',exact:true}).click();
  await expect(page.getByRole('region',{name:'Saved listening notes',exact:true})).toContainText('Przerwa przed słowem');
  await page.locator('.audio-review-categories').scrollIntoViewIfNeeded();
  await page.screenshot({path:resolve(verification,'desktop-review.png')});
  expect(fixture.requests.find(item=>item.path.endsWith('/issues'))?.body).toMatchObject({revision:0,issues:[{issue_id:'gap_long',start:3.125,end:4.875,severity:'moderate'}]});
  await page.getByRole('button',{name:'Suggest generation settings',exact:true}).click();
  await expect(page.getByRole('region',{name:'Proposed generation settings',exact:true})).toContainText('new test baseline');
  const existing=await page.evaluate(()=>sessionStorage.getItem('mymio:speech-sandbox:v1:http://127.0.0.1:8765'));
  const prepare=page.getByRole('button',{name:'Prepare a private baseline test',exact:true});
  await expect(prepare).toBeDisabled();
  await page.getByRole('combobox',{name:'Voice for saved generation settings',exact:true}).selectOption('sandbox-voice');
  await prepare.click();
  await expect(page.getByRole('button',{name:'Private test ready',exact:true})).toBeDisabled();
  await expect(page.getByRole('link',{name:'Open private listening test',exact:true})).toHaveAttribute('href',/\/sandbox\/\?tab=tts&trial=review$/);
  await page.getByRole('link',{name:'Open private listening test',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Test the proposed voice settings',exact:true})).toBeVisible();
  expect(fixture.heart.liveRequests).toEqual([]);
  await page.getByRole('button',{name:'Generate comparison reading',exact:true}).click();
  await expect(page.getByLabel('Proposed settings reading')).toBeVisible();
  const renders=fixture.heart.liveRequests.filter(request=>request.path==='/api/synthesize');
  expect(renders).toHaveLength(1);
  expect(renders[0].body).toMatchObject({text:script,profile_id:'sandbox-voice',generation:{num_step:64,language_id:'pl'}});
  await page.getByRole('link',{name:'Return to audio review',exact:true}).click();
  await page.getByRole('button',{name:'Compare latest sandbox preview',exact:true}).click();
  const original=page.getByLabel('Comparison original audio');
  const candidate=page.getByLabel('Comparison candidate audio');
  await original.evaluate(node=>(node as HTMLAudioElement).play());
  await candidate.evaluate(node=>(node as HTMLAudioElement).play());
  await expect.poll(()=>original.evaluate(node=>(node as HTMLAudioElement).paused)).toBe(true);
  await expect.poll(()=>candidate.evaluate(node=>(node as HTMLAudioElement).currentTime)).toBeGreaterThan(0);
  await page.getByText('Blind or volume-matched listening',{exact:true}).click();
  await page.getByRole('checkbox',{name:'Hide labels and shuffle readings'}).check();
  await expect(page.getByRole('button',{name:'Reading A',exact:true})).toBeVisible();
  const draft=await page.evaluate(()=>sessionStorage.getItem('mymio:speech-sandbox:v1:http://127.0.0.1:8765'));
  expect(draft).toBe(existing);
  expect(fixture.requests.filter(item=>item.path.endsWith('/recommend')).map(item=>item.body.use_model)).toEqual([false]);
  expect(fixture.heart.liveRequests).toHaveLength(1);
  expect(fixture.heart.requests).toEqual([]);
});

test('listening issue guides follow all nine categories and preserve an unfinished note',async({page})=>{
  const fixture=await mockReview(page);
  await page.goto(livePrefix+'/voices/?section=review');
  await page.getByRole('button',{name:'Upload generated WAV',exact:true}).click();
  await page.getByRole('button',{name:'Show me how',exact:true}).click();
  const sourceGuide=page.locator('dialog[open][aria-labelledby="screen-walkthrough-title"]');
  await expect(sourceGuide.locator('.screen-tour')).toHaveAttribute('data-tour','voices-review-upload');
  await sourceGuide.getByRole('button',{name:'Close walkthrough',exact:true}).click();
  await page.goto(livePrefix+'/sandbox/?tab=tts');
  await startUploadReview(page);
  const note=page.getByRole('textbox',{name:'Audio issue listening note',exact:true});
  await note.fill('Check this moment again.');
  const before=fixture.requests.filter(item=>item.method!=='GET').length;
  const categories=page.getByRole('group',{name:'Audio issue categories',exact:true});
  for(const group of fixture.config.groups){
    await categories.getByRole('button',{name:new RegExp('^'+group.label)}).click();
    await page.getByRole('button',{name:'Show me how',exact:true}).click();
    const walkthrough=page.locator('dialog[open][aria-labelledby="screen-walkthrough-title"]');
    await expect(walkthrough.locator('.screen-tour')).toHaveAttribute('data-tour','voices-review-'+group.id);
    await expect(walkthrough.getByRole('img')).toBeVisible();
    await walkthrough.getByRole('button',{name:'Close walkthrough',exact:true}).click();
  }
  await expect(note).toHaveValue('Check this moment again.');
  expect(fixture.requests.filter(item=>item.method!=='GET')).toHaveLength(before);
});

test('shows the complete searchable taxonomy, preserves failed notes, bounds detailed checks and requires explicit model setup',async({page})=>{
  const fixture=await mockReview(page);await page.goto(livePrefix+'/sandbox/?tab=tts');await startUploadReview(page);
  await expect(page.getByRole('group',{name:'Audio issue categories',exact:true}).getByRole('button')).toHaveCount(9);
  await page.getByRole('searchbox',{name:'Search audio issue cards',exact:true}).fill('laughter');
  await expect(page.getByRole('group',{name:'Choose audio issues',exact:true})).toBeVisible();
  await expect(page.locator('.audio-review-issue-grid input[type=checkbox]')).not.toHaveCount(0);
  await expect(page.locator('.audio-review-issue-grid select')).toHaveCount(0);
  await page.getByRole('button',{name:'Use as a listening note',exact:true}).click();
  await page.getByRole('textbox',{name:'Issue start timestamp',exact:true}).fill('03.001');
  await page.getByRole('textbox',{name:'Issue end timestamp',exact:true}).fill('03.001');
  await page.getByRole('textbox',{name:'Audio issue listening note',exact:true}).fill('Podwójny oddech w tym miejscu.');
  fixture.control.saveError=true;
  await page.getByRole('button',{name:'Save timestamped notes',exact:true}).click();
  await expect(page.locator('.audio-generation-review').getByRole('alert')).toContainText('Your listening note is kept');
  await expect(page.getByRole('textbox',{name:'Audio issue listening note',exact:true})).toHaveValue('Podwójny oddech w tym miejscu.');
  fixture.control.saveError=false;await page.getByRole('button',{name:'Save timestamped notes',exact:true}).click();
  await expect(page.getByRole('region',{name:'Saved listening notes',exact:true})).toContainText('Podwójny oddech');
  await expect(page.getByRole('textbox',{name:'Audio issue listening note',exact:true})).toHaveAttribute('maxlength','500');
  await page.getByText('Speech, words and background checks',{exact:true}).click();
  await page.getByRole('radio',{name:'Interval in the timestamp fields below',exact:true}).check();
  await page.getByRole('textbox',{name:'Issue start timestamp',exact:true}).fill('00:09.125');
  await page.getByRole('textbox',{name:'Issue end timestamp',exact:true}).fill('00:11.875');
  await page.getByRole('textbox',{name:'Exact words in detailed check interval',exact:true}).fill('Dziękuję za świetny stream.');
  await page.getByRole('button',{name:'Run available speech and background checks',exact:true}).click();
  await expect.poll(()=>fixture.requests.filter(item=>item.path.endsWith('/analyse')).length).toBe(1);
  expect(fixture.requests.find(item=>item.path.endsWith('/analyse'))?.body).toEqual({detailed:true,start:9.125,end:11.875,excerpt_text:'Dziękuję za świetny stream.'});
  await page.getByRole('checkbox',{name:'Ask the local Qwen model to explain and refine the proposal',exact:true}).check();
  await expect(page.getByRole('button',{name:'Download settings model',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Suggest generation settings',exact:true})).toBeDisabled();
  await expect(page.getByText('It does not listen to the WAV directly.',{exact:false})).toBeVisible();
  expect(fixture.heart.liveRequests).toEqual([]);
  await page.getByText('Compare the cloning reference',{exact:true}).click();
  await expect(page.getByText('Reference-only finding.',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Jump in reference',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Issue start timestamp',exact:true})).toHaveValue('00:09.125');
});

for(const localCopy of [true,false])test(`captures the actual sandbox output settings and rejects the original comparison (server preview copy ${localCopy})`,async({page})=>{
  const fixture=await mockReview(page);
  fixture.config.capabilities.local_preview_copy=localCopy;
  fixture.heart.control.receipt.language='en';
  const generation={...NATIVE_GENERATION_DEFAULTS,num_step:16,seed:4321};
  await page.route(url=>url.origin===HEART&&url.pathname==='/api/sandbox/render',async route=>route.fulfill({headers,json:{id:'captured-preview',audio_url:'/api/audio/captured-preview.wav',duration:12,sample_rate:24000,delivery_plan:{generation,speed:1.15,segments:[],...(localCopy?{language:'pl'}:{})},run_id:'sandbox-1',private:true}}));
  await page.goto(livePrefix+'/sandbox/?tab=tts');await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill(script);
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Review this audio',exact:true}).click();
  await page.getByRole('button',{name:'Use ready sandbox preview',exact:true}).click();
  await page.getByLabel('Original cloning reference WAV',{exact:true}).setInputFiles({name:'reference.wav',mimeType:'audio/wav',buffer:silentWav(1)});
  const previewFetches:string[]=[];
  page.on('request',request=>{if(request.url().endsWith('/api/audio/captured-preview.wav'))previewFetches.push(request.url());});
  await page.getByRole('button',{name:'Start audio review',exact:true}).click();
  await expect(page.getByRole('heading',{name:'2. Listen and inspect automatic flags',exact:true})).toBeVisible();
  expect(previewFetches).toHaveLength(localCopy?0:1);
  expect(fixture.session.context.source_preview_id).toBe(localCopy?'captured-preview':undefined);
  expect(fixture.control.uploadedGenerated).toBe(!localCopy);expect(fixture.control.uploadedReference).toBe(true);
  expect(fixture.session.context).toMatchObject({expected_text:script,language:localCopy?'pl':'en',settings_known:true,speed:1.15,generation:{num_step:16,seed:4321}});
  await expect(page.getByRole('button',{name:'Compare latest sandbox preview',exact:true})).toBeDisabled();
  await page.getByRole('checkbox',{name:'Ask the local Qwen model to explain and refine the proposal',exact:true}).uncheck();
  await page.getByRole('button',{name:'Suggest generation settings',exact:true}).click();
  await expect(page.getByRole('button',{name:'Prepare private listening test',exact:true})).toBeEnabled();
  await expect(page.getByRole('button',{name:'Prepare a private baseline test',exact:true})).toHaveCount(0);
});

test('restores the original preview identity and only enables A/B for the test of this review revision',async({page})=>{
  const fixture=await mockReview(page);
  const voice=fixture.heart.profiles[0];
  await page.goto(livePrefix+'/sandbox/?tab=tts');
  await startUploadReview(page,voice.id);
  await page.getByRole('button',{name:'Suggest generation settings',exact:true}).click();
  await expect(page.getByRole('region',{name:'Proposed generation settings'})).toBeVisible();
  Object.assign(fixture.session.context,{source_preview_id:'original-take'});
  const preview={id:'original-take',audio_url:'/api/audio/original-take.wav',duration:12,profile_id:voice.id,text:script,settings_known:true,review_id:identifier,review_revision:0,speed:1.3,generation:{...NATIVE_GENERATION_DEFAULTS,num_step:64,language_id:'pl'}};
  const compare=page.getByRole('button',{name:'Compare latest sandbox preview',exact:true});
  async function restore(candidate:typeof preview){
    await page.evaluate(value=>sessionStorage.setItem('mymio:review-preview:v1:http://127.0.0.1:8765',JSON.stringify(value)),candidate);
    await page.goto(livePrefix+'/voices/?section=review');
    await expect(page.getByRole('heading',{name:'2. Listen and inspect automatic flags',exact:true})).toBeVisible();
  }
  await restore(preview);await expect(compare).toBeDisabled();
  await restore({...preview,id:'candidate',review_revision:1});await expect(compare).toBeDisabled();
  await restore({...preview,id:'old-proposal-same-revision',generation:{...preview.generation,num_step:32}});await expect(compare).toBeDisabled();
  await restore({...preview,id:'other-test',review_id:'b'.repeat(32)});await expect(compare).toBeDisabled();
  await restore({...preview,id:'right-test',audio_url:'/api/audio/right-test.wav'});await expect(compare).toBeEnabled();
  await compare.click();await expect(page.getByLabel('Comparison candidate audio')).toHaveAttribute('src',/right-test\.wav$/);
});

test('auditions a point note with surrounding speech and releases previous input on clearing a review',async({page})=>{
  const fixture=await mockReview(page);await page.goto(livePrefix+'/sandbox/?tab=tts');await startUploadReview(page,'sandbox-voice');
  await page.getByRole('textbox',{name:'Issue start timestamp'}).fill('1.250');
  await page.getByRole('textbox',{name:'Issue end timestamp'}).fill('1.250');
  const player=page.getByLabel('Original generated speech',{exact:true});
  await expect.poll(()=>player.evaluate(node=>(node as HTMLAudioElement).readyState)).toBeGreaterThan(0);
  await page.getByRole('button',{name:'Play marked interval with context'}).click();
  await expect.poll(()=>player.evaluate(node=>(node as HTMLAudioElement).paused&&(node as HTMLAudioElement).currentTime)).toBeCloseTo(1.65,2);
  await page.getByRole('textbox',{name:'Audio issue listening note'}).fill('Leftover note');
  const clear=page.getByRole('button',{name:'Clear review copies and notes'});
  await clear.click();
  const dialog=page.getByRole('dialog',{name:'Clear this audio review?',exact:true});
  await dialog.getByRole('button',{name:'Keep review',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Audio issue listening note'})).toHaveValue('Leftover note');
  expect(fixture.requests.filter(request=>request.method==='DELETE')).toHaveLength(0);
  await clear.click();
  await dialog.getByRole('button',{name:'Clear copied audio and notes',exact:true}).click();
  await expect(page.getByRole('heading',{name:'1. Choose the audio and original context',exact:true})).toBeFocused();
  await expect(page.getByRole('textbox',{name:'Audio review expected text'})).toHaveValue('');
  await expect(page.getByRole('combobox',{name:'Audio review saved voice'})).toHaveValue('');
  await expect(page.getByLabel('Generated speech WAV',{exact:true})).toHaveValue('');
  await expect(page.getByLabel('Original cloning reference WAV',{exact:true})).toHaveValue('');
});

test('pauses review status polling on another My Voices tab and catches up when the user returns',async({page})=>{
  const fixture=await mockReview(page),task={...complete('analyse'),id:'review-active-job',status:'running' as const};
  fixture.session.active_job=task;
  let reads=0;
  await page.route(`${HEART}/api/jobs/${task.id}`,async route=>{reads++;await route.fulfill({headers,json:task});});
  await page.addInitScript(id=>sessionStorage.setItem('mymio:audio-review:v1:http://127.0.0.1:8765',id),identifier);
  await page.goto(livePrefix+'/voices/?section=review');
  await expect(page.getByRole('region',{name:'Audio review task'})).toBeVisible();
  await expect.poll(()=>reads).toBeGreaterThan(0);
  await page.locator('#voice-library-tab-voices').click();
  await expect(page.getByRole('region',{name:'Audio review task'})).toHaveCount(0);
  const pausedAt=reads;
  await page.waitForTimeout(1400); // Longer than the active review polling interval.
  expect(reads).toBe(pausedAt);
  await page.getByRole('tab',{name:'Review generated audio',exact:true}).click();
  await expect.poll(()=>reads).toBeGreaterThan(pausedAt);
  await page.evaluate(()=>{
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const backgroundReads=reads;
  await page.waitForTimeout(1400);
  expect(reads).toBe(backgroundReads);
  await page.evaluate(()=>{
    Reflect.deleteProperty(document,'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(()=>reads).toBeGreaterThan(backgroundReads);
});

test('shows signal findings early and lets a streamer save notes while detailed checks continue',async({page})=>{
  const fixture=await mockReview(page);
  const sessionPath='/api/audio-review/sessions/'+identifier;
  const report=fixture.session.analysis!;
  const task={...complete('analyse'),id:'progressive-analysis',status:'running',signal_ready:false};
  let snapshotReads=0;
  page.on('request',request=>{if(request.method()==='GET'&&new URL(request.url()).pathname===sessionPath)snapshotReads++;});
  await page.route(HEART+'/api/jobs/'+task.id,route=>route.fulfill({headers,json:task}));
  fixture.config.model.status='ready';fixture.config.model.runtime_available=true;
  Object.assign(fixture.session,{analysis:null,active_job:task,analysis_job:task,notes_revision:0});
  await page.setViewportSize({width:390,height:844});
  await page.goto(livePrefix+'/sandbox/?tab=tts');await startUploadReview(page,'sandbox-voice',true);
  const note=page.getByRole('textbox',{name:'Audio issue listening note'});
  const waveform=page.getByRole('button',{name:'Seek within generated speech waveform'});
  const adviser=page.getByRole('button',{name:'Suggest generation settings',exact:true});
  await expect(waveform).toHaveCount(0);
  await note.fill('Przed pierwszym słowem.');
  Object.assign(fixture.session,{revision:1,analysis:{...report,stage:'signal',tools:report.tools.slice(0,1)}});
  task.signal_ready=true;
  await expect(waveform).toBeVisible();
  await expect(page.getByText('Waveform ready.',{exact:false})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Signal flags · 1'})).toBeVisible();
  await expect(note).toHaveValue('Przed pierwszym słowem.');
  await expect(adviser).toBeDisabled();
  expect(snapshotReads).toBe(1);
  // New evidence revisions can arrive without any other person editing a note.
  fixture.session.revision=2;
  const useFlag=page.getByRole('button',{name:'Use as a listening note'});
  await useFlag.click();
  await expect(page.getByRole('alert').filter({hasText:'Save or cancel your current listening note'})).toBeVisible();
  await expect(note).toHaveValue('Przed pierwszym słowem.');
  await page.getByRole('button',{name:'Cancel note edit'}).click();
  await useFlag.click();
  await note.fill('Tu słyszę za długą pauzę.');
  await page.getByRole('button',{name:'Save timestamped notes'}).click();
  const savedNotes=page.getByRole('region',{name:'Saved listening notes'});
  await expect(savedNotes).toContainText('Tu słyszę za długą pauzę.');
  expect(fixture.requests.find(row=>row.path.endsWith('/issues'))?.body).toMatchObject({notes_revision:0,revision:1});
  await page.getByRole('button',{name:'Edit note',exact:true}).click();
  await note.fill('Moja niedokończona poprawka.');
  await page.waitForTimeout(1050); // The job can poll again without transferring the waveform.
  expect(snapshotReads).toBe(1);
  task.status='complete';
  Object.assign(fixture.session,{active_job:null,analysis:{...report,stage:'complete',flags:[]},revision:4});
  await expect(page.getByRole('heading',{name:'Automatic flags · 0'})).toBeVisible();
  await expect(savedNotes).toContainText('Tu słyszę za długą pauzę.');
  await expect(note).toHaveValue('Moja niedokończona poprawka.');
  await expect(adviser).toBeDisabled();
  await page.getByRole('button',{name:'Cancel note edit'}).click();
  await expect(adviser).toBeEnabled();
  expect(snapshotReads).toBe(2);
  expect(fixture.requests.filter(r=>r.path.endsWith('/analyse')||r.path.endsWith('/recommend'))).toEqual([]);
});

for(const status of ['failed','cancelled'] as const)test('keeps partial findings when detailed checks are '+status,async({page})=>{
  const fixture=await mockReview(page);
  const report=fixture.session.analysis!;
  const task={...complete('analyse'),id:'partial-analysis',status:'running',signal_ready:false};
  Object.assign(fixture.session,{active_job:task,analysis_job:task,notes_revision:0,analysis:null});
  fixture.config.model.status='ready';fixture.config.model.runtime_available=true;
  await page.route(HEART+'/api/jobs/'+task.id,route=>route.fulfill({headers,json:task}));
  function finish(){
    Object.assign(task,{status,signal_ready:true,message:status==='failed'?'Background model failed.':'Detailed checks stopped.'});
    Object.assign(fixture.session,{revision:1,active_job:null,analysis:{...report,stage:'signal'}});
  }
  await page.route(HEART+'/api/audio-review/jobs/'+task.id+'/cancel',route=>{finish();return route.fulfill({headers,json:task});});
  await page.goto(livePrefix+'/sandbox/?tab=tts');await startUploadReview(page,'sandbox-voice',true);
  if(status==='cancelled')await page.getByRole('button',{name:'Stop review task'}).click();else finish();
  await expect(page.getByRole('heading',{name:'Signal flags · 1'})).toBeVisible();
  await expect(page.getByRole('region',{name:'Audio review task'})).toContainText(task.message);
  await expect(page.getByText('The waveform and signal findings are available.',{exact:false})).toBeVisible();
  await expect(page.getByRole('button',{name:'Suggest generation settings'})).toBeEnabled();
  await page.reload();
  await expect(page.getByRole('region',{name:'Audio review task'})).toContainText(task.message);
  await expect(page.getByRole('heading',{name:'Signal flags · 1'})).toBeVisible();
  expect(fixture.requests.filter(r=>r.path.endsWith('/recommend')||r.path.endsWith('/analyse'))).toEqual([]);
});

test('a concurrent listening note edit refreshes saved notes and preserves the local draft for retry',async({page})=>{
  const fixture=await mockReview(page);
  fixture.session.notes_revision=0;
  await page.goto(livePrefix+'/sandbox/?tab=tts');await startUploadReview(page);
  await page.getByRole('button',{name:'Use as a listening note'}).click();
  const note=page.getByRole('textbox',{name:'Audio issue listening note'});
  await note.fill('Sprawdź zakończenie.');
  Object.assign(fixture.session,{notes_revision:1,revision:2,issues:[{id:'other',start:1,end:2,severity:'minor',issue_id:'gap_long',note:'Another listener’s note.'}]});
  const save=page.getByRole('button',{name:'Save timestamped notes'});
  await save.click();
  await expect(page.getByRole('region',{name:'Saved listening notes'})).toContainText('Another listener’s note.');
  await expect(note).toHaveValue('Sprawdź zakończenie.');
  await save.click();
  await expect(page.getByRole('region',{name:'Saved listening notes'})).toContainText('Sprawdź zakończenie.');
  expect(fixture.session.issues.map(i=>i.note)).toEqual(['Another listener’s note.','Sprawdź zakończenie.']);
});

test('keeps the listening workflow usable in Simple view on a narrow screen and restores the saved review',async({page})=>{
  await mockReview(page);
  await page.setViewportSize({width:390,height:844});
  await page.goto(livePrefix+'/sandbox/?tab=tts');
  await page.getByRole('button',{name:'Simple',exact:true}).click();
  await startUploadReview(page);
  await page.getByRole('button',{name:'Use as a listening note',exact:true}).click();
  await page.getByRole('textbox',{name:'Issue start timestamp',exact:true}).fill('3.125');
  await page.getByRole('textbox',{name:'Issue end timestamp',exact:true}).fill('4.875');
  await page.getByRole('button',{name:'Save timestamped notes',exact:true}).click();
  await expect(page.getByRole('region',{name:'Saved listening notes',exact:true})).toContainText('00:03.125–00:04.875');
  expect(await page.locator('.audio-generation-review').evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  await page.locator('.audio-review-categories').scrollIntoViewIfNeeded();
  await page.screenshot({path:resolve(verification,'narrow-review.png')});
  await page.reload();
  await expect(page.getByRole('tab',{name:'Review generated audio',exact:true})).toBeEnabled();
  await page.getByRole('tab',{name:'Review generated audio',exact:true}).click();
  await expect(page.getByRole('region',{name:'Saved listening notes',exact:true})).toContainText('00:03.125–00:04.875');
  await expect(page.getByRole('button',{name:'Start audio review',exact:true})).toHaveCount(0);
});

test('runs Qwen only on explicit advice and reviews per-voice candidate settings in a modal before saving',async({page})=>{
  const fixture=await mockReview(page),voice=fixture.heart.profiles[0];
  fixture.config.model.status='ready';fixture.config.model.runtime_available=true;
  let settings={profile_id:voice.id,name:voice.name,generation:{...NATIVE_GENERATION_DEFAULTS},speed:1};
  const writes:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/profiles/${voice.id}/generation`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(route.request().method()==='PATCH'){
      const value=route.request().postDataJSON();writes.push(value);
      expect(value.expected_settings).toEqual({generation:settings.generation,speed:settings.speed});
      settings={...settings,generation:value.generation,speed:value.speed};
    }
    await route.fulfill({headers,json:settings});
  });
  await page.goto(livePrefix+'/sandbox/?tab=tts');await startUploadReview(page,'',true);
  await page.getByRole('combobox',{name:'Voice for saved generation settings',exact:true}).selectOption(voice.id);
  const suggestions=()=>fixture.requests.filter(item=>item.path.endsWith('/recommend'));
  expect(suggestions()).toEqual([]);
  await page.getByRole('checkbox',{name:'Ask the local Qwen model to explain and refine the proposal',exact:true}).check();
  expect(suggestions()).toEqual([]);
  await page.getByRole('button',{name:`Voice settings · ${voice.name}`,exact:true}).click();
  let dialog=page.getByRole('dialog',{name:`Voice settings · ${voice.name}`,exact:true});
  await expect(dialog).toBeVisible();
  await dialog.getByRole('spinbutton',{name:'Voice speaking speed',exact:true}).fill('1.1');
  expect(writes).toEqual([]);expect(suggestions()).toEqual([]);
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog).toContainText('Settings saved for');
  await expect(dialog.getByRole('button',{name:'Save settings',exact:true})).toBeDisabled();
  expect(writes).toHaveLength(1);expect(settings.speed).toBe(1.1);expect(suggestions()).toEqual([]);
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Suggest generation settings',exact:true}).click();
  await expect(page.getByRole('region',{name:'Proposed generation settings',exact:true})).toBeVisible();
  expect(suggestions()).toHaveLength(1);expect(suggestions()[0].body.use_model).toBe(true);
  await page.getByRole('button',{name:`Review new baseline for ${voice.name}`,exact:true}).click();
  dialog=page.getByRole('dialog',{name:`Voice settings · ${voice.name}`,exact:true});
  await expect(dialog.getByRole('spinbutton',{name:'Voice speaking speed',exact:true})).toHaveValue('1.1');
  expect(writes).toHaveLength(1);expect(settings.speed).toBe(1.1);
  await expect(dialog).toContainText('untested draft');
  await dialog.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(dialog).toContainText('Settings saved for');
  await expect(dialog.getByRole('button',{name:'Save settings',exact:true})).toBeDisabled();
  expect(writes).toHaveLength(2);expect(settings.speed).toBe(1.1);expect(suggestions()).toHaveLength(1);
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.reload();await expect(page.getByRole('tab',{name:'Review generated audio',exact:true})).toBeEnabled();
  await page.getByRole('tab',{name:'Review generated audio',exact:true}).click();
  await expect(page.getByRole('region',{name:'Proposed generation settings',exact:true})).toBeVisible();
  expect(suggestions()).toHaveLength(1);expect(writes).toHaveLength(2);
});

test('excludes the settings adviser from ordinary Sandbox model routing',async({page})=>{
  const fixture=await mockReview(page);
  fixture.heart.config.models.push({...fixture.heart.config.models[0],id:fixture.config.model.id,
    name:'Reserved settings adviser',audio_settings_adviser:true,automatic_selection_allowed:false,task_scope:'audio-review'});
  await page.goto(livePrefix+'/sandbox/?tab=tts');
  await expect(page.getByRole('combobox',{name:'What would you like to test?'})).toBeEnabled();
  await page.getByRole('button',{name:'Advanced',exact:true}).click();
  await page.getByRole('button',{name:'Options',exact:true}).click();
  await page.getByRole('dialog',{name:'Private test options',exact:true}).getByRole('tab',{name:'Text & pronunciation',exact:true}).click();
  await expect(page.locator('select option').filter({hasText:'Reserved settings adviser'})).toHaveCount(0);
  expect(await page.locator('select option').filter({hasText:'Small local model'}).count()).toBeGreaterThan(0);
  expect(fixture.requests.filter(item=>item.path.endsWith('/recommend'))).toEqual([]);
});

test('prepares the audio adviser engine in context without opening unrelated persona settings or requesting advice',async({page})=>{
  const fixture=await mockReview(page);fixture.config.model.status='ready';
  let installs=0;
  await page.route(`${HEART}/api/chat/runtime/install`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    installs++;fixture.config.model.runtime_available=true;
    await route.fulfill({headers,json:{id:'explicit-engine-install',kind:'chat:runtime',status:'complete',progress:100,
      eta_seconds:null,message:'Local engine ready.',result:{}}});
  });
  await page.goto(livePrefix+'/sandbox/?tab=tts');await startUploadReview(page,'',true);
  await expect(page.getByRole('button',{name:'Suggest generation settings',exact:true})).toBeDisabled();
  await expect(page.getByRole('link',{name:'AI companion',exact:true})).toHaveCount(0);
  expect(installs).toBe(0);
  await page.getByRole('button',{name:'Install local AI engine',exact:true}).click();
  await expect(page.getByRole('button',{name:'Suggest generation settings',exact:true})).toBeEnabled();
  expect(installs).toBe(1);
  expect(fixture.requests.filter(item=>item.path.endsWith('/recommend'))).toEqual([]);
});
