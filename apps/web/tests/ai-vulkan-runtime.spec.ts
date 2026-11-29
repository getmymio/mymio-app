import {expect,test,type Page} from '@playwright/test';
import type {Job} from '../src/lib/api';
import {HEART,mockHeart} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const memoryPath='/api/settings/model-memory';
const devicesPath=`${memoryPath}/ai-devices`;
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET, POST, PUT, OPTIONS'};

async function fixture(page:Page){
  await mockHeart(page);
  let job:Job|null=null;
  const prefs={speech_mode:'auto',speech_cpu_mode:'auto',speech_cpu_threads:0,ai_mode:'auto',idle_minutes:5,ai_cpu_threads:0,ai_device:'auto',ai_gpu_layers:-1,audio_cpu_threads:0,caption_device:'cpu'};
  const saves:Record<string,unknown>[]=[];
  const counts={checks:0,starts:0,cancels:0};
  await page.route(`${HEART}${memoryPath}`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(route.request().method()==='PUT'){
      const change=route.request().postDataJSON();saves.push(change);Object.assign(prefs,change);
    }
    await route.fulfill({headers,json:{settings:prefs,speech:{loaded:false,busy:false,device:'cpu'},ai:{model_loaded:false,busy:false,model_id:null,worker_running:false},busy:false,cpu_count:8}});
  });
  await page.route(`${HEART}${devicesPath}`,async route=>{
    counts.checks++;
    const ready=job?.status==='complete';
    await route.fulfill({headers,json:{runtime_available:true,cpu_name:'AMD Ryzen',effective_device:prefs.ai_device==='vulkan'?'vulkan':'cpu',message:null,
      gpu_backends:[{id:'vulkan',available:ready,reason:ready?null:'The CPU runtime is active.',devices:ready?[{name:'Vulkan0',description:'AMD Radeon'}]:[]}],
      optional_vulkan:{supported:true,installable:true,installed:ready,available:ready,state:ready?'ready':'available_to_prepare',message:ready?'The verified Vulkan AI runtime is ready.':'Prepare the verified Vulkan build for local AI.',size_bytes:20*1024**2,source_url:'https://github.com/abetlen/llama-cpp-python',job}}});
  });
  await page.route(`${HEART}${devicesPath}/install-vulkan`,async route=>{
    expect(route.request().method()).toBe('POST');expect(route.request().postData()).toBeNull();
    counts.starts++;
    job={id:'vulkan-install',kind:'chat:runtime-vulkan',status:'running',progress:30,eta_seconds:null,message:'Verifying the Vulkan download.',result:null};
    await route.fulfill({status:202,headers,json:job});
  });
  await page.route(`${HEART}/api/jobs/vulkan-install`,route=>route.fulfill({headers,json:job}));
  await page.route(`${HEART}/api/chat/jobs/vulkan-install/cancel`,async route=>{
    expect(route.request().method()).toBe('POST');counts.cancels++;
    if(job)job={...job,status:'cancelling',message:'Stopping Vulkan preparation.'};
    await route.fulfill({headers,json:job});
  });
  return {counts,saves,prefs,finish(status:'complete'|'cancelled'){
    if(!job)throw new Error('Preparation has not started.');
    job={...job,status,progress:status==='complete'?100:null,message:status==='complete'?'Vulkan AI preparation finished.':'Vulkan AI preparation was cancelled.'};
  }};
}

async function checkDevices(page:Page){
  await page.goto(livePrefix+'/settings/#model-memory');
  await page.getByText('AI processor and threads',{exact:true}).click();
  await expect(page.getByRole('region',{name:'Optional Vulkan AI runtime'})).toHaveCount(0);
  await page.getByRole('button',{name:'Check AI devices',exact:true}).click();
  return page.getByRole('region',{name:'Optional Vulkan AI runtime'});
}

test('prepares Vulkan AI, checks the native result, and applies the processor choice only on save',async({page})=>{
  const heart=await fixture(page);
  const preparation=await checkDevices(page);
  const prepare=preparation.getByRole('button',{name:/Prepare Vulkan AI runtime.*20 MB/});
  await expect(prepare).toBeVisible();
  expect(heart.counts).toEqual({checks:1,starts:0,cancels:0});
  const processor=page.getByRole('combobox',{name:'AI processor',exact:true});
  await expect(processor.getByRole('option',{name:'Vulkan · unavailable'})).toHaveJSProperty('disabled',true);
  await prepare.click();
  await expect(preparation.getByRole('progressbar',{name:'Vulkan AI preparation progress'})).toHaveAttribute('value','30');
  expect(heart.saves).toEqual([]);
  heart.finish('complete');
  await expect(preparation).toContainText('The verified Vulkan AI runtime is ready.');
  await expect(processor.getByRole('option',{name:'Vulkan',exact:true})).toHaveJSProperty('disabled',false);
  await expect(processor).toHaveValue('auto');
  expect(heart.counts.checks).toBe(2);
  await processor.selectOption('vulkan');
  expect(heart.saves).toEqual([]);
  await page.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect.poll(()=>heart.saves).toEqual([{ai_device:'vulkan'}]);
  expect(heart.prefs.ai_device).toBe('vulkan');
});

test('shows an active preparation after a new device check and waits for cancellation before allowing another download',async({page})=>{
  const heart=await fixture(page);
  let preparation=await checkDevices(page);
  await preparation.getByRole('button',{name:/Prepare Vulkan AI runtime/}).click();
  await expect(preparation.getByRole('progressbar')).toBeVisible();
  await page.reload();
  await page.getByText('AI processor and threads',{exact:true}).click();
  await page.getByRole('button',{name:'Check AI devices',exact:true}).click();
  preparation=page.getByRole('region',{name:'Optional Vulkan AI runtime'});
  await preparation.getByRole('button',{name:'Cancel preparation',exact:true}).click();
  await expect(preparation.getByRole('button',{name:'Stopping preparation…',exact:true})).toBeDisabled();
  expect(heart.counts.cancels).toBe(1);
  heart.finish('cancelled');
  await expect(preparation).toContainText('Vulkan AI preparation was cancelled.');
  await expect(preparation.getByRole('button',{name:/Prepare Vulkan AI runtime/})).toBeEnabled();
  expect(heart.saves).toEqual([]);
});
