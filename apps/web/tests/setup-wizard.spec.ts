import {test,expect,type Locator} from '@playwright/test';
import {version} from '../../../package.json';
import {mockHeart,HEART,reference,checkpoint} from './heart-fixture';

const setupBase=process.env.MYMIO_LIVE_TEST_PREFIX??'';

async function expectStepArt(wizard:Locator,step:number){
  const art=wizard.locator('.setup-step-illustration');
  await expect(art).toHaveCount(1);
  await expect(art).toHaveAttribute('data-setup-art',String(step));
  await expect(art).toHaveAttribute('lang','en');
  await expect(art).toHaveAttribute('translate','no');
  await expect(art).toBeVisible();
  return art;
}

test('Live keeps a first-run task accessible and opens setup on My Voices',async({page})=>{
  test.skip(!setupBase,'The first-run entry point is specific to packaged Live.');
  await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  await page.goto(setupBase+'/settings/#local-data');
  const data=page.getByRole('heading',{name:'Data & privacy',exact:true});
  await expect(data).toBeVisible();
  await expect(data).toBeFocused();
  await page.getByRole('navigation',{name:'Settings sections'}).getByRole('link',{name:'Performance',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Set up Yap!',exact:true});
  await expect(dialog).toHaveCount(0);
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name:'My voices',exact:true}).click();
  await expectStepArt(dialog,0);
  await expect(dialog.getByRole('link',{name:'Browse Add-ons and their setup guides'})).toHaveAttribute('href',setupBase+'/addons/');
  await page.mouse.click(6,6);
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name:'My voices',exact:true})).toBeFocused();
});

test('first setup still opens without persistent storage and respects dismissal in this tab',async({page})=>{
  await mockHeart(page,{firstRun:true,interfaceMode:null,automaticGuides:true});
  await page.addInitScript(()=>{
    sessionStorage.setItem('mymio:guide-fallback:mymio:guides:v1:automatic','off');
    Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Storage disabled','SecurityError');}});
  });
  await page.goto(setupBase+'/voices/');
  const wizard=page.getByRole('dialog',{name:'Set up Yap!',exact:true});
  await expect(wizard).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(wizard).not.toBeVisible();
  await page.reload();
  await expect(page.getByRole('button',{name:'Open setup wizard'})).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button',{name:'Open setup wizard'}).click();
  await expect(wizard).toBeVisible();
});

test('Help uses this version’s download and shows the source setup steps',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await page.goto(setupBase+'/voices/');
  await page.getByRole('button',{name:'Help and getting started',exact:true}).click();
  const help=page.getByRole('dialog');
  await help.getByText('Downloads and installation',{exact:true}).click();

  const repository='https://github.com/getmymio/mymio-app';
  await expect(help.getByRole('link',{name:'Download the release ZIP',exact:true}))
    .toHaveAttribute('href',`${repository}/archive/refs/tags/v${version}.zip`);
  await expect(help.getByRole('link',{name:'View release on GitHub',exact:true}))
    .toHaveAttribute('href',`${repository}/releases/tag/v${version}`);
  await expect(help.getByText('setup.bat',{exact:true})).toBeVisible();
  await expect(help.getByText('setup.command',{exact:true}).first()).toBeVisible();
});

test('the welcome art respects reduced motion, fits a narrow window and opens voice creation',async({page})=>{
  await page.setViewportSize({width:360,height:740});
  await page.emulateMedia({reducedMotion:'reduce'});
  await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  await page.route(HEART+'/api/references',route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[]}));
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  const illustration=await expectStepArt(dialog,0);
  await expect(illustration).toHaveAttribute('data-playing','false');
  await expect(dialog.getByRole('img')).toHaveAccessibleName(/\S/);
  expect(await illustration.evaluate(art=>art.getAnimations({subtree:true}).filter(animation=>animation.playState==='running').length)).toBe(0);
  expect(await dialog.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.getByRole('link',{name:'Create your first voice'}).click();
  await expect(page).toHaveURL(/\/voices\/#your-voice$/);
});

test('first-time speech setup explains the goal, resumes a failed download, and hands off to the first voice',async({page})=>{
  await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  let state:'available'|'running'|'failed'|'complete'='available';
  let downloads=0;
  const job=()=>({
    id:'setup-download-'+downloads,kind:'download:omnivoice',status:state,
    progress:state==='complete'?100:42,eta_seconds:90,
    message:state==='failed'?'The model drive is unavailable.':'Saving model files.',result:null,
  });
  await page.route(HEART+'/api/references',route=>route.fulfill({headers,json:[]}));
  await page.route(HEART+'/api/checkpoints',route=>route.fulfill({headers,json:[{
    ...checkpoint,status:state==='complete'?'ready':'available',size_bytes:250_000_000,downloadable:true,
  }]}));
  await page.route(HEART+'/api/jobs',route=>route.fulfill({headers,json:downloads?[job()]:[]}));
  await page.route(HEART+'/api/jobs/setup-download-*',route=>route.fulfill({headers,json:job()}));
  await page.route(HEART+'/api/checkpoints/omnivoice/download',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    downloads++;state='running';return route.fulfill({headers,json:job()});
  });

  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await expectStepArt(dialog,0);
  const next=dialog.getByRole('button',{name:'Next',exact:true});
  await next.click();await next.click();
  await expectStepArt(dialog,2);
  await expect(next).toBeDisabled();
  expect(downloads).toBe(0);
  const download=dialog.getByRole('button',{name:'Download OmniVoice'});
  await download.click();
  await expect(dialog.getByRole('progressbar',{name:'Speech model installation'})).toHaveAttribute('value','42');
  await expect(dialog.getByText('42% complete · about 2 min left')).toBeVisible();
  await expect(download).toHaveCount(0);
  await dialog.getByRole('button',{name:'Close dialog'}).click();
  state='failed';
  await page.getByRole('button',{name:'Open setup wizard'}).click();
  await expect(dialog.getByRole('alert')).toContainText('The model drive is unavailable.');
  await expectStepArt(dialog,2);
  await expect(next).toBeDisabled();
  expect(downloads).toBe(1);
  await download.click();
  await expect(dialog.getByRole('progressbar',{name:'Speech model installation'})).toBeVisible();
  state='complete';
  await expect(next).toBeEnabled();
  await expect(dialog.getByRole('status').filter({hasText:'Already installed.'})).toBeVisible();
  await next.click();
  await expectStepArt(dialog,8);
  await expect(dialog.getByRole('link',{name:'Create your first voice'})).toBeVisible();
  expect(downloads).toBe(2);
});

test('resuming on an optional tool shows that step on its first visible frame while status is pending',async({page})=>{
  await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  const painted:string[]=[];
  await page.exposeFunction('reportSetupPaint',(value:string)=>painted.push(value));
  await page.addInitScript((origin)=>{
    sessionStorage.setItem('mymio:setup-step:v1:'+origin,JSON.stringify({step:4,extras:true,history:[0,1,2,3]}));
    function observeFirstPaint(){
      const wizard=document.querySelector<HTMLDialogElement>('dialog[open][aria-labelledby="first-setup-title"]');
      if(!wizard||!wizard.getClientRects().length){requestAnimationFrame(observeFirstPaint);return;}
      const art=wizard.querySelector<HTMLElement>('.setup-step-illustration');
      const value=art?.getClientRects().length?art.dataset.setupArt??'missing':'missing';
      const report: (value:string)=>Promise<unknown>=Reflect.get(window,'reportSetupPaint');
      void report(value);
    }
    requestAnimationFrame(observeFirstPaint);
  },HEART);
  let release:()=>void=()=>{};
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let requested=false;
  await page.route(HEART+'/api/voice-import/config',async route=>{
    requested=true;
    await gate;
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{runtime:{ready:false,models:[]}}});
  });
  try{
    await page.goto(setupBase+'/voices/');
    const wizard=page.getByRole('dialog',{name:'Set up Yap!'});
    await expect.poll(()=>painted).toEqual(['4']);
    await expect.poll(()=>requested).toBe(true);
    await expect(wizard.getByRole('heading',{name:'Video voice import',exact:true})).toBeVisible();
    const art=await expectStepArt(wizard,4);
    await expect(art).toHaveAccessibleName(/video voice import/i);
    await expect(wizard.getByRole('status').filter({hasText:'Checking what is installed'})).toBeVisible();
  }finally{release();}
});

test('setup opens the incomplete saved voice for repair, including when the library search hides it',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  heart.profiles.push({id:'needs-words',name:'Interview voice',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1});
  await page.route(HEART+'/api/references',route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[{...reference,transcript:''}]}));
  await page.goto(setupBase+'/voices/');
  await page.getByRole('searchbox',{name:'Search voices'}).fill('An unrelated name');
  await page.getByRole('button',{name:'Open setup wizard'}).click();
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await expect(dialog.getByRole('link',{name:'Test a saved voice privately'})).toHaveCount(0);
  await dialog.getByRole('link',{name:'Review saved voice'}).click();
  const card=page.getByRole('article',{name:'Voice profile Interview voice'});
  await expect(card).toBeFocused();
  await card.getByRole('button',{name:'Add recording transcript'}).click();
  await expect(page.getByRole('textbox',{name:'Exact recording transcript'})).toBeEditable();
  expect(heart.requests).toEqual([]);
});

test('setup selects a testable voice in a mixed library',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  heart.profiles.push(
    {id:'missing-take',name:'Needs repair',reference_id:'missing',checkpoint_id:checkpoint.id,speed:1},
    {id:'ready-voice',name:'Everyday Polish',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1}
  );
  await page.goto(setupBase+'/voices/');
  await page.getByRole('button',{name:'Open setup wizard'}).click();
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await expect(dialog.getByRole('link',{name:'Test a saved voice privately'})).toHaveAttribute('href',setupBase+'/sandbox/?tab=tts&voice=ready-voice');
  await expect(dialog.getByText(/Hear Everyday Polish/)).toBeVisible();
  expect(heart.requests).toEqual([]);
});

test('an installed compatible alternate is enough for first-time speech setup',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  const headers={'Access-Control-Allow-Origin':'*'};
  await page.route(HEART+'/api/references',route=>route.fulfill({headers,json:[]}));
  await page.route(HEART+'/api/checkpoints',route=>route.fulfill({headers,json:[
    {...checkpoint,status:'available',downloadable:true},
    {...checkpoint,id:'polish-base',name:'Community Polish',languages:['Polish'],language_codes:['pl']},
  ]}));
  await page.route(HEART+'/api/chat/language-preference',route=>route.fulfill({headers,json:{language:'sv',configured:true,languages:[{id:'sv',name:'Swedish'}]}}));
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await expect(dialog.getByRole('link',{name:'Create your first voice'})).toBeVisible();
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByText('Community Polish is ready for voice generation.')).toBeVisible();
  await expect(dialog.locator('svg.sa-diagram')).toContainText('Compatible speech model');
  await expect(dialog.getByText(/speech packages do not list Swedish/)).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Download OmniVoice'})).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeEnabled();
  expect(heart.requests).toEqual([]);
});

test('an untranscribed first recording can be completed directly from setup',async({page})=>{
  await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  await page.route(HEART+'/api/references',route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[{...reference,transcript:''}]}));
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await dialog.getByRole('link',{name:'Review your recording'}).click();
  await expect(page.getByRole('tab',{name:/Recordings/})).toHaveAttribute('aria-selected','true');
  await expect(page.locator('#reference-recording-'+reference.id)).toBeVisible();
});

test('a full model drive can be rechecked in place before starting the download',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  let freeBytes=1_000_000;
  await page.route(HEART+'/api/checkpoints',route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[{
    ...checkpoint,status:'available',downloadable:true,size_bytes:100_000_000,
    installation_space:{remaining_bytes:80_000_000,free_bytes:freeBytes},
  }]}));
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  for(let i=0;i<2;i++)await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByText(/too little space/)).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Download OmniVoice'})).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeDisabled();
  freeBytes=90_000_000;
  await dialog.getByRole('button',{name:'Check free space again'}).click();
  await expect(dialog.getByRole('button',{name:'Download OmniVoice'})).toBeEnabled();
  await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeDisabled();
  expect(heart.requests).toEqual([]);
});

test('a disconnected setup points to the local launcher and recovers in the open guide',async({page})=>{
  await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  let connected=true;
  await page.route(HEART+'/api/health',route=>connected
    ?route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{status:'ok',engine_available:true,ffmpeg_available:true,device:'cpu',training_available:false}})
    :route.abort());
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByText('Installed and ready',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Close dialog'}).click();
  connected=false;
  await page.getByRole('button',{name:'Open setup wizard'}).click();
  await expect(dialog.getByRole('alert')).toContainText('choose “Start Yap!” in the launcher');
  await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeDisabled();
  connected=true;
  await dialog.getByRole('button',{name:'Retry status'}).click();
  await expect(dialog.getByText('Installed and ready',{exact:true})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeEnabled();
});

test('proposes the preferred persona download while showing the current fallback',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true});
  const gemma='gemma4-e4b-it-q4_0',small='smollm2-360m-q8';
  const headers={'Access-Control-Allow-Origin':'*'};
  await page.route(`${HEART}/api/chat/models`,route=>route.fulfill({headers,json:[
    {id:small,name:'English Small',language_codes:['en'],status:'ready',size_bytes:386000000,license:'Apache-2.0'},
    {id:gemma,name:'Gemma 4 E4B',language_codes:['en'],status:'available',size_bytes:3200000000,license:'Apache-2.0',persona_preferred:true},
  ]}));
  await page.route(`${HEART}/api/chat/status`,route=>route.fulfill({headers,json:{runtime_available:true,model_selection:'recommended',
    model_resolution:{language:'en',requested_model_id:gemma,selected_model_id:small,fallback_used:true}}}));
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await dialog.getByLabel(/Include optional tools/).check();
  for(let n=0;n<3;n++)await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByLabel('AI model')).toHaveValue(gemma);
  await expect(dialog.getByText('Replies in EN · English Small (fallback)',{exact:true})).toBeVisible();
  await expect(dialog.getByText('Gemma 4 E4B needs a download. English Small is ready for replies.',{exact:true})).toBeVisible();
  await expect(dialog.getByText('Recommended for fuller persona replies.',{exact:true})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Download selected model',exact:true})).toBeEnabled();
  expect(heart.requests).toEqual([]);
});

test('main language setup recommends the two Polish models and installs only on request',async({page})=>{
  await page.setViewportSize({width:1366,height:768});
  const heart=await mockHeart(page,{firstRun:true});
  const fast='bielik-1.5b-v3-q4',quality='bielik-4.5b-v3-q4';
  const fastName='Bielik 1.5B v3 - Polish',qualityName='Bielik 4.5B v3.0 Instruct';
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,PUT,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type'};
  let language='en';
  const writes:{path:string;body:unknown}[]=[];
  const preference=()=>({language,configured:language==='pl',languages:[{id:'en',name:'English'},{id:'pl',name:'Polish'}],
    fast_model_id:language==='pl'?fast:null,fast_model_name:language==='pl'?fastName:null,
    quality_model_id:language==='pl'?quality:null,quality_model_name:language==='pl'?qualityName:null});
  await page.route(`${HEART}/api/chat/language-preference`,route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    if(route.request().method()==='PUT'){
      const body=route.request().postDataJSON();language=body.language;
      writes.push({path:'language',body});
    }
    return route.fulfill({headers,json:preference()});
  });
  await page.route(`${HEART}/api/chat/models`,route=>route.fulfill({headers,json:[
    {id:'qwen3.5-0.8b-q4',name:'Qwen3.5 0.8B',language_codes:['en','pl'],status:'ready',size_bytes:550000000},
    {id:fast,name:fastName,language_codes:['pl'],status:'ready',size_bytes:972797408,persona_fast_for:['pl']},
    {id:quality,name:qualityName,language_codes:['pl'],status:'available',size_bytes:2878886912,persona_preferred_for:['pl']},
  ]}));
  await page.route(`${HEART}/api/chat/status`,route=>route.fulfill({headers,json:{runtime_available:true,model_selection:'recommended',
    model_resolution:{language,requested_model_id:fast,selected_model_id:fast,fallback_used:false}}}));
  const job={id:'bielik-download',kind:`chat:model:${quality}`,status:'running',progress:27,message:'Downloading',eta_seconds:null,result:null};
  await page.route(`${HEART}/api/jobs/${job.id}`,route=>route.fulfill({headers,json:job}));
  await page.route(`${HEART}/api/chat/models/${quality}/download`,route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    writes.push({path:'download',body:quality});
    return route.fulfill({headers,json:job});
  });
  await page.goto(setupBase+'/voices/');
  const wizard=page.getByRole('dialog',{name:'Set up Yap!'});
  const mainLanguage=wizard.getByLabel('Main language');
  await expect(mainLanguage).toHaveValue('');
  await mainLanguage.selectOption('pl');
  await expect(mainLanguage).toHaveValue('pl');
  await expect(wizard.getByRole('region',{name:'Language setup'})).toContainText(`Recommended AI for Polish · Fast ${fastName} · Fuller ${qualityName}`);
  expect(writes).toEqual([{path:'language',body:{language:'pl'}}]);
  await wizard.getByRole('button',{name:'Close dialog'}).click();
  await page.getByRole('button',{name:'Open setup wizard'}).click();
  await expect(mainLanguage).toHaveValue('pl');
  await wizard.getByLabel(/Include optional tools/).check();
  for(let n=0;n<3;n++)await wizard.getByRole('button',{name:'Next',exact:true}).click();
  const recommendations=wizard.getByRole('region',{name:'AI recommendations for Polish'});
  await expect(recommendations).toContainText(`Fast · ${fastName} · Installed`);
  await expect(recommendations).toContainText(`Fuller · ${qualityName} · Download needed`);
  await expect(wizard.getByLabel('AI model')).toHaveValue(fast);
  await wizard.getByLabel('AI model').selectOption(quality);
  expect(writes).toHaveLength(1);
  await wizard.getByRole('button',{name:'Download selected model',exact:true}).click();
  await expect(wizard.getByRole('progressbar',{name:'AI replies installation'})).toHaveAttribute('value','27');
  expect(writes).toEqual([{path:'language',body:{language:'pl'}},{path:'download',body:quality}]);
  expect(heart.requests).toEqual([]);
});

test('an installed model is assigned to replies only after the user chooses it',async({page})=>{
  await mockHeart(page,{firstRun:true});
  const chosen='qwen3.5-0.8b-q4',old='smollm2-360m-q8';
  const model=(id:string,name:string)=>({id,name,status:'ready',language_codes:['en'],size_bytes:512000000,license:'Apache-2.0'});
  const status=(id:string)=>({runtime_available:true,model_selection:'per_language',model_resolution:{language:'en',requested_model_id:id,selected_model_id:id,fallback_used:false}});
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,PUT,OPTIONS','Access-Control-Allow-Headers':'Content-Type'};
  const writes:unknown[]=[];
  await page.route(`${HEART}/api/chat/language-preference`,route=>route.fulfill({headers,json:{configured:true,language:'pl',languages:[{id:'en',name:'English'},{id:'pl',name:'Polish'}]}}));
  await page.route(`${HEART}/api/chat/models`,route=>route.fulfill({headers,json:[model(old,'Existing model'),model(chosen,'New model')]}));
  await page.route(`${HEART}/api/chat/status`,route=>route.fulfill({headers,json:status(old)}));
  await page.route(`${HEART}/api/chat/settings/reply-model`,route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    writes.push(route.request().postDataJSON());return route.fulfill({headers,json:status(chosen)});
  });
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await expect(dialog.getByLabel('Main language')).toHaveValue('pl');
  await dialog.getByLabel(/Include optional tools/).check();
  for(let n=0;n<3;n++)await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByText(/Replies in EN · Existing model/)).toBeVisible();
  await expect(dialog.getByLabel('AI model')).toHaveValue(old);
  await dialog.getByLabel('AI model').selectOption(chosen);
  expect(writes).toEqual([]);
  await dialog.getByRole('button',{name:'Use for EN replies'}).click();
  await expect(dialog.getByText(/Replies in EN · New model/)).toBeVisible();
  expect(writes).toEqual([{language:'en',model_id:chosen}]);
});

test.describe('English illustrated setup in a Polish browser',()=>{
test.use({locale:'pl-PL'});
test('guides a first-time user through required and optional setup without automatic downloads',async({page})=>{
  await page.setViewportSize({width:1366,height:768});
  await page.emulateMedia({reducedMotion:'no-preference'});
  const heart=await mockHeart(page,{firstRun:true});const writes:string[]=[];
  page.on('request',request=>{if(request.url().startsWith(HEART)&&['POST','PUT','PATCH','DELETE'].includes(request.method()))writes.push(request.url());});
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!',exact:true});
  await expect(dialog).toBeVisible();
  const topics=[/setup/i,/speech engine/i,/speech model/i,/repl(y|ies)/i,/video voice import/i,/speech review adviser/i,/word timing/i,/fine-tuning/i,/next step/i];
  const illustratedActions=['Include optional tools','Audio tools','OmniVoice','One more round?','Review speaker clips','Request advice','support!','NVIDIA CUDA','Name your first voice'];
  async function current(step:number){
    const art=await expectStepArt(dialog,step);
    await expect(art).toHaveAccessibleName(topics[step]);
    const diagram=art.locator('svg.sa-diagram');
    await expect(diagram).toBeVisible();
    await expect(diagram).toContainText(illustratedActions[step]);
    await expect(art).toHaveAccessibleDescription(/\S+/);
    await expect.poll(()=>diagram.evaluate(node=>node.getAnimations({subtree:true}).length)).toBeGreaterThan(0);
    await expect(dialog.getByRole('button',{name:step===8?'Finish':'Next',exact:true})).toBeInViewport({ratio:1});
    await expect(page.getByRole('dialog')).toHaveCount(1);
  }
  await current(0);
  await dialog.getByRole('checkbox',{name:/Include optional tools/}).check();
  await expect(dialog.getByLabel('Setup progress')).toContainText('Step 1 of 9');
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await current(1);
  await expect(dialog.getByText('Essential for speech', {exact:true})).toBeVisible();
  await expect(dialog.getByRole('heading',{name:'Speech engine',exact:true})).toBeFocused();
  await expect(dialog.getByText('Installed and ready',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await current(2);
  await expect(dialog.getByText('Essential for voice generation',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await current(3);
  await expect(dialog.getByText('Optional',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await current(4);
  await expect(dialog.getByRole('heading',{name:'Video voice import'})).toBeFocused();
  const tools=dialog.locator('details').filter({hasText:'Tools and download sizes'});
  await expect(tools.locator('li').first()).toBeHidden();
  await tools.locator('summary').focus();await page.keyboard.press('Enter');
  await expect(tools.locator('li').first()).toBeVisible();
  await dialog.getByRole('button',{name:'Skip remaining optional tools',exact:true}).click();
  await current(8);
  await expect(dialog.getByRole('heading',{name:'Ready',exact:true})).toBeFocused();
  await dialog.getByRole('button',{name:'Back',exact:true}).click();
  await current(4);
  await expect(dialog.getByRole('heading',{name:'Video voice import'})).toBeFocused();
  for(const [step,title] of [[5,'Speech review adviser'],[6,'Word timing'],[7,'Fine-tuning'],[8,'Ready']] as const){
    await dialog.getByRole('button',{name:'Next',exact:true}).click();
    await current(step);
    await expect(dialog.getByRole('heading',{name:title,exact:true})).toBeFocused();
  }
  await dialog.getByRole('button',{name:'Finish',exact:true}).click();
  await expect(dialog).not.toBeVisible();expect(writes).toEqual([]);expect(heart.requests).toEqual([]);
  await page.reload();await expect(dialog).not.toBeVisible();
  await page.getByRole('button',{name:'Open setup wizard',exact:true}).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await dialog.getByRole('button',{name:'Skip installed steps',exact:true}).click();
  await expect(dialog.getByRole('heading',{name:'Ready',exact:true})).toBeFocused();
  await dialog.getByRole('button',{name:'Back',exact:true}).click();
  await expect(dialog.getByRole('heading',{name:'Speech engine',exact:true})).toBeFocused();
});
});

test('blocks skipping a missing essential component and lets the user open setup without reopening the wizard',async({page})=>{
  await mockHeart(page,{firstRun:true});
  await page.route(`${HEART}/api/health`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{status:'ok',engine_available:false,device:'cpu',training_available:false}}));
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!',exact:true});
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeDisabled();
  await expect(dialog.getByText(/Quit MyMio Core.*Setup \/ repair/)).toBeVisible();
  await expect(dialog.getByRole('button',{name:/^Skip/})).toHaveCount(0);
  await dialog.getByRole('link',{name:'Open speech setup',exact:true}).click();
  await expect(page).toHaveURL(/\/settings\/\?returnTo=%2Fvoices%2F#setup-help/);
  await expect(page.locator('#setup-help')).toContainText('Quit MyMio Core');
  await expect(dialog).not.toBeVisible();
  await page.getByRole('button',{name:'Open setup wizard',exact:true}).click();
  await expect(dialog).toBeVisible();
});

test('optional setup explains blocked runtimes and installed features without starting downloads',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  const headers={'Access-Control-Allow-Origin':'*'};
  const unsupported='Open the installed Mymio app in its private environment to install a supported local chat runtime.';
  const training='Voice fine-tuning currently uses NVIDIA CUDA in Mymio. Select NVIDIA CUDA when available, or create a voice from a recording without training.';
  await page.route(HEART+'/api/health',route=>route.fulfill({headers,json:{status:'ok',engine_available:true,ffmpeg_available:true,device:'cpu',training_available:false,training_message:training}}));
  await page.route(HEART+'/api/chat/status',route=>route.fulfill({headers,json:{runtime_available:false,installation_available:false,message:unsupported}}));
  await page.route(HEART+'/api/chat/models',route=>route.fulfill({headers,json:[{id:'ccore-qwen3.5-4b-3d-coder-q4',status:'ready'}]}));
  await page.route(HEART+'/api/voice-import/config',route=>route.fulfill({headers,json:{runtime:{ready:true,baseline_model_ids:['whisper-base'],models:[{id:'whisper-base',name:'Whisper Base',ready:true}]}}}));
  await page.route(HEART+'/api/alignment',route=>route.fulfill({headers,json:{installed:true,enabled:false,runtime_available:true}}));
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  const next=dialog.getByRole('button',{name:'Next',exact:true});
  await dialog.getByRole('checkbox',{name:/Include optional tools/}).check();
  for(let step=0;step<3;step++)await next.click();
  await expect(dialog.getByText(unsupported,{exact:true})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Install local AI engine',exact:true})).toHaveCount(0);
  await expect(dialog.getByText(/turn on AI companion in Streamer/)).toBeVisible();
  await next.click();
  await expect(dialog.getByText('Analysis tools are ready',{exact:true})).toBeVisible();
  await expect(dialog.getByText('Automatically save voices that pass technical checks',{exact:true})).toBeVisible();
  await next.click();
  await expect(dialog.getByText('Adviser model already installed',{exact:true})).toBeVisible();
  await expect(dialog.getByText(/In My Voices → Review generated audio/)).toBeVisible();
  await expect(dialog.getByText('Suggest generation settings',{exact:true})).toBeVisible();
  await expect(dialog.getByText(unsupported,{exact:true})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Install local AI engine',exact:true})).toHaveCount(0);
  await next.click();
  await expect(dialog.getByText('Word timing is installed and switched off.',{exact:true})).toBeVisible();
  await expect(dialog.getByRole('link',{name:'Open word timing settings'})).toHaveAttribute('href',setupBase+'/models/#word-timing');
  await expect(dialog.getByRole('button',{name:'Download word timing',exact:true})).toHaveCount(0);
  await next.click();
  await expect(dialog.getByText(training,{exact:true})).toBeVisible();
  await expect(dialog.getByRole('link',{name:'Open performance settings'})).toHaveAttribute('href',setupBase+'/settings/#processing');
  await next.click();
  await expect(dialog.getByRole('heading',{name:'Ready',exact:true})).toBeVisible();
  expect(heart.requests).toEqual([]);
});

test('the four-step default opens recording on first use without looking for optional models',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  await page.route(HEART+'/api/references',route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[]}));
  const reads:string[]=[];
  page.on('request',request=>{const path=new URL(request.url()).pathname;if(['/api/chat/models','/api/voice-import/config','/api/alignment'].includes(path)||path.startsWith('/api/settings/model-memory/ai-devices'))reads.push(path);});
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await expect(dialog.getByLabel('Setup progress')).toContainText('Step 1 of 4');
  await expect(dialog.getByRole('link',{name:'Create your first voice'})).toHaveAttribute('href',setupBase+'/voices/#your-voice');
  for(let step=0;step<3;step++)await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByLabel('Setup progress')).toContainText('Step 4 of 4');
  await dialog.getByRole('link',{name:'Create your first voice'}).click();
  await expect(page).toHaveURL(/\/voices\/#your-voice$/);
  await expect(page.locator('#your-voice')).toBeVisible();
  expect(reads).toEqual([]);expect(heart.requests).toEqual([]);
});

test('a ready library opens directly and the wizard sends its saved voice to a private text test',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  heart.profiles.push({id:'returning-voice',name:'Returning voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  await page.goto(setupBase+'/voices/');
  await expect(page.getByText('Returning voice',{exact:true}).first()).toBeVisible();
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button',{name:'Open setup wizard'}).click();
  await expectStepArt(dialog,0);
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await dialog.getByRole('button',{name:'Skip installed steps',exact:true}).click();
  const ready=await expectStepArt(dialog,8);
  await expect(ready).toHaveAccessibleDescription(/Speech sandbox.*saved voice privately/i);
  await dialog.getByRole('link',{name:'Test a saved voice privately'}).click();
  await expect(page).toHaveURL(/\/sandbox\/\?tab=tts&voice=returning-voice$/);
  expect(heart.requests).toEqual([]);
});

test('a transcribed recording fast-starts profile creation without asking to record again',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true});
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  await expect(dialog).toContainText('You already have a transcribed recording');
  await dialog.getByRole('link',{name:'Create your first voice'}).click();
  await expect(page.locator('#create-voice-profile')).toBeVisible();
  expect(heart.requests).toEqual([]);
});

test('setup sends a first-time user with only a shout to an Everyday recording',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  await page.route(HEART+'/api/references',route=>route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*'},
    json:[{...reference,name:'Saved shout',emotion:'excited',speech_type:'shout'}],
  }));
  await page.goto(setupBase+'/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Yap!'});
  const continueLink=dialog.getByRole('link',{name:'Create your first voice',exact:true});
  await expect(continueLink).toHaveAttribute('href',setupBase+'/voices/#your-voice');
  await expect(dialog).toContainText('Start with a neutral, everyday recording');
  await continueLink.click();
  await expect(page.getByRole('tab',{name:'Record microphone',exact:true})).toBeFocused();
  await expect(page.getByRole('region',{name:'Record or upload a voice'})).toBeVisible();
  expect(heart.requests).toEqual([]);
});

test('downloads the required speech model only on request and waits for it to finish',async({page})=>{
  await mockHeart(page,{firstRun:true});let installed=false,downloads=0;
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({headers,json:[{id:'omnivoice',name:'OmniVoice',model:'OmniVoice',status:installed?'ready':'available',downloadable:!installed,size_bytes:1000000000}]}));
  await page.route(`${HEART}/api/checkpoints/omnivoice/download`,async route=>{downloads++;await route.fulfill({headers,json:{id:'install-model',kind:'download:omnivoice',status:'running',progress:25,message:'Downloading',eta_seconds:null,result:null}});});
  await page.route(`${HEART}/api/jobs/install-model`,async route=>{installed=true;await route.fulfill({headers,json:{id:'install-model',kind:'download:omnivoice',status:'complete',progress:100,message:'Installed',eta_seconds:null,result:null}});});
  await page.goto(setupBase+'/voices/');const dialog=page.getByRole('dialog',{name:'Set up Yap!',exact:true});
  await dialog.getByRole('button',{name:'Next',exact:true}).click();await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeDisabled();
  await expect(dialog.getByRole('button',{name:/^Skip/})).toHaveCount(0);expect(downloads).toBe(0);
  await dialog.getByRole('button',{name:'Download OmniVoice',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeEnabled();expect(downloads).toBe(1);
});
