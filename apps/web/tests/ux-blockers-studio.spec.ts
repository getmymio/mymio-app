import {test,expect} from '@playwright/test';
import {checkpoint,HEART,mockHeart,silentWav} from './heart-fixture';

const headers={'Access-Control-Allow-Origin':'*'};
for(const width of [1440,390]){
  test(`Simple long scripts choose the full-text generation path without an unavailable Quick test at ${width}px`,async({page})=>{
    const heart=await mockHeart(page,{interfaceMode:'simple'});
    await page.setViewportSize({width,height:1000});
    await page.goto('/studio/');
    await page.getByRole('textbox',{name:'Script',exact:true}).fill('Słowo '.repeat(900));
    await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeHidden();
    await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();
    await expect(page.getByText('Long scripts are generated in subtitle blocks automatically. Your full text is kept.',{exact:true})).toBeVisible();
    expect(heart.requests).toEqual([]);
  });
}

test('evaluation explains a missing base and links to the model owner without running a comparison',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({headers,json:[{...checkpoint,id:'only-adapter',name:'Only trained adapter',is_adapter:true}]}));
  await page.goto('/fine-tuning/');
  await page.getByRole('button',{name:/Evaluate voice/}).click();
  const requirements=page.locator('#evaluation-render-requirements');
  await expect(requirements).toContainText('An original base model is required');
  await expect(requirements.getByRole('link',{name:'Open Speech models',exact:true})).toHaveAttribute('href','/models/');
  await expect(page.getByRole('button',{name:'Generate base only',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Generate both voices',exact:true})).toHaveAttribute('aria-describedby',/evaluation-render-requirements/);
  expect(heart.requests).toEqual([]);
});

test('Simple project explains where to repair a hidden subtitle split prerequisite',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.goto('/studio/');
  const text='To jest zdanie. '.repeat(101);
  await page.getByRole('textbox',{name:'Script',exact:true}).fill(text);
  await page.getByRole('checkbox',{name:'Include timed subtitles',exact:true}).check();
  await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeDisabled();
  const notice=page.locator('.interface-advanced-notice').filter({hasText:'More than 100 subtitle blocks'});
  await expect(notice).toContainText('Your words are kept');
  await notice.getByRole('button',{name:'Switch to Advanced',exact:true}).click();
  await page.getByRole('combobox',{name:'Split script by',exact:true}).selectOption('lines');
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue(text);
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeEnabled();
  expect(heart.requests).toEqual([]);
});

test('evaluation explains an unavailable saved reference and recovers after an explicit valid choice',async({page})=>{
  const heart=await mockHeart(page);
  await page.addInitScript(()=>localStorage.setItem('mymio-fine-tuning-review-v1',JSON.stringify({version:1,language:'pl',text:'Nowe zdanie do porównania.',referenceId:'removed-reference',baseId:'omnivoice',adapterId:'',notes:'',winner:''})));
  await page.goto('/fine-tuning/');await page.getByRole('button',{name:/Evaluate voice/}).click();
  await expect(page.locator('#evaluation-render-requirements')).toContainText('saved comparison recording is unavailable');
  await expect(page.locator('#evaluation-render-requirements').getByRole('link',{name:'Open My Voices',exact:true})).toHaveAttribute('href','/voices/');
  await expect(page.getByRole('button',{name:'Generate base only',exact:true})).toBeDisabled();
  await page.getByRole('combobox',{name:'Evaluation reference recording',exact:true}).selectOption('ref-test');
  await expect(page.getByRole('button',{name:'Generate base only',exact:true})).toBeEnabled();
  await expect(page.locator('#evaluation-render-requirements')).toHaveCount(0);
  expect(heart.requests).toEqual([]);
});

test('export tools explain their disabled action and provide the setup recovery link',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(`${HEART}/api/health`,route=>route.fulfill({headers,json:{status:'ok',engine_available:true,device:'cpu',training_available:false,ffmpeg_available:false}}));
  await page.goto('/studio/');
  const exporter=page.getByRole('region',{name:'Video and voiceover export',exact:true});
  await expect(exporter.locator('#studio-export-availability')).toContainText('Video export tools need setup');
  await expect(exporter.getByRole('link',{name:'Open Status & setup for repair instructions',exact:true})).toHaveAttribute('href','/settings/#workspace-status');
  await expect(exporter.getByRole('button',{name:'Export voiceover video',exact:true})).toHaveAttribute('aria-describedby',/studio-export-availability/);
  expect(heart.requests).toEqual([]);
});

test('a hung export status check times out and recovers by checking the acknowledged job again',async({page})=>{
  const heart=await mockHeart(page);let checks=0,release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  await page.addInitScript(heart=>sessionStorage.setItem(`mymio:last-video-export:v1:${heart}`,JSON.stringify({id:'timeout-export',name:'My acknowledged film',settings:'[]',saved_at:Date.now()})),HEART);
  await page.route(`${HEART}/api/jobs/timeout-export`,async route=>{
    checks++;
    if(checks===2)await pending;
    const complete=checks>2;
    await route.fulfill({headers,json:{id:'timeout-export',kind:'video_export',status:complete?'complete':'running',progress:complete?100:null,message:complete?'Export recovered.':'Encoding your video.',eta_seconds:null,result:complete?{video_url:'/api/studio/exports/timeout-export'}:null}}).catch(()=>{});
  });
  try{
    await page.goto('/studio/');
    const exporter=page.getByRole('region',{name:'Video and voiceover export',exact:true});
    await exporter.getByRole('button',{name:'Resume previous export',exact:true}).click();
    await expect(exporter.getByRole('alert')).toContainText('status check timed out',{timeout:12000});
    await expect(exporter.getByRole('alert')).toContainText('Do not start another export');
    await expect(exporter.getByRole('button',{name:'Download MP4',exact:true})).toBeVisible({timeout:10000});
    await expect(exporter.getByRole('alert')).toHaveCount(0);
    expect(checks).toBeGreaterThanOrEqual(3);expect(heart.requests).toEqual([]);
  }finally{release();}
});

test('denied training microphone access offers WAV recovery without losing pending words',async({page})=>{
  const heart=await mockHeart(page);
  await page.addInitScript(()=>Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia:async()=>{throw new DOMException('Permission denied','NotAllowedError');}}}));
  await page.goto('/fine-tuning/');
  await page.locator('input[type=file][accept=".wav"]').setInputFiles({name:'Pending words.wav',mimeType:'audio/wav',buffer:silentWav()});
  const words=page.getByRole('textbox',{name:'Exact transcript for Pending words.wav',exact:true});
  await words.fill('Moje zachowane słowa.');
  await page.getByRole('button',{name:'Record prompt 1',exact:true}).click();
  const help=page.locator('.training-microphone-help');
  await expect(help).toHaveAttribute('role','alert');
  await expect(help).toContainText(/microphone.*permission|browser.*microphone/i);
  await expect(words).toHaveValue('Moje zachowane słowa.');
  const chooser=page.waitForEvent('filechooser');await help.getByRole('button',{name:'Choose WAV files instead',exact:true}).click();
  await(await chooser).setFiles({name:'Another recording.wav',mimeType:'audio/wav',buffer:silentWav()});
  await expect(page.getByTestId('pending-training-sample')).toHaveCount(2);
  await expect(words).toHaveValue('Moje zachowane słowa.');
  await expect(help).toHaveCount(0);
  expect(heart.requests).toEqual([]);
});

test('a confirmed missing export releases its busy state and removes the unusable shortcut',async({page})=>{
  const heart=await mockHeart(page);let checks=0;
  await page.addInitScript(heart=>sessionStorage.setItem(`mymio:last-video-export:v1:${heart}`,JSON.stringify({id:'removed-export',name:'Earlier film',settings:'[]',saved_at:Date.now()})),HEART);
  await page.route(`${HEART}/api/jobs/removed-export`,async route=>{
    checks++;
    await route.fulfill({status:checks===1?200:404,headers,json:checks===1?{id:'removed-export',kind:'video_export',status:'running',progress:null,message:'Encoding earlier film.',eta_seconds:null,result:null}:{detail:'This export is not stored.'}});
  });
  await page.goto('/studio/');
  const exporter=page.getByRole('region',{name:'Video and voiceover export',exact:true});
  await exporter.getByRole('button',{name:'Resume previous export',exact:true}).click();
  await expect(exporter.getByRole('alert')).toContainText('start a new export');
  await expect(exporter.getByRole('button',{name:'Exporting video…',exact:true})).toHaveCount(0);
  await expect(exporter.getByRole('button',{name:'Export voiceover video',exact:true})).toBeVisible();
  expect(await page.evaluate(heart=>sessionStorage.getItem(`mymio:last-video-export:v1:${heart}`),HEART)).toBeNull();
  expect(checks).toBe(2);expect(heart.requests).toEqual([]);
});
