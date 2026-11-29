import {expect,test,type Page} from '@playwright/test';
import {checkpoint,HEART,mockHeart} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

async function setup(page:Page,{adapter=true,slow=false,language='pl',training=false}:{adapter?:boolean;slow?:boolean;language?:'pl'|'en';training?:boolean}={}){
  await mockHeart(page);
  await page.addInitScript(value=>localStorage.setItem('mymio-training-setup-v1',JSON.stringify({promptLanguage:value})),language);
  await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({json:adapter?[checkpoint,{...checkpoint,id:'voice-adapter',name:'My Polish LoRA',is_adapter:true,base_checkpoint_id:checkpoint.id}]:[checkpoint]}));
  if(training)await page.route(`${HEART}/api/jobs`,route=>route.fulfill({json:[{id:'active-training',kind:'training',status:'running',progress:20,message:'Training your adapter.',eta_seconds:null,result:null}]}));
  const renders:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/synthesize?cancel_on_disconnect=true`,async route=>{
    const payload=route.request().postDataJSON() as Record<string,unknown>;renders.push(payload);
    if(slow)await new Promise(resolve=>setTimeout(resolve,1200));
    await route.fulfill({json:{id:`evaluation-${renders.length}`,audio_url:`/api/audio/evaluation-${renders.length}.wav`,duration:4,sample_rate:24000}}).catch(()=>{});
  });
  await page.goto(livePrefix+'/fine-tuning/');
  await page.getByRole('button',{name:/Evaluate voice/}).click();
  await expect(page.getByRole('heading',{name:'Listen before you keep an adapter'})).toBeVisible();
  return renders;
}

test('comparison waits while a training session owns the speech engine',async({page})=>{
  const renders=await setup(page,{training:true});
  await expect(page.getByText('Training is using the speech engine. Compare voices after the session finishes.',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Generate both voices',exact:true})).toBeDisabled();await expect(page.getByRole('button',{name:'Generate base only',exact:true})).toBeDisabled();expect(renders).toHaveLength(0);
});

test('A/B comparison uses the same Polish reference and native settings; nothing renders automatically',async({page})=>{
  const renders=await setup(page);
  await expect(page.getByRole('button',{name:'Generate both voices'})).toBeEnabled();
  expect(renders).toHaveLength(0);
  await page.getByRole('button',{name:'Generate both voices'}).click();
  await expect(page.getByLabel('Adapted comparison audio')).toBeVisible();
  expect(renders).toHaveLength(2);
  expect(renders[0].checkpoint_id).toBe('omnivoice');expect(renders[1].checkpoint_id).toBe('voice-adapter');
  const {checkpoint_id:base,...first}=renders[0],{checkpoint_id:adapter,...second}=renders[1];
  expect(first).toEqual(second);expect(first.reference_id).toBe('ref-test');expect(first.text).toContain('Czy możesz');
  expect(first.generation).toMatchObject({language_id:'pl',seed:42,num_step:32,normalize_text:false});expect(first.speed).toBe(1);
  await page.getByLabel('Voice comparison notes').fill('Adapter wyraźniej wymawia samogłoski.');
  await page.getByLabel('Preferred comparison voice').selectOption('adapter');
  await page.getByRole('button',{name:'Simple',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Listen before you keep an adapter'})).toBeHidden();
  await page.getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(page.getByLabel('Voice comparison notes')).toHaveValue('Adapter wyraźniej wymawia samogłoski.');
  await expect(page.getByLabel('Adapted comparison audio')).toBeVisible();
});

test('transcript check calls lightweight text endpoint and describes supplied-transcript limits',async({page})=>{
  await setup(page);
  let scored:Record<string,unknown>|null=null;
  await page.route(`${HEART}/api/training/evaluation/text`,async route=>{
    scored=route.request().postDataJSON();const metric={errors:1,substitutions:0,deletions:1,insertions:0,reference_length:10,rate:.1};
    await route.fulfill({json:{source:'supplied_transcript',wer:metric,cer:{...metric,rate:.04},normalization:'Unicode NFC; case and punctuation ignored; accents retained; CER ignores spaces.'}});
  });
  await page.getByRole('button',{name:'Generate both voices'}).click();
  const result=page.getByRole('article',{name:'Adapted voice result'});
  await result.getByText('Check for skipped or changed words',{exact:true}).click();
  await result.getByLabel('adapter heard transcript').fill('Czy możesz otworzyć okno?');
  await result.getByRole('button',{name:'Compare spoken words'}).click();
  await expect(result.getByText(/Word error rate: 10.0%/)).toBeVisible();
  expect(scored).toMatchObject({actual:'Czy możesz otworzyć okno?',language_id:'pl'});
  await expect(result.getByText(/does not run speech recognition/)).toBeVisible();
  await result.getByLabel('adapter heard transcript').fill('Nowa transkrypcja.');
  await expect(result.getByText(/Word error rate:/)).toBeHidden();
});

test('CPU-only setup can evaluate base without an adapter; test edits remove old audio',async({page})=>{
  const renders=await setup(page,{adapter:false});
  await expect(page.getByRole('button',{name:'Generate both voices'})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Generate base only'})).toBeEnabled();
  await page.getByRole('button',{name:'Generate base only'}).click();
  await expect(page.getByLabel('Original comparison audio')).toBeVisible();
  expect(renders).toHaveLength(1);
  await page.getByLabel('Evaluation test text').fill('Inny, niewidziany tekst.');
  await expect(page.getByLabel('Original comparison audio')).toHaveCount(0);
  await page.getByText('About automated evaluation and extra models',{exact:true}).click();
  await expect(page.getByText(/A listener rating here is not a SIM-o result/)).toBeVisible();
});

test('stop waiting prevents the second A/B render and does not accept late audio',async({page})=>{
  const renders=await setup(page,{slow:true});
  await page.getByRole('button',{name:'Generate both voices'}).click();
  await expect.poll(()=>renders.length).toBe(1);
  await page.getByRole('button',{name:'Stop comparison',exact:true}).click();
  await expect(page.getByText(/No further comparison render will be started/)).toBeVisible();
  await page.waitForTimeout(1400);
  expect(renders).toHaveLength(1);
  await expect(page.getByLabel('Original comparison audio')).toHaveCount(0);
  await expect(page.getByLabel('Adapted comparison audio')).toHaveCount(0);
});

test('reload restores listening notes after the parent restores a nondefault language',async({page})=>{
  await setup(page,{language:'en'});
  await page.locator('.fine-tuning-notes-disclosure>summary').click();
  await expect(page.getByLabel('Evaluation test text')).toHaveValue(/Could you open the window/);
  await page.getByLabel('Voice comparison notes').fill('The adapted voice keeps the final word.');
  await page.getByLabel('Preferred comparison voice').selectOption('adapter');
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('mymio-fine-tuning-review-v1')||'{}').notes)).toBe('The adapted voice keeps the final word.');
  await page.reload();
  await page.getByRole('button',{name:/Evaluate voice/}).click();
  await expect(page.getByLabel('Voice comparison notes')).toHaveValue('The adapted voice keeps the final word.');
  await expect(page.getByLabel('Preferred comparison voice')).toHaveValue('adapter');
  await expect(page.getByLabel('Evaluation test text')).toHaveValue(/Could you open the window/);
});
