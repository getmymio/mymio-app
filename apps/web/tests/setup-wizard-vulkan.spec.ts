import {expect,test,type Page,type WebSocketRoute} from '@playwright/test';
import type {Job} from '../src/lib/api';
import {HEART,mockHeart} from './heart-fixture';

const setupBase=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const devices='/api/settings/model-memory/ai-devices';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};

async function fixture(page:Page,{supported=true,baseInstalled=true}={}){
  const heart=await mockHeart(page,{firstRun:true});
  const counts={status:0,probes:0,starts:0};
  let job:Job|null=null;
  const runtime=({checked=false}={})=>{
    const installed=job?.status==='complete',available=installed&&checked;
    const state=!supported?'unsupported':!baseInstalled?'base_missing':available?'ready':installed?'installed':'not_installed';
    const message=!supported?'This Vulkan package is offered on Windows x64. CPU setup remains available.':!baseInstalled?'Install the regular local AI runtime before preparing Vulkan.':available?'Vulkan has a compatible graphics device.':installed?'The pinned Vulkan package is installed. Check your Vulkan device before choosing it.':'Prepare the pinned Vulkan runtime for local AI.';
    return {supported,installable:supported&&baseInstalled,installed,available,state,message,size_bytes:42_052_135,source_url:'https://github.com/abetlen/llama-cpp-python/releases/tag/v0.3.36-vulkan',job};
  };
  await page.route(`${HEART}/api/chat/status`,route=>route.fulfill({headers,json:{runtime_available:baseInstalled}}));
  await page.route(`${HEART}${devices}/vulkan`,route=>{
    counts.status++;
    return route.fulfill({headers,json:runtime()});
  });
  await page.route(`${HEART}${devices}`,route=>{
    counts.probes++;
    return route.fulfill({headers,json:{runtime_available:baseInstalled,optional_vulkan:runtime({checked:true})}});
  });
  await page.route(`${HEART}${devices}/install-vulkan`,route=>{
    expect(route.request().method()).toBe('POST');
    expect(route.request().postData()).toBeNull();
    counts.starts++;
    job={id:'wizard-vulkan',kind:'chat:runtime-vulkan',status:'running',progress:37,eta_seconds:null,message:'Verifying the Vulkan download.',result:null};
    return route.fulfill({status:202,headers,json:job});
  });
  await page.route(`${HEART}/api/jobs`,route=>route.fulfill({headers,json:job?[job]:[]}));
  await page.route(`${HEART}/api/jobs/wizard-vulkan`,route=>route.fulfill({headers,json:job}));
  return {heart,counts,finish(){
    if(!job)throw new Error('Vulkan preparation has not started.');
    job={...job,status:'complete',progress:100,message:'Vulkan AI preparation finished.'};
  }};
}

async function openVulkanSetup(page:Page){
  await page.goto(setupBase+'/voices/');
  const wizard=page.getByRole('dialog',{name:'Set up Mymio',exact:true});
  await wizard.getByRole('checkbox',{name:/Include optional tools/}).check();
  const next=wizard.getByRole('button',{name:'Next',exact:true});
  for(let step=0;step<3;step++)await next.click();
  await expect(wizard.getByRole('heading',{name:'AI replies',exact:true})).toBeVisible();
  await wizard.getByText('Graphics acceleration for local AI',{exact:true}).click();
  return {wizard,setup:wizard.getByLabel('Vulkan AI setup',{exact:true})};
}

test('Vulkan AI setup starts only on request and resumes without changing the saved processor',async({page})=>{
  const {heart,counts,finish}=await fixture(page);
  const {wizard,setup}=await openVulkanSetup(page);
  const prepare=setup.getByRole('button',{name:/^Prepare Vulkan AI runtime/});
  await expect(prepare).toBeEnabled();
  expect(counts.status).toBeGreaterThan(0);
  expect(counts).toMatchObject({starts:0,probes:0});
  await prepare.click();
  const progress=wizard.getByRole('progressbar',{name:'Vulkan AI runtime installation',exact:true});
  await expect(progress).toHaveAttribute('value','37');
  await wizard.getByRole('button',{name:'Close dialog'}).click();
  await page.getByRole('button',{name:'Open setup wizard',exact:true}).click();
  await expect(wizard.getByRole('heading',{name:'AI replies',exact:true})).toBeVisible();
  await expect(progress).toHaveAttribute('value','37');
  finish();
  if(!await setup.getByRole('button',{name:'Check Vulkan device',exact:true}).isVisible()){
    const disclosure=wizard.getByText('Graphics acceleration for local AI',{exact:true});
    if(!await disclosure.evaluate(element=>element.closest('details')?.open))await disclosure.click();
  }
  const check=setup.getByRole('button',{name:'Check Vulkan device',exact:true});
  await expect(check).toBeEnabled();
  expect(counts).toMatchObject({starts:1,probes:0});
  await check.click();
  await expect(setup.getByText('Vulkan has a compatible graphics device.',{exact:true})).toBeVisible();
  await expect(setup.getByRole('link',{name:'Open AI processor settings',exact:true})).toHaveAttribute('href',setupBase+'/settings/#model-memory');
  expect(counts).toMatchObject({starts:1,probes:1});
  expect(heart.requests).toEqual([]);
});

test('Vulkan AI setup explains the CPU prerequisite and lets the user skip optional tools',async({page})=>{
  const {counts,heart}=await fixture(page,{baseInstalled:false});
  const {wizard,setup}=await openVulkanSetup(page);
  await expect(wizard.getByRole('button',{name:'Install local AI engine',exact:true})).toBeEnabled();
  await expect(setup).toContainText('Install the regular local AI runtime before preparing Vulkan.');
  await expect(setup.getByRole('button',{name:/^Prepare Vulkan AI runtime/})).toHaveCount(0);
  await wizard.getByRole('button',{name:'Skip remaining optional tools',exact:true}).click();
  await expect(wizard.getByRole('heading',{name:'Ready',exact:true})).toBeVisible();
  expect(counts).toMatchObject({starts:0,probes:0});
  expect(heart.requests).toEqual([]);
});

test('a completion notice refreshes Vulkan setup before the regular status poll',async({page})=>{
  const {finish}=await fixture(page);
  let socket:WebSocketRoute|undefined;
  await page.routeWebSocket('ws://127.0.0.1:8765/api/observability/ws**',route=>{
    socket=route;
    route.send(JSON.stringify({type:'operations',data:{operations:[]}}));
  });
  const {wizard,setup}=await openVulkanSetup(page);
  await page.clock.install();
  await setup.getByRole('button',{name:/^Prepare Vulkan AI runtime/}).click();
  await expect(wizard.getByRole('progressbar',{name:'Vulkan AI runtime installation',exact:true})).toHaveAttribute('value','37');
  await expect.poll(()=>Boolean(socket)).toBe(true);
  await page.clock.pauseAt(await page.evaluate(()=>Date.now()+40));
  finish();
  socket!.send(JSON.stringify({type:'operation',data:{id:'job:wizard-vulkan',status:'complete',stage:'Finished',progress:100,progress_basis:'unknown',elapsed_seconds:1,kind:'task',label:'Vulkan AI'}}));
  const check=setup.getByRole('button',{name:'Check Vulkan device',exact:true});
  let elapsed=0;
  await expect.poll(async()=>{
    elapsed+=20;await page.clock.runFor(20);
    return check.count();
  }).toBe(1);
  expect(elapsed).toBeLessThan(1500);
});

test('Vulkan AI setup keeps CPU available on unsupported platforms',async({page})=>{
  const {counts,heart}=await fixture(page,{supported:false});
  const {wizard,setup}=await openVulkanSetup(page);
  await expect(setup).toContainText('CPU setup remains available.');
  await expect(setup.getByRole('button',{name:/^Prepare Vulkan AI runtime/})).toHaveCount(0);
  await expect(wizard.getByRole('button',{name:'Next',exact:true})).toBeEnabled();
  expect(counts).toMatchObject({starts:0,probes:0});
  expect(heart.requests).toEqual([]);
});
