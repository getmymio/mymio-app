import {expect,test} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const app = process.env.MYMIO_LIVE_TEST_PREFIX ?? '';

test('opening Help during first connection keeps the walkthrough in focus',async({page})=>{
  await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  let connect!:()=>void;
  const connectionGate=new Promise<void>(resolve=>{connect=resolve;});
  await page.route(HEART+'/api/health',async route=>{await connectionGate;await route.fallback();});
  await page.goto(app+'/voices/');
  try {
    await page.getByRole('button',{name:'Help and getting started',exact:true}).click();
    const help=page.getByRole('dialog',{name:'Getting started'});
    await expect(help.getByText('Checking the local speech tools…')).toBeVisible();
    connect();
    await expect(help.getByRole('link',{name:'Use a saved recording'}).or(help.getByRole('link',{name:'Create your first voice'}))).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await help.getByRole('button',{name:'Got it'}).click();
    await expect(page.getByRole('dialog',{name:'Set up Mymio'})).toBeVisible();
  }finally{connect();}
});

test('the private voice diagram follows the real checks, render and manual playback on a small screen',async({page},testInfo)=>{
  await page.setViewportSize({width:360,height:800});
  await page.emulateMedia({reducedMotion:'reduce'});
  const fixture = await mockSpeechSandbox(page);
  let finishCheck!:()=>void,finishAudio!:()=>void;
  fixture.control.prepareGate=new Promise<void>(resolve=>{finishCheck=resolve;});
  fixture.control.renderGate=new Promise<void>(resolve=>{finishAudio=resolve;});
  await page.goto(app+'/sandbox/?tab=tts&voice=sandbox-voice');
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('My first private test.');
  await page.getByText('How this private test works',{exact:true}).click();
  const guide=page.getByRole('list',{name:'How this private test works'});
  await expect(guide.getByRole('listitem')).toHaveCount(3);
  expect(fixture.requests).toEqual([]);
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  const progress=page.getByRole('list',{name:'Private test progress'});
  try{
    await expect(progress.locator('[aria-current="step"]')).toContainText('Check your message');
    await expect(page.getByRole('button',{name:'Play preview'})).toHaveCount(0);
    finishCheck();
    await expect(progress.locator('[aria-current="step"]')).toContainText('Generate speech');
    expect(await progress.locator('.process-guide-meter i').first().evaluate(el=>getComputedStyle(el).animationName)).toBe('none');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    const image=testInfo.outputPath('mobile-voice-progress.png');
    await progress.screenshot({path:image});
    await testInfo.attach('Mobile voice generation progress',{path:image,contentType:'image/png'});
  }finally{finishCheck();finishAudio();}
  const play=page.getByRole('button',{name:'Play preview',exact:true});
  await expect(play).toBeEnabled();
  await expect(progress).toHaveCount(0);
  expect(await page.locator('.voice-preview-player audio').first().evaluate(el=>(el as HTMLAudioElement).paused)).toBe(true);
  expect(fixture.requests.map(r=>r.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);
  expect(fixture.liveRequests).toEqual([]);
});

test('a playback error keeps its cause visible and retries the same generated WAV',async({page})=>{
  await page.clock.install();
  const fixture=await mockSpeechSandbox(page);
  const recording=HEART+'/api/audio/sandbox-audio.wav';
  await page.route(recording,route=>route.fulfill({contentType:'audio/wav',body:silentWav(4)}));
  await page.addInitScript(()=>{
    const media=HTMLMediaElement.prototype,originalPlay=media.play,originalLoad=media.load;
    let first=true;
    media.play=function(){
      if(!first)return originalPlay.call(this);
      first=false;
      return new Promise<void>(()=>{});
    };
    media.load=function(){Reflect.deleteProperty(this,'error');originalLoad.call(this);};
  });

  await page.goto(app+'/sandbox/?tab=tts&voice=sandbox-voice');
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  const preview=page.getByRole('region',{name:'Private voice preview',exact:true});
  const play=preview.getByRole('button',{name:'Play preview',exact:true});
  await play.click();
  await expect(preview.getByRole('button',{name:'Opening preview…',exact:true})).toBeVisible();
  await preview.locator('.voice-preview-player audio').evaluate(audio=>{
    Object.defineProperty(audio,'error',{configurable:true,value:{code:MediaError.MEDIA_ERR_NETWORK}});
    audio.dispatchEvent(new Event('error'));
  });
  const error=preview.getByRole('alert');
  await expect(error).toContainText('A connection problem interrupted playback of the generated WAV.');
  await page.clock.fastForward(12_001);
  await expect(error).toContainText('A connection problem interrupted playback of the generated WAV.');
  await expect(preview.getByRole('link',{name:'Download WAV'})).toHaveAttribute('href',recording);

  const received=page.waitForResponse(response=>response.url()===recording);
  await play.click();
  expect((await received).ok()).toBe(true);
  await expect(preview.getByRole('alert')).toHaveCount(0);
  expect(fixture.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);
  expect(fixture.liveRequests).toEqual([]);
});

test('the donation guide explains optional audio and a text-only test finishes without rendering',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  await page.goto(app+'/sandbox/?tab=donation');
  await page.getByText('How this private test works',{exact:true}).click();
  const guide=page.getByRole('list',{name:'How this private test works'});
  await expect(guide).toContainText('To hear the result, choose Generate speech');
  await expect(guide.locator('[aria-current="step"]')).toContainText('Check the donation');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect(page.getByRole('button',{name:'Generate speech',exact:true})).toBeEnabled();
  expect(fixture.requests.map(r=>r.path)).toEqual(['/api/sandbox/prepare']);
  expect(fixture.liveRequests).toEqual([]);
});

test('Help explains the first preview and leads directly to a saved voice',async({page},testInfo)=>{
  const fixture=await mockSpeechSandbox(page);
  await page.goto(app+'/voices/');
  await page.getByRole('button',{name:'Help and getting started',exact:true}).click();
  const help=page.getByRole('dialog',{name:'Getting started'});
  await expect(help.getByRole('figure',{name:'How a private voice preview works'})).toBeVisible();
  await expect(help.getByRole('link',{name:'My Voices',exact:true})).toHaveCount(0);
  await help.getByText('Where do I do each step?',{exact:true}).click();
  await expect(help.getByRole('link',{name:'My Voices',exact:true})).toBeVisible();
  const image=testInfo.outputPath('desktop-getting-started.png');
  await help.screenshot({path:image});
  await testInfo.attach('Getting started on desktop',{path:image,contentType:'image/png'});
  await help.getByRole('link',{name:'Test a saved voice privately'}).click();
  await expect(page).toHaveURL(/\/sandbox\/\?.*voice=sandbox-voice/);
  await expect(page.getByRole('combobox',{name:'Sandbox voice profile'})).toHaveValue('sandbox-voice');
  expect(fixture.requests).toEqual([]);
});
