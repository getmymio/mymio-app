import {expect,test} from '@playwright/test';
import {checkpoint,HEART,liveSettings,mockHeart,reference} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import type {Job} from '../src/lib/api';
import {NATIVE_GENERATION_DEFAULTS} from '../src/components/omnivoice-controls';

const base=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const fish={...checkpoint,id:'fish-drama3',name:'Fish Audio Drama 3',model:'Fish Audio Drama 3'};
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET, POST, PUT, PATCH, OPTIONS'};
const fishOnlyHealth={status:'ok',engine_available:true,omnivoice_available:false,fish_drama3_available:true,training_available:false,ffmpeg_available:true,device:'cpu'};

test('Fish model setup can stop safely and resume the download',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  let job:Job&{stage:string}={id:'fish-download',kind:'download:fish-drama3',status:'running',progress:20,eta_seconds:null,message:'Downloading the model.',result:null,stage:'transfer'};
  let resumes=0;
  await page.route(HEART+'/api/jobs',route=>route.fulfill({headers,json:[job]}));
  await page.route(HEART+'/api/fish-drama3/status',route=>route.fulfill({headers,json:{
    available:false,installed:false,supported_platform:true,can_install:true,download_bytes:17_100_000_000,
  }}));
  await page.route(HEART+'/api/jobs/fish-download/cancel',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    job={...job,stage:'stopping',message:'Stopping setup and saving progress.'};
    return route.fulfill({headers,json:job});
  });
  await page.route(HEART+'/api/fish-drama3/install',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    resumes++;
    job={...job,id:'fish-resume',status:'running',stage:'transfer',message:'Resuming the download.'};
    return route.fulfill({headers,json:job,status:202});
  });
  await page.goto(base+'/models/');
  const setup=page.getByRole('region',{name:'Fish Audio Drama 3 setup'});
  await setup.getByRole('button',{name:'Stop Fish Audio setup'}).click();
  await expect(setup.getByRole('button',{name:'Stopping setup…'})).toBeDisabled();
  job={...job,status:'cancelled',stage:'stopped',message:'Start setup again to resume the download.'};
  await setup.getByRole('button',{name:'Resume Fish Audio setup'}).click();
  await expect(setup.getByText('Resuming the download.')).toBeVisible();
  expect(resumes).toBe(1);
});

test('Fish installs by request and a first voice can use it without changing the default model',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  const requests:unknown[]=[];
  let available=false;
  let job:Job|null=null;
  await page.route(HEART+'/api/checkpoints',route=>route.fulfill({headers,json:available?[checkpoint,fish]:[checkpoint]}));
  await page.route(HEART+'/api/jobs',route=>route.fulfill({headers,json:job?[job]:[]}));
  await page.route(HEART+'/api/fish-drama3/status',route=>route.fulfill({headers,json:{
    available,installed:available,supported_platform:true,can_install:!available,download_bytes:17_100_000_000,
    backend:available?'vulkan':null,message:available?'Ready':'The optional model is not installed.',
  }}));
  await page.route(HEART+'/api/fish-drama3/install',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    requests.push(route.request().postDataJSON());
    job={id:'fish-install',kind:'download:fish-drama3',status:'running',progress:40,eta_seconds:null,message:'Checking your model file.',result:null};
    return route.fulfill({headers,json:job,status:202});
  });

  await page.goto(base+'/models/');
  const setup=page.getByRole('region',{name:'Fish Audio Drama 3 setup'});
  await expect(setup.getByText(/about 17\.1 GB/)).toBeVisible();
  expect(requests).toHaveLength(0);
  await setup.getByText('Use an existing model file',{exact:true}).click();
  const path='D:\\Models\\drama-3-Q4_K_M.gguf';
  await setup.getByRole('textbox',{name:/Full path to the Fish Audio Drama 3 GGUF file/}).fill(path);
  await setup.getByRole('button',{name:'Use model file',exact:true}).click();
  await expect(setup.getByRole('progressbar')).toHaveAttribute('value','40');
  expect(requests).toEqual([{model_path:path}]);
  await page.reload();
  await expect(setup.getByRole('progressbar')).toHaveAttribute('value','40');
  available=true;
  job!.status='complete';
  job!.progress=100;
  await setup.getByRole('link',{name:'Use this model in My Voices'}).click();
  const model=page.getByRole('combobox',{name:'Voice model',exact:true});
  await expect(model).toHaveValue('omnivoice');
  await page.getByRole('button',{name:'Use this model',exact:true}).click();
  await expect(model).toHaveValue('fish-drama3');
  await page.getByRole('textbox',{name:'Voice name',exact:true}).fill('Fish reader');
  await page.getByRole('combobox',{name:'Reference recording',exact:true}).selectOption(reference.id);
  await page.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect.poll(()=>heart.profiles).toContainEqual(expect.objectContaining({name:'Fish reader',checkpoint_id:'fish-drama3'}));
});

test('Greenroom privately auditions a saved Fish profile with OmniVoice runtime unavailable',async({page})=>{
  const heart=await mockSpeechSandbox(page,{interfaceMode:'simple'});
  const profile={...heart.config.profiles[0],id:'fish-reader',name:'Fish reader',checkpoint_id:fish.id};
  heart.config.profiles.push(profile);
  heart.profiles.push(profile);
  heart.config.defaults.expression.mood='warm';
  heart.config.defaults.expression.mood_intensity=40;
  await page.route(HEART+'/api/health',route=>route.fulfill({headers,json:fishOnlyHealth}));
  await page.route(HEART+'/api/checkpoints',route=>route.fulfill({headers,json:[checkpoint,fish]}));
  await page.goto(base+'/sandbox/?voice='+profile.id);
  await expect(page.getByRole('combobox',{name:'Sandbox voice profile'})).toHaveValue(profile.id);
  await expect(page.getByText('Speech model · Fish Audio Drama 3')).toBeVisible();
  await expect(page.getByRole('link',{name:'Review speech setup'})).toHaveCount(0);
  await page.getByRole('button',{name:'Options',exact:true}).click();
  const options=page.getByRole('dialog',{name:'Private test options'});
  await expect(options.getByRole('combobox',{name:'Sandbox speech quality'})).toHaveCount(0);
  const mood=options.getByRole('combobox',{name:'Test mood'});
  await expect(mood.locator('option:checked')).toHaveText('Use current mood · Warm · 40%');
  await mood.selectOption('dramatic');
  const intensity=options.getByRole('slider',{name:'Mood strength'});
  await intensity.press('End');
  await intensity.press('ArrowLeft');
  await expect(intensity).toHaveValue('99');
  await options.press('Escape');
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('This is a private Fish Audio preview.');
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(2);
  expect(heart.requests[0].body.profile_id).toBe(profile.id);
  expect(heart.requests[0].body.speech).toMatchObject({mood:'dramatic',mood_intensity:99});
  await expect(page.getByRole('button',{name:'Review this audio'})).toBeVisible();
  await page.getByRole('button',{name:'Test mood · Dramatic · 99%'}).click();
  await mood.selectOption('');
  await expect(intensity).toHaveCount(0);
  await options.press('Escape');
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(4);
  expect(heart.requests[2].body.speech).not.toHaveProperty('mood');
  expect(heart.requests[2].body.speech).not.toHaveProperty('mood_intensity');
  expect(heart.liveRequests).toEqual([]);
});

test('Fish mood saves from Speech defaults and applies independently of Streamer voice rules',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  heart.profiles.push({id:'fish-reader',name:'Fish reader',reference_id:reference.id,checkpoint_id:fish.id,speed:1});
  let settings={enabled:true,model_selection:'auto',model_id:'sandbox-small',donation_language:'auto',max_segments:4,timeout_seconds:12,mood:'balanced',mood_intensity:60};
  const changes:Array<{method:string;body:Record<string,unknown>}>=[];
  await page.route(HEART+'/api/live/settings',route=>route.fulfill({headers,json:{...liveSettings,default_profile_id:'fish-reader'}}));
  await page.route(HEART+'/api/speech-expression/settings',async route=>{
    const request=route.request(),method=request.method();
    if(method==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(method!=='GET'){
      const body=request.postDataJSON() as Record<string,unknown>;
      changes.push({method,body});settings={...settings,...body};
    }
    await route.fulfill({headers,json:settings});
  });
  await page.goto(base+'/settings/#voice-expression');
  await page.getByRole('combobox',{name:'Current mood',exact:true}).selectOption('warm');
  await page.getByRole('button',{name:'Save voice expression',exact:true}).click();
  await expect(page.getByText('Voice expression settings saved.')).toBeVisible();
  expect(changes[0]).toMatchObject({method:'PUT',body:{mood:'warm',mood_intensity:60}});
  await page.goto(base+'/streamer/?tab=voices');
  await page.getByText('Current mood',{exact:true}).click();
  const form=page.getByRole('form',{name:'Live speech mood'});
  const mood=form.getByRole('combobox',{name:'Current mood',exact:true});
  await expect(mood).toHaveValue('warm');
  await mood.selectOption('calm');
  await form.getByRole('slider',{name:'Mood strength'}).press('Home');
  await form.getByRole('button',{name:'Apply mood',exact:true}).click();
  await expect(form.getByRole('status')).toHaveText('Mood applied to new alerts.');
  expect(changes[1]).toEqual({method:'PATCH',body:{mood:'calm',mood_intensity:0}});
  expect(settings).toMatchObject({donation_language:'auto',max_segments:4,mood:'calm',mood_intensity:0});
  expect(heart.requests).toEqual([]);
});

test('Fish speech defaults reuse an installed style model and allow a manual model in the voice language',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'advanced'});
  heart.profiles.push({id:'fish-reader',name:'Polish Fish reader',reference_id:reference.id,checkpoint_id:fish.id,speed:1});
  const model={parameters:'1.5B',quantization:'Q4_K_M',size_bytes:400000000,license:'Apache-2.0',status:'ready',speed_hint:'Fixture',downloadable:true};
  await page.route(HEART+'/api/speech-expression/models',route=>route.fulfill({headers,json:[
    {...model,id:'bielik-1.5b-v3-q4',name:'Bielik 1.5B',status:'available',language_codes:['pl']},
    {...model,id:'qwen3.5-0.8b-q4',name:'Small multilingual planner',language_codes:['pl','en','de','fr','it','es','sv']},
    {...model,id:'smollm2-360m-q8',name:'English-only model',language_codes:['en']},
  ]}));
  await page.route(HEART+'/api/speech-expression/status',route=>route.fulfill({headers,json:{
    enabled:true,available:true,model_selection:'auto',automatic_model_id:'bielik-1.5b-v3-q4',model_id:'qwen3.5-0.8b-q4',
    model_name:'Small multilingual planner',runtime_available:true,language:'pl',automatic_language:'pl',primary_language:'en',
  }}));

  await page.goto(base+'/settings/#voice-expression');
  const settings=page.getByRole('region',{name:'Voice expression and delivery'});
  await settings.getByText('Advanced delivery settings',{exact:true}).click();
  await expect(settings.getByText(/Currently using Small multilingual planner for speech delivery/)).toBeVisible();
  await settings.getByRole('combobox',{name:'Delivery model selection',exact:true}).selectOption('manual');
  const chooser=settings.getByRole('combobox',{name:'Delivery model',exact:true});
  await expect(chooser.getByRole('option',{name:/Bielik/})).toHaveCount(1);
  await expect(chooser.getByRole('option',{name:/English-only/})).toHaveCount(0);
  await chooser.selectOption('bielik-1.5b-v3-q4');
  await expect(settings.getByRole('button',{name:'Save voice expression',exact:true})).toBeEnabled();
  expect(heart.requests).toEqual([]);
});

test('Streamer checks speaking-style support for the selected Fish voice',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'advanced'});
  heart.profiles.push({id:'fish-reader',name:'Fish reader',reference_id:reference.id,checkpoint_id:fish.id,speed:1});
  await page.route(HEART+'/api/health',route=>route.fulfill({headers,json:fishOnlyHealth}));
  await page.route(url=>url.origin===HEART&&url.pathname==='/api/speech-expression/status'&&url.searchParams.get('profile_id')==='fish-reader',route=>
    route.fulfill({headers,json:{enabled:true,available:true,model_name:'Bielik 1.5B',model_selection_reason:'Automatic follows the speech language.'}}));
  await page.goto(base+'/streamer/?tab=voices');
  await page.getByRole('combobox',{name:'Default voice',exact:true}).selectOption('fish-reader');
  const panel=page.getByRole('region',{name:'Speaking styles for Live',exact:true});
  await expect(panel).toContainText('Fish uses phrase-level acting cues.');
  await expect(panel).toContainText('Bielik 1.5B');
  expect(heart.requests).toEqual([]);
});

test('Fish alone completes speech setup and is the runnable choice for new voices',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await page.route(HEART+'/api/health',route=>route.fulfill({headers,json:fishOnlyHealth}));
  await page.route(HEART+'/api/checkpoints',route=>route.fulfill({headers,json:[checkpoint,fish]}));

  await page.goto(base+'/voices/?section=create');
  await expect(page.getByRole('combobox',{name:'Voice model',exact:true})).toHaveValue(fish.id);
  await page.getByRole('button',{name:'Open setup wizard',exact:true}).click();
  const setup=page.getByRole('dialog',{name:'Set up Yap!',exact:true});
  await expect(setup.getByText('Your speech tools are ready.',{exact:false})).toBeVisible();
  await setup.getByRole('button',{name:'Next',exact:true}).click();
  await expect(setup.getByText('Fish Audio Drama 3 is ready for local speech.')).toBeVisible();
  await setup.getByRole('button',{name:'Next',exact:true}).click();
  await expect(setup.getByText('Fish Audio Drama 3 is ready for voice generation.')).toBeVisible();
  await expect(setup.getByRole('button',{name:'Download OmniVoice'})).toHaveCount(0);
});

test('switching an existing voice to Fish makes its fixed length easy to resolve',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  heart.profiles.push({id:'saved-voice',name:'Saved narrator',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1,
    generation:{...NATIVE_GENERATION_DEFAULTS,duration:3}});
  await page.route(HEART+'/api/checkpoints',route=>route.fulfill({headers,json:[checkpoint,fish]}));
  await page.goto(base+'/voices/');
  await page.getByRole('button',{name:'Edit Saved narrator',exact:true}).click();
  await page.getByRole('combobox',{name:'Voice model',exact:true}).selectOption(fish.id);
  const save=page.getByRole('button',{name:'Save profile changes',exact:true});
  await expect(save).toBeDisabled();
  await page.getByRole('button',{name:'Use natural speech length',exact:true}).click();
  await expect(save).toBeEnabled();
  expect(heart.profiles[0].generation?.duration).toBe(3);
});
