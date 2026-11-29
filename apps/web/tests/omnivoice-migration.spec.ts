import {test,expect} from '@playwright/test';
import {HEART,mockHeart,checkpoint,reference} from './heart-fixture';
import {NATIVE_GENERATION_DEFAULTS,restoreGeneration,restoreSpeechModel,validGeneration} from '../src/components/voice-generation-controls';
import type {Profile} from '../src/lib/api';

test('native options follow OmniVoice ranges and legacy drafts reset engine-specific defaults',()=>{
  expect(validGeneration(NATIVE_GENERATION_DEFAULTS)).toBe(true);
  expect(validGeneration({...NATIVE_GENERATION_DEFAULTS,t_shift:0})).toBe(false);
  expect(validGeneration({...NATIVE_GENERATION_DEFAULTS,audio_chunk_duration:40,audio_chunk_threshold:20})).toBe(false);
  expect(validGeneration({...NATIVE_GENERATION_DEFAULTS,position_temperature:21})).toBe(false);
  expect(restoreGeneration({nfe_step:64,seed:42,remove_silence:false,cfg_strength:4,sway_sampling_coef:-1,target_rms:.1,cross_fade_duration:.2})).toEqual({...NATIVE_GENERATION_DEFAULTS,seed:42});
  expect(restoreSpeechModel('')).toBe('');
  expect(restoreSpeechModel(undefined)).toBe('omnivoice');
  expect(restoreSpeechModel('f5-v1-base')).toBe('omnivoice');
});

test('saves native voice controls and preserves reference styles without legacy rendering keys',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto('/voices/');
  const form=page.locator('#create-voice-profile');
  await expect(page.getByRole('region',{name:'Record or upload a voice'})).toContainText('3–10 seconds');
  await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('Omni Polish voice');
  await form.getByRole('combobox',{name:'Reference recording',exact:true}).selectOption(reference.id);
  await form.locator('.voice-generation>summary').click();
  await form.getByRole('checkbox',{name:'Customize OmniVoice settings',exact:true}).check();
  await form.getByRole('combobox',{name:'Speech rendering quality',exact:true}).selectOption('16');
  await form.getByRole('checkbox',{name:'New random variation each time',exact:true}).uncheck();
  await form.getByRole('spinbutton',{name:'Speech random seed',exact:true}).fill('42');
  await form.getByText('Advanced OmniVoice controls',{exact:true}).click();
  await form.getByRole('combobox',{name:'Speech generation language',exact:true}).selectOption('pl');
  await form.getByRole('spinbutton',{name:'Speech guidance strength',exact:true}).fill('2.5');
  await form.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect.poll(()=>heart.profiles.length).toBe(1);
  const body=heart.requests.find(request=>request.path==='/api/profiles')!.body;
  expect(body.checkpoint_id).toBe('omnivoice');
  expect(body.reference_id).toBe(reference.id);
  expect(body.generation).toMatchObject({num_step:16,seed:42,language_id:'pl',guidance_scale:2.5,denoise:true,postprocess_output:true});
  for(const field of ['nfe_step','sway_sampling_coef','cfg_strength','target_rms','cross_fade_duration'])expect(body.generation).not.toHaveProperty(field);
  await expect(page.getByText('Advanced F5 controls',{exact:true})).toHaveCount(0);
});

test('restores an earlier browser draft using OmniVoice while retaining speed, seed and recordings',async({page})=>{
  const heart=await mockHeart(page);
  await page.addInitScript(({referenceId,heartUrl})=>{
    sessionStorage.setItem(`mymio:voice-profile-draft:v1:${heartUrl}`,JSON.stringify({
      name:'Restored Polish voice',reference:referenceId,checkpoint:'f5-polish-polish2-1200k-pt',speed:1.2,
      samples:[{reference_id:referenceId,emotion:'neutral',speech_type:'normal'}],
      generation:{nfe_step:64,seed:42,remove_silence:false,cfg_strength:2,sway_sampling_coef:-1,target_rms:.1,cross_fade_duration:.15},
    }));
  },{referenceId:reference.id,heartUrl:HEART});
  await page.goto('/voices/');
  const form=page.locator('#create-voice-profile');
  await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('Restored Polish voice');
  await expect(form.getByRole('combobox',{name:'Voice model',exact:true})).toHaveValue('omnivoice');
  await expect(form).toContainText('standard 32-step settings');
  await form.locator('.voice-generation>summary').click();
  await expect(form.getByRole('combobox',{name:'Speech rendering quality',exact:true})).toHaveValue('32');
  await expect(form.getByRole('spinbutton',{name:'Speech random seed',exact:true})).toHaveValue('42');
  await form.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect.poll(()=>heart.profiles.length).toBe(1);
  expect(heart.requests.find(request=>request.path==='/api/profiles')!.body).toMatchObject({checkpoint_id:'omnivoice',reference_id:reference.id,speed:1.2,generation:{num_step:32,seed:42}});
});

test('language hub offers complete OmniVoice packages without a legacy weight or vocabulary importer',async({page})=>{
  await mockHeart(page);
  const languageNames=[...checkpoint.languages,...Array.from({length:639},(_,index)=>`Fixture language ${index+1}`)];
  const catalog={models:[{...checkpoint,languages:languageNames,language_codes:['en','pl','de','fr','it','sv','es'],availability:'ready',downloadable:true,repo:'k2-fsa/OmniVoice',filename:'model.safetensors',requirements:{architecture:'OmniVoice',vocabulary:'tokenizer.json',vocoder:'audio_tokenizer/',config:'config.json'}}],languages:checkpoint.languages.map((name,index)=>({id:['en','pl','de','fr','it','sv','es'][index],name,model_count:1,downloadable_count:1,installed_count:1,favorite:true})),discovery:{status:'ready',updated_at:null,repo_count:1,variant_count:1,coverage:'Official OmniVoice complete package.',truncated:false,errors:[]},refresh_job:null};
  await page.route(`${HEART}/api/catalog`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:catalog}));
  await page.goto('/models/');
  await expect(page.getByRole('heading',{name:'Speech models',exact:true})).toBeVisible();
  await expect(page.getByText('One installed package serves all supported languages.',{exact:false})).toBeVisible();
  await expect(page.getByRole('article',{name:'Weight OmniVoice',exact:true})).toHaveCount(1);
  const languageFacts=page.getByRole('article',{name:'Weight OmniVoice',exact:true}).locator('.catalog-weight-meta');
  await expect(languageFacts).toContainText('646 supported languages');
  await expect(languageFacts).not.toContainText('Fixture language');
  await page.getByRole('combobox',{name:'Browse models by language',exact:true}).selectOption('pl');
  await expect(page.getByRole('article',{name:'Weight OmniVoice',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Bring your own checkpoint',exact:true})).toHaveCount(0);
  await expect(page.getByLabel('Matching vocab.txt',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Add an OmniVoice repository',exact:true})).toBeVisible();
});

test('dataset preparation stays available on CPU while OmniVoice fine-tuning requires the runtime capability',async({page})=>{
  await mockHeart(page);
  await page.route(`${HEART}/api/training/datasets`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[]}));
  await page.goto('/training/');
  await expect(page.getByRole('heading',{name:'Fine-tuning',exact:true})).toBeVisible();
  await expect(page.getByRole('status',{name:'Training readiness',exact:true})).toContainText('OmniVoice cloning works without training');
  await expect(page.getByRole('button',{name:'Continue to setup',exact:true})).toBeDisabled();
  await expect(page.getByRole('heading',{name:'Build your voice dataset',exact:true})).toBeVisible();
  await expect(page.getByRole('combobox',{name:'Training language',exact:true})).toBeVisible();
});

test('fixed duration applies to a quick passage without repeating that duration for each timeline block',async({page})=>{
  const heart=await mockHeart(page);
  const profile:Profile={id:'timed-voice',name:'Timed voice',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1,generation:{...NATIVE_GENERATION_DEFAULTS,duration:5}};
  heart.profiles.push(profile);
  await page.goto('/studio/?voice=timed-voice');
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('First sentence. Second sentence.');
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeEnabled();
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeDisabled();
  await expect(page.getByText('Turn off fixed output duration before compiling several subtitle blocks. Quick test can still render the full passage.',{exact:true})).toBeVisible();
  await page.getByText('Reference, model & rendering settings',{exact:true}).click();
  const controls=page.locator('.voice-panel .voice-generation');
  await controls.locator(':scope>summary').click();
  await controls.getByText('Advanced OmniVoice controls',{exact:true}).click();
  await controls.getByRole('checkbox',{name:'Set a fixed output duration',exact:true}).uncheck();
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeEnabled();
});

test('expanded native controls fit a narrow screen and retain explicit advanced labels',async({page})=>{
  await mockHeart(page);
  await page.setViewportSize({width:320,height:900});
  await page.goto('/voices/');
  const controls=page.locator('#create-voice-profile .voice-generation');
  await controls.locator(':scope>summary').click();
  await controls.getByRole('checkbox',{name:'Customize OmniVoice settings',exact:true}).check();
  await controls.getByText('Advanced OmniVoice controls',{exact:true}).click();
  await controls.getByText('Expressive sounds and pronunciation',{exact:true}).click();
  await expect(controls.getByRole('spinbutton',{name:'Speech chunk duration',exact:true})).toBeVisible();
  await expect(controls).toContainText('[laughter]');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
