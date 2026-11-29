import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart,reference} from './heart-fixture';
import {mockModelCatalog} from './model-hub-fixture';

const headers={'Access-Control-Allow-Origin':'*'};
const voice={id:'first-voice',name:'First voice',reference_id:reference.id,checkpoint_id:'omnivoice',speed:1};

async function completeVoiceover(page:Page){
  const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push(voice);
  await page.goto('/studio/');await page.getByRole('textbox',{name:'Script',exact:true}).fill('Cześć! To mój zapisany tekst.');
  await page.getByRole('combobox',{name:'Saved voice profile',exact:true}).selectOption(voice.id);
  await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();
  await expect(page.getByRole('button',{name:'Download audio (WAV)',exact:true})).toBeVisible();return heart;
}

test('changing the saved voice rejects an older in-flight generation and does not save its result',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push(voice,{...voice,id:'second-voice',name:'Second voice',speed:1.2});
  let release!:()=>void,finished=false;const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/synthesize`,async route=>{
    if(route.request().method()!=='POST'){await route.fallback();return;}
    await gate;await route.fulfill({headers,json:{id:'old-voice',audio_url:'/api/audio/old-voice.wav',duration:1,sample_rate:24000}}).catch(()=>{});finished=true;
  });
  try{
    await page.goto('/studio/');await page.getByRole('combobox',{name:'Saved voice profile',exact:true}).selectOption(voice.id);
    const started=page.waitForRequest(request=>request.url().endsWith('/api/synthesize')&&request.method()==='POST');
    await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();await started;
    await page.getByRole('combobox',{name:'Saved voice profile',exact:true}).selectOption('second-voice');release();
    await expect.poll(()=>finished).toBe(true);await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();
    expect(await page.evaluate(heart=>sessionStorage.getItem(`mymio:studio-output:v1:${heart}`),HEART)).toBeNull();
    await expect(page.getByRole('tab',{name:/Preview & export/})).not.toContainText('Audio ready');
  }finally{release();}
});

test('editing the script during a saved-audio check cannot restore a stale preview',async({page})=>{
  const heart=await completeVoiceover(page);let release!:()=>void,checks=0;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/audio/speech-test.wav`,async route=>{
    if(!route.request().headers()['range']){await route.fallback();return;}
    checks++;await gate;await route.fulfill({headers,status:206,body:Buffer.from([0])}).catch(()=>{});
  });
  try{
    await page.reload();await expect.poll(()=>checks).toBe(1);
    await page.getByRole('textbox',{name:'Script',exact:true}).fill('Nowe słowa. Zachowaj je.');release();
    await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();
    await page.getByRole('tab',{name:/Preview & export/}).click();await expect(page.getByRole('button',{name:'Choose voice & generate',exact:true})).toBeVisible();
    await expect(page.getByText('Your completed voiceover was restored.',{exact:false})).toHaveCount(0);
    expect(heart.requests.filter(item=>item.path==='/api/synthesize')).toHaveLength(1);
  }finally{release();}
});

test('a saved-audio check has a deadline, keeps the draft and permits an explicit retry',async({page})=>{
  const heart=await completeVoiceover(page);await page.clock.install();let release!:()=>void,checks=0;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const stalled=async(route:import('@playwright/test').Route)=>{checks++;await gate;await route.abort().catch(()=>{});};
  await page.route(`${HEART}/api/audio/speech-test.wav`,stalled);
  try{
    await page.reload();await expect.poll(()=>checks).toBe(1);await page.clock.fastForward(8100);
    await expect(page.getByRole('button',{name:'Retry restoring audio',exact:true})).toBeVisible();
    await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue('Cześć! To mój zapisany tekst.');
    release();await page.unroute(`${HEART}/api/audio/speech-test.wav`,stalled);
    await page.getByRole('button',{name:'Retry restoring audio',exact:true}).click();await expect(page.getByText('Your completed voiceover was restored.',{exact:false})).toBeVisible();
    expect(heart.requests.filter(item=>item.path==='/api/synthesize')).toHaveLength(1);
  }finally{release();}
});

test('an expired 410 model check unlocks the source without starting another check or download',async({page})=>{
  const heart=await mockModelCatalog(page);let starts=0;
  await page.route(`${HEART}/api/catalog/from-link`,route=>{starts++;return route.fulfill({headers,json:{id:'gone-source',kind:'catalog:link',status:'running',progress:20,message:'Checking',result:null}});});
  await page.route(`${HEART}/api/jobs/gone-source`,route=>route.fulfill({status:410,headers,json:{detail:'Expired'}}));
  await page.goto('/models/');await page.getByRole('button',{name:'Add model',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Add a model from a link',exact:true});
  await dialog.getByRole('textbox',{name:'Hugging Face link',exact:true}).fill('https://huggingface.co/creator/OmniVoice');await dialog.getByRole('button',{name:'Find model weights',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Retry source check',exact:true})).toBeEnabled();
  await expect(dialog.getByRole('textbox',{name:'Hugging Face link',exact:true})).toBeEnabled();
  expect(starts).toBe(1);expect(heart.downloads).toEqual([]);
});
