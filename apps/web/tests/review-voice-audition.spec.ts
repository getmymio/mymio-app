import {expect,test} from '@playwright/test';
import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';
import {checkpoint,HEART} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

const reviewId='b'.repeat(32);
const trialKey=`mymio:review-audition:v1:${HEART}`;
const sandboxKey=`mymio:speech-sandbox:v1:${HEART}`;
const previewKey=`mymio:review-preview:v1:${HEART}`;
const script='Dziękuję. Gramy dalej!';
const settings={generation:{...NATIVE_GENERATION_DEFAULTS,seed:42,language_id:'pl',num_step:24},speed:1.1};
const trial={reviewId,revision:3,profileId:'sandbox-voice',text:script,language:'pl',settings,
  delivery:{profileId:'sandbox-voice',referenceId:'regular',checkpointId:'omnivoice',speed:1,
    phrases:[{text:'Dziękuję. ',reference_id:'regular',speed:1,emotion:'neutral',speech_type:'normal',intonation:'statement',pause_after_ms:250},
      {text:'Gramy dalej!',reference_id:'excited',speed:1.2,emotion:'happy',speech_type:'shout',intonation:'exclamation',pause_after_ms:0}]}};
const sandbox=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/sandbox/';

test('private audition preserves the marked script and delivery, isolates the draft and reuses the completed reading on reload',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  let revision=4;
  await page.route(HEART+'/api/audio-review/sessions/'+reviewId,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},
    json:{id:reviewId,revision,context:{expected_text:script},recommendation:{...settings,based_on_revision:revision}}}));
  await page.goto(sandbox+'?tab=tts');
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('Keep this unrelated message.');
  const original=await page.evaluate(({key,trialKey,trial})=>{
    sessionStorage.setItem(trialKey,JSON.stringify(trial));return sessionStorage.getItem(key);
  },{key:sandboxKey,trialKey,trial});
  await page.goto(sandbox+'?tab=tts&trial=review');
  await expect(page.getByRole('heading',{name:'Test the proposed voice settings'})).toBeVisible();
  const generate=page.getByRole('button',{name:'Generate comparison reading'});
  await generate.click();
  await expect(page.getByRole('alert').filter({hasText:'The review or proposed settings changed'})).toBeVisible();
  expect(fixture.liveRequests.filter(r=>r.path==='/api/synthesize')).toHaveLength(0);
  revision=3;
  await generate.click();
  await expect(page.getByLabel('Proposed settings reading')).toBeVisible();
  const renders=fixture.liveRequests.filter(r=>r.path==='/api/synthesize');
  expect(renders).toHaveLength(1);
  expect(renders[0].body).toMatchObject({text:script,profile_id:'sandbox-voice',speed:1.1,generation:settings.generation,align_words:false,
    segments:[{text:'Dziękuję. ',reference_id:'regular',speed:1.1,pause_after_ms:250},{text:'Gramy dalej!',reference_id:'excited',speed:1.32,intonation:'exclamation'}]});
  expect(fixture.requests).toEqual([]);
  expect(await page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)!),previewKey)).toMatchObject({review_id:reviewId,review_revision:3,text:script,profile_id:'sandbox-voice'});
  expect(await page.evaluate(key=>sessionStorage.getItem(key),sandboxKey)).toBe(original);
  await page.reload();
  await expect(page.getByLabel('Proposed settings reading')).toBeVisible();
  expect(fixture.liveRequests.filter(r=>r.path==='/api/synthesize')).toHaveLength(1);
  await page.getByRole('link',{name:'Open the usual voice test'}).click();
  await expect(page.getByRole('textbox',{name:'Sandbox message'})).toHaveValue('Keep this unrelated message.');
});

test('a Fish proposal preserves mood, acting cues and seed while comparing the proposed pace',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  const model='fish-drama3';
  const headers={'Access-Control-Allow-Origin':'*'};
  fixture.profiles[0].checkpoint_id=model;
  const fishSettings={generation:{...NATIVE_GENERATION_DEFAULTS,seed:42,language_id:'pl'},speed:1.12};
  const fishTrial={...trial,checkpointId:model,settings:fishSettings,delivery:{...trial.delivery,checkpointId:model,
    mood:'playful',mood_intensity:80,phrases:[{...trial.delivery.phrases[0],acting_cue:'dry_teasing'},trial.delivery.phrases[1]]}};
  await page.route(HEART+'/api/health',route=>route.fulfill({headers,json:{status:'ok',engine_available:true,omnivoice_available:false,fish_drama3_available:true,training_available:false,ffmpeg_available:true,device:'cpu'}}));
  await page.route(HEART+'/api/checkpoints',route=>route.fulfill({headers,json:[{...checkpoint,id:model,name:'Fish Audio Drama 3',model:'Fish Audio Drama 3'}]}));
  await page.route(HEART+'/api/audio-review/sessions/'+reviewId,route=>route.fulfill({headers,json:{
    id:reviewId,revision:3,context:{expected_text:script,profile_id:'sandbox-voice',checkpoint_id:model},
    recommendation:{...fishSettings,checkpoint_id:model,based_on_revision:3},
  }}));
  await page.addInitScript(({key,value})=>{if(!sessionStorage.getItem(key))sessionStorage.setItem(key,JSON.stringify(value));},{key:trialKey,value:fishTrial});

  await page.goto(sandbox+'?tab=tts&trial=review');
  await page.getByRole('button',{name:'Generate comparison reading'}).click();
  await expect(page.getByLabel('Proposed settings reading')).toBeVisible();
  const synthesis=fixture.liveRequests.filter(request=>request.path==='/api/synthesize');
  expect(synthesis).toHaveLength(1);
  expect(synthesis[0].body).toMatchObject({checkpoint_id:model,text:script,speed:1.12,
    generation:{seed:42,language_id:'pl',duration:null},align_words:false,mood:'playful',mood_intensity:80,
    segments:[{acting_cue:'dry_teasing',text:'Dziękuję. '},{text:'Gramy dalej!'}]});
  expect(await page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)!),previewKey)).toMatchObject({checkpoint_id:model,speed:1.12,review_revision:3});
  expect(fixture.requests).toEqual([]);
});

test('a new browser without a private test gets a direct route back to review and does no work',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  await page.goto(sandbox+'?tab=tts&trial=review');
  await expect(page.getByText('Open a proposal in My Voices', {exact:false})).toBeVisible();
  await expect(page.getByRole('link',{name:'Return to audio review'})).toHaveAttribute('href',/voices\/\?section=review$/);
  expect(fixture.requests).toEqual([]);
  expect(fixture.liveRequests).toEqual([]);
});
