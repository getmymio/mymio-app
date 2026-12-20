import {test,expect,type Page} from '@playwright/test';
import {HEART,silentWav} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

type PreviewCounters={sandboxPlayStarts:number[];sandboxClosedContexts:number};
async function mediaCounters(page:Page,blockFirst=false){
  await page.addInitScript(({blockFirst})=>{
    const testWindow=window as unknown as PreviewCounters;
    testWindow.sandboxPlayStarts=[];testWindow.sandboxClosedContexts=0;
    const play=HTMLMediaElement.prototype.play,close=AudioContext.prototype.close;
    let blocked=false;
    HTMLMediaElement.prototype.play=function(){
      testWindow.sandboxPlayStarts.push(this.currentTime);
      if(blockFirst&&!blocked){blocked=true;return Promise.reject(new DOMException('Fixture autoplay block','NotAllowedError'));}
      return play.call(this);
    };
    AudioContext.prototype.close=function(){testWindow.sandboxClosedContexts++;return close.call(this);};
  },{blockFirst});
  await page.route(`${HEART}/api/**`,async route=>{
    if(route.request().resourceType()!=='media'){await route.fallback();return;}
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},contentType:'audio/wav',body:silentWav(4)});
  });
}
async function prepare(page:Page){
  await page.goto(process.env.MYMIO_SANDBOX_ROUTE??'/sandbox/?tab=tts');
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('donation');
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  await message.fill('Hello sandbox friend! How are you?');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  const preview=page.getByRole('region',{name:'Private sandbox overlay',exact:true});
  await expect(preview.getByRole('button',{name:'Play visual preview',exact:true})).toBeEnabled();
  return {preview,message};
}

test('keeps visual and speech playback explicit, follows reduced motion and stops old audio when input changes',async({page})=>{
  await mockSpeechSandbox(page);await mediaCounters(page);
  await page.emulateMedia({reducedMotion:'reduce'});await page.setViewportSize({width:320,height:900});
  const requests:string[]=[],sockets:string[]=[];
  page.on('request',request=>{if(request.method()==='POST')requests.push(new URL(request.url()).pathname);});
  page.on('websocket',socket=>{if(socket.url().startsWith(HEART.replace(/^http/,'ws')+'/'))sockets.push(socket.url());});
  const {preview,message}=await prepare(page);
  await expect(preview.locator('.overlay-stage')).toHaveAttribute('data-motion','reduced');
  expect(await page.evaluate(()=>(window as unknown as PreviewCounters).sandboxPlayStarts)).toEqual([]);
  await preview.getByRole('button',{name:'Play visual preview',exact:true}).click();
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','visual');
  await expect(preview.getByRole('status')).toContainText('No speech is played');
  expect(await page.evaluate(()=>(window as unknown as PreviewCounters).sandboxPlayStarts)).toEqual([]);
  await preview.getByRole('button',{name:'Stop preview',exact:true}).click();
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','idle');
  await preview.getByRole('button',{name:'Generate preview speech',exact:true}).click();
  const play=preview.getByRole('button',{name:'Play speech preview',exact:true});
  await expect(play).toBeEnabled();
  expect(await page.evaluate(()=>(window as unknown as PreviewCounters).sandboxPlayStarts)).toEqual([]);
  await play.click();
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','speaking');
  await expect(preview.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  await message.fill('A newer message must not reuse that generated voice.');
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','idle');
  await expect(play).toBeDisabled();
  await expect(preview.locator('.overlay-stage')).toHaveCount(0);
  await expect.poll(()=>page.evaluate(()=>(window as unknown as PreviewCounters).sandboxClosedContexts)).toBeGreaterThanOrEqual(1);
  expect(await page.evaluate(()=>(window as unknown as PreviewCounters).sandboxPlayStarts)).toEqual([0]);
  expect(requests.every(path=>path==='/api/sandbox/prepare'||path==='/api/sandbox/render')).toBe(true);
  expect(sockets).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('recovers browser-blocked audio only after another click and closes the failed and stopped contexts',async({page})=>{
  await mockSpeechSandbox(page);await mediaCounters(page,true);
  const {preview}=await prepare(page);
  await preview.getByRole('button',{name:'Generate preview speech',exact:true}).click();
  const play=preview.getByRole('button',{name:'Play speech preview',exact:true});
  await expect(play).toBeEnabled();await play.click();
  await expect(preview.getByRole('alert')).toContainText('Your browser blocked preview audio');
  await expect(play).toBeEnabled();
  expect(await page.evaluate(()=>(window as unknown as PreviewCounters).sandboxPlayStarts)).toEqual([0]);
  await play.click();
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','speaking');
  await expect(preview.getByRole('alert')).toHaveCount(0);
  await preview.getByRole('button',{name:'Stop preview',exact:true}).click();
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','idle');
  await expect.poll(()=>page.evaluate(()=>(window as unknown as PreviewCounters).sandboxClosedContexts)).toBeGreaterThanOrEqual(2);
  expect(await page.evaluate(()=>(window as unknown as PreviewCounters).sandboxPlayStarts)).toEqual([0,0]);
});

test('previews the routed intro and music with private speech and releases every player on Stop',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  const soundtrack={intro_mode:'custom' as const,intro_id:'intro',background_id:'bed',background_volume:.3};
  heart.config.appearance.soundtrack=soundtrack;
  const intro='/api/live/sounds/intro/audio',bed='/api/live/background-sounds/bed/audio',voice='/api/audio/sandbox-audio.wav';
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST,OPTIONS'};
  const mixInputs:unknown[]=[];
  await page.route(HEART+'/api/live/sounds/preview',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    mixInputs.push(route.request().postDataJSON());
    await route.fulfill({headers,json:{
      alert_sound:{id:'intro',name:'Intro',volume:.45,duration:1,audio_url:intro},
      background_sound:{id:'bed',name:'Bed',volume:.3,duration:.5,audio_url:bed,loop:true,duck:true},
    }});
  });
  for(const [path,length] of [[intro,1],[bed,.5],[voice,3]] as const)
    await page.route(HEART+path,route=>route.fulfill({headers,contentType:'audio/wav',body:silentWav(length)}));
  await page.addInitScript(()=>{
    const starts:{path:string;player:HTMLMediaElement}[]=[];Object.assign(window,{previewMix:starts});
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){starts.push({path:new URL(this.src).pathname,player:this});return play.call(this);};
  });
  const {preview}=await prepare(page);
  await preview.getByRole('button',{name:'Generate preview speech'}).click();
  await preview.getByRole('button',{name:'Play speech preview'}).click();
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','intro');
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','speaking');
  expect(mixInputs).toEqual([expect.objectContaining({soundtrack:expect.objectContaining(soundtrack),kind:'donation'})]);
  const players=()=>page.evaluate(()=>(window as unknown as {previewMix:{path:string;player:HTMLMediaElement}[]}).previewMix
    .map(({path,player})=>({path,gain:player.volume,paused:player.paused,loaded:player.hasAttribute('src')})));
  await expect.poll(async()=>{const tracks=await players();return tracks.some(t=>t.path===bed&&!t.paused&&Math.abs(t.gain-.105)<.005);}).toBe(true);
  const paths=(await players()).map(t=>t.path);expect(paths.indexOf(intro)).toBeGreaterThanOrEqual(0);expect(paths.indexOf(voice)).toBeGreaterThan(paths.indexOf(intro));
  await preview.getByRole('button',{name:'Stop preview'}).click();
  await expect.poll(async()=>(await players()).every(t=>t.paused&&!t.loaded)).toBe(true);
  expect(heart.liveRequests).toEqual([]);
});

test('navigation releases a privately playing clip without joining the Live feed',async({page})=>{
  await mockSpeechSandbox(page);await mediaCounters(page);
  const sockets:string[]=[];page.on('websocket',socket=>{if(socket.url().startsWith(HEART.replace(/^http/,'ws')+'/'))sockets.push(socket.url());});
  const {preview}=await prepare(page);
  await preview.getByRole('button',{name:'Generate preview speech',exact:true}).click();
  await preview.getByRole('button',{name:'Play speech preview',exact:true}).click();
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','speaking');
  await page.getByRole('link',{name:'My voices',exact:true}).click();
  await expect(page.getByRole('heading',{name:'My voices.',exact:true})).toBeVisible();
  await expect(preview).toHaveCount(0);
  await expect.poll(()=>page.evaluate(()=>(window as unknown as PreviewCounters).sandboxClosedContexts)).toBeGreaterThanOrEqual(1);
  expect(sockets).toEqual([]);
});

test('inspects native-size overlay details with keyboard scrolling inside the canvas without changing playback or pipeline settings',async({page})=>{
  const heart=await mockSpeechSandbox(page);await mediaCounters(page);
  await page.setViewportSize({width:320,height:900});
  const {preview}=await prepare(page);
  await preview.getByRole('button',{name:'Inspect full size',exact:true}).click();
  const canvas=preview.getByRole('region',{name:'Full-size overlay canvas',exact:true});
  await expect(canvas).toBeVisible();
  await expect.poll(()=>canvas.evaluate(element=>element.scrollLeft)).toBeGreaterThan(0);
  const before=await canvas.evaluate(element=>({left:element.scrollLeft,width:element.clientWidth,content:element.scrollWidth}));
  expect(before.content).toBeGreaterThan(before.width);
  await canvas.focus();await canvas.press('ArrowRight');
  await expect.poll(()=>canvas.evaluate(element=>element.scrollLeft)).toBeGreaterThan(before.left);
  await preview.getByRole('button',{name:'Play visual preview',exact:true}).click();
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','visual');
  await preview.getByRole('button',{name:'Fit preview',exact:true}).click();
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-view','fit');
  await expect(preview.locator('.sandbox-overlay-viewport')).toHaveAttribute('data-phase','visual');
  await expect(canvas).toHaveCount(0);
  await preview.getByRole('button',{name:'Stop preview',exact:true}).click();
  expect(heart.requests.filter(request=>request.path==='/api/sandbox/prepare')).toHaveLength(1);
  expect(heart.requests.filter(request=>request.path==='/api/sandbox/render')).toEqual([]);
  expect(await page.evaluate(()=>(window as unknown as PreviewCounters).sandboxPlayStarts)).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
