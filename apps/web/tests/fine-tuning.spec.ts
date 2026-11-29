import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart,reference,silentWav} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
async function datasetFixture(page:Page,{cuda=false,repeated=false}={}){
  const heart=await mockHeart(page);
  const references=[1,2,3].map(index=>({...reference,id:`fine-${index}`,name:`Fine recording ${index}`,language_id:'pl',transcript:repeated?'Witaj ponownie. Cieszę się, że tu jesteś.':`To jest inne zdanie numer ${index}.`,duration:8}));
  await page.route(`${HEART}/api/references`,route=>route.request().method()==='GET'?route.fulfill({headers,contentType:'application/json',body:JSON.stringify(references)}):route.fallback());
  if(cuda)await page.route(`${HEART}/api/health`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify({status:'ok',engine_available:true,device:'cuda',training_available:true})}));
  const checks:Array<Record<string,unknown>>=[],starts:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/training/preflight`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    checks.push(route.request().postDataJSON());
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({ready:!repeated,clip_count:3,distinct_transcripts:repeated?1:3,duration_seconds:24,duplicate_transcripts:repeated?2:0,language_ids:['pl'],unknown_language_count:0,issues:repeated?[{severity:'error',code:'transcript-diversity',message:'Choose at least three different transcripts.'}]:[{severity:'warning',code:'short-dataset',message:'Collect more varied speech before a serious training run.'}]})});
  });
  await page.route(`${HEART}/api/training`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const payload=route.request().postDataJSON();starts.push(payload);
    await route.fulfill({status:202,headers,contentType:'application/json',body:JSON.stringify({id:'fine-job',request_id:payload.request_id,kind:'training',status:'queued',progress:null,message:'Preparing your voice dataset.',eta_seconds:null,result:null})});
  });
  return{heart,checks,starts};
}
async function chooseAll(page:Page){for(const index of [1,2,3])await page.locator('.training-reference').filter({hasText:`Fine recording ${index}`}).getByRole('checkbox').check();}

test('fine-tuning is in Advanced and CPU users can prepare settings without enabling training',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});await page.goto(livePrefix+'/fine-tuning/');
  await expect(page.getByRole('heading',{name:'Fine-tuning',exact:true})).toBeVisible();
  await expect(page.getByRole('combobox',{name:'Training language',exact:true})).toBeHidden();
  await page.getByRole('button',{name:'Switch to Advanced',exact:true}).click();
  const language=page.getByRole('combobox',{name:'Training language',exact:true});await expect(language.locator('option')).toHaveCount(7);await expect(language).toHaveValue('pl');
  await page.locator('.training-advice-route>summary').click();
  await page.getByText('What should I record, and how much?',{exact:true}).click();
  await page.locator('.wizard-steps button').nth(1).click();
  await expect(page.getByRole('heading',{name:'Start with the right recordings',exact:true})).toBeHidden();await expect(page.getByText('What should I record, and how much?',{exact:true})).toBeHidden();
  await expect(page.getByLabel('Adapter name',{exact:true})).toBeEnabled();await expect(page.getByRole('spinbutton',{name:'Training epochs',exact:true})).toBeEnabled();
  await language.selectOption('sv');await page.getByText('Advanced LoRA settings',{exact:true}).click();await page.getByRole('spinbutton',{name:'LoRA rank',exact:true}).fill('8');
  await expect(page.getByRole('button',{name:'Check dataset',exact:true})).toBeEnabled();await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Simple',exact:true}).click();await expect(language).toBeHidden();
  await page.getByRole('button',{name:'Advanced',exact:true}).click();await expect(language).toHaveValue('sv');await expect(page.getByRole('spinbutton',{name:'LoRA rank',exact:true})).toHaveValue('8');
  await page.locator('.wizard-steps button').first().click();await expect(page.locator('.fine-tuning-recording-advice')).toHaveAttribute('open','');
});

test('checks the actual selection and sends language and native LoRA settings after a fresh check',async({page})=>{
  const state=await datasetFixture(page,{cuda:true});await page.goto(livePrefix+'/fine-tuning/');await chooseAll(page);await page.getByRole('button',{name:'Continue to setup',exact:true}).click();
  await page.getByLabel('Adapter name',{exact:true}).fill('Polski adapter');await page.getByText('Advanced LoRA settings',{exact:true}).click();
  await page.getByRole('spinbutton',{name:'LoRA rank',exact:true}).fill('8');await page.getByRole('spinbutton',{name:'LoRA alpha',exact:true}).fill('16');await page.getByRole('spinbutton',{name:'Learning rate',exact:true}).fill('0.00005');
  await page.getByRole('button',{name:'Check dataset',exact:true}).click();await expect(page.getByText('Dataset check complete',{exact:true})).toBeVisible();await expect(page.getByText('Collect more varied speech before a serious training run.',{exact:false})).toBeVisible();
  expect(state.checks[0]).toMatchObject({language_id:'pl',reference_ids:['fine-1','fine-2','fine-3'],lora_r:8,lora_alpha:16,lora_dropout:.05,learning_rate:.00005});
  await page.getByRole('spinbutton',{name:'Training epochs',exact:true}).fill('2');await expect(page.getByText('Setup changed — check again',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Check dataset',exact:true}).click();await expect(page.getByText('Dataset check complete',{exact:true})).toBeVisible();await page.getByRole('button',{name:'Start training',exact:true}).click();
  await expect.poll(()=>state.starts.length).toBe(1);expect(state.starts[0]).toMatchObject({name:'Polski adapter',language_id:'pl',epochs:2,lora_r:8,lora_alpha:16,learning_rate:.00005});expect(state.starts[0].request_id).toMatch(/^[a-f0-9]{32}$/);
  await expect(page.getByRole('heading',{name:'Your training sessions',exact:true})).toBeVisible();
});

test('repeated saved takes are blocked as training material and preflight errors stay visible',async({page})=>{
  const state=await datasetFixture(page,{cuda:true,repeated:true});await page.goto(livePrefix+'/fine-tuning/');await chooseAll(page);
  await expect(page.getByRole('button',{name:'Continue to setup',exact:true})).toBeDisabled();await expect(page.locator('#training-continue-reasons')).toContainText('three different transcripts');
  await page.locator('.wizard-steps button').nth(1).click();await page.getByRole('button',{name:'Check dataset',exact:true}).click();await expect(page.getByText('Dataset needs attention',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Start training',exact:true})).toBeDisabled();expect(state.starts).toHaveLength(0);
});

test('short uploads retain their recording language when the session language changes',async({page})=>{
  const heart=await mockHeart(page);await page.goto(livePrefix+'/fine-tuning/');
  await page.getByText('Or choose individual WAV files',{exact:true}).locator('input').setInputFiles({name:'polski.wav',mimeType:'audio/wav',buffer:silentWav(2)});
  await page.getByRole('textbox',{name:'Exact transcript for polski.wav',exact:true}).fill('Żółty żuraw czeka przy rzece.');
  await expect(page.getByRole('combobox',{name:'Recording language for polski.wav',exact:true})).toHaveValue('pl');
  await page.getByRole('combobox',{name:'Training language',exact:true}).selectOption('de');await page.getByRole('button',{name:'Add 1 recordings',exact:true}).click();
  await expect.poll(()=>heart.requests.filter(item=>item.path==='/api/references').length).toBe(1);
  const body=String(heart.requests.find(item=>item.path==='/api/references')!.body.multipart);expect(body).toContain('name="language_id"\r\n\r\npl');expect(body).toContain('Żółty żuraw czeka przy rzece.');
});

test('guided recording advice, language and setup fit a narrow screen',async({page})=>{
  await datasetFixture(page);await page.setViewportSize({width:320,height:900});await page.goto(livePrefix+'/fine-tuning/');
  await page.locator('.training-advice-route>summary').click();
  await page.getByText('What should I record, and how much?',{exact:true}).click();await expect(page.getByText(/10–30 minutes of clean speech/)).toBeVisible();
  await page.getByText('Data preparation: what Mymio does and optional advanced tools',{exact:true}).click();await expect(page.getByText('Optional Sidon denoising',{exact:true})).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth)).toBeLessThanOrEqual(1);
  await page.locator('.wizard-steps button').nth(1).click();await page.getByText('Advanced LoRA settings',{exact:true}).click();await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth)).toBeLessThanOrEqual(1);
});
