import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
const headers={'Access-Control-Allow-Origin':'*'};

test('CPU10 is explicit, sends its CPU routing marker and clears it after a manual quality change',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/studio/');
  const native=page.locator('.voice-panel .voice-generation');await native.locator(':scope > summary').click();
  const cpu=native.getByRole('group',{name:'Experimental CPU10 preset',exact:true});
  await expect(cpu.getByRole('button',{name:'Try CPU10 · experimental',exact:true})).toBeEnabled();expect(heart.requests).toEqual([]);
  await cpu.getByRole('button',{name:'Try CPU10 · experimental',exact:true}).click();
  await page.getByRole('button',{name:'Quick test',exact:true}).click();
  await expect.poll(()=>heart.requests.filter(row=>row.path==='/api/synthesize').length).toBe(1);
  expect(heart.requests.find(row=>row.path==='/api/synthesize')!.body.generation).toMatchObject({num_step:10,guidance_scale:2.5,experimental_preset:'cpu10'});
  await native.getByRole('combobox',{name:'Speech rendering quality',exact:true}).selectOption('16');
  await page.getByRole('button',{name:'Quick test',exact:true}).click();
  await expect.poll(()=>heart.requests.filter(row=>row.path==='/api/synthesize').length).toBe(2);
  expect((heart.requests.filter(row=>row.path==='/api/synthesize')[1].body.generation as {experimental_preset?:string|null}).experimental_preset??null).toBeNull();
});

test('CPU10 stays unavailable on a selected graphics backend and never changes global settings',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(`${HEART}/api/health`,route=>route.fulfill({headers,json:{status:'ok',engine_available:true,device:'cpu',training_available:false,speech_backend_requested:'vulkan'}}));
  await page.goto('/studio/');const native=page.locator('.voice-panel .voice-generation');await native.locator(':scope > summary').click();
  await expect(native.getByRole('button',{name:'Try CPU10 · experimental',exact:true})).toBeDisabled();expect(heart.requests).toEqual([]);
});

test('backend selection preserves memory drafts and memory saves cannot reset the separate backend',async({page})=>{
  await mockHeart(page);let backend='pytorch',installs=0;const selections:unknown[]=[],memorySaves:Record<string,unknown>[]=[];
  const state=()=>({requested:backend,installed:true,available:true,supported_platform:true,hardware_available:true,state:'ready',message:'Pinned Vulkan runtime ready.',worker:{running:false,loaded:false,requests_completed:0}});
  await page.route(`${HEART}/api/settings/speech-backend`,async route=>{
    if(route.request().method()==='PUT'){const body=route.request().postDataJSON();selections.push(body);backend=body.speech_backend;}
    await route.fulfill({headers,json:state()});
  });
  await page.route(`${HEART}/api/settings/speech-backend/provision`,route=>{installs++;return route.fulfill({headers,json:state()});});
  await page.route(`${HEART}/api/settings/model-memory`,async route=>{
    if(route.request().method()==='PUT'){memorySaves.push(route.request().postDataJSON());await route.fallback();return;}
    await route.fallback();
  });
  await page.goto('/settings/#speech-backend');
  const card=page.getByRole('region',{name:'Optional speech backend',exact:true}),memory=page.getByRole('region',{name:'Model memory and speed',exact:true});
  await expect(card.getByRole('combobox',{name:'Speech backend',exact:true})).toBeEnabled();
  await memory.getByRole('combobox',{name:'Speech model memory',exact:true}).selectOption('cold');
  await card.getByRole('combobox',{name:'Speech backend',exact:true}).selectOption('vulkan');expect(selections).toEqual([]);expect(installs).toBe(0);
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Simple',exact:true}).click();
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(card.getByRole('combobox',{name:'Speech backend',exact:true})).toHaveValue('vulkan');
  await card.getByRole('button',{name:'Save speech backend',exact:true}).click();await expect.poll(()=>selections.length).toBe(1);
  expect(selections).toEqual([{speech_backend:'vulkan'}]);await expect(memory.getByRole('combobox',{name:'Speech model memory',exact:true})).toHaveValue('cold');
  await memory.getByRole('button',{name:'Save model memory',exact:true}).click();await expect.poll(()=>memorySaves.length).toBe(1);
  expect(memorySaves[0].speech_mode).toBe('cold');expect(memorySaves[0]).not.toHaveProperty('speech_backend');expect(backend).toBe('vulkan');expect(installs).toBe(0);
});

test('Simple timeline updates reuse audio while an explicit new variation forces fresh cues',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});const requests:Record<string,unknown>[]=[];
  await page.route(`${HEART}/api/timeline`,async route=>{
    const body=route.request().postDataJSON();requests.push(body);await route.fulfill({headers,json:{id:'timeline-test',audio_url:'/api/audio/timeline-test.wav',sample_rate:24000,duration:2,
      blocks:body.blocks.map((row:{id:string;text:string},index:number)=>({...row,start:index,end:index+1})),srt_url:'/api/audio/timeline-test.srt',vtt_url:'/api/audio/timeline-test.vtt',cue_cache:{enabled:true,hits:0,misses:2,total:2,forced:body.force_regenerate}}});
  });
  await page.goto('/studio/');await page.getByRole('textbox',{name:'Script',exact:true}).fill('Hello everyone. Thank you for watching.');
  await page.getByRole('checkbox',{name:'Include timed subtitles',exact:true}).check();
  await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();await expect(page.getByRole('button',{name:'Update voiceover',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Update voiceover',exact:true}).click();await expect.poll(()=>requests.length).toBe(2);
  expect(requests[1]).toMatchObject({reuse_cues:true,force_regenerate:false});
  await page.getByRole('button',{name:'Generate a new variation of every sentence',exact:true}).click();await expect.poll(()=>requests.length).toBe(3);
  expect(requests[2]).toMatchObject({reuse_cues:true,force_regenerate:true});
});

test('an installed runtime can recheck changed devices without downloading or selecting it',async({page})=>{
  const heart=await mockHeart(page);let probes=0,installs=0,available=false;
  const state=()=>({requested:'pytorch',installed:true,available,supported_platform:true,hardware_available:available,state:available?'ready':'not_checked',message:available?'Compatible Vulkan device found.':'No Vulkan device was found.'});
  await page.route(`${HEART}/api/settings/speech-backend`,route=>route.fulfill({headers,json:state()}));
  await page.route(`${HEART}/api/settings/speech-backend/probe`,route=>{probes++;available=true;return route.fulfill({headers,json:state()});});
  await page.route(`${HEART}/api/settings/speech-backend/provision`,route=>{installs++;return route.fulfill({headers,json:state()});});
  await page.goto('/settings/#speech-backend');const card=page.getByRole('region',{name:'Optional speech backend',exact:true});
  await expect(card.getByRole('option',{name:'Vulkan · optional · unavailable',exact:true})).toHaveJSProperty('disabled',true);expect(probes).toBe(0);expect(installs).toBe(0);
  await card.getByRole('button',{name:'Recheck Vulkan devices',exact:true}).click();await expect.poll(()=>probes).toBe(1);
  await expect(card.getByRole('combobox',{name:'Speech backend',exact:true})).toHaveValue('pytorch');
  await expect(card.getByRole('option',{name:'Vulkan · optional',exact:true})).toHaveJSProperty('disabled',false);expect(installs).toBe(0);expect(heart.requests).toEqual([]);
});
