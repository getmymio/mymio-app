import {expect,test, type Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

const overlayRoute=process.env.MYMIO_OVERLAY_ROUTE ?? livePrefix+'/overlay/';
async function openSource(page:Page) {
  const heart=await mockHeart(page);
  await page.route(HEART+'/api/audio/long.wav',r=>r.fulfill({headers:{'Access-Control-Allow-Origin':'*'},contentType:'audio/wav',body:silentWav(8)}));
  await page.goto(overlayRoute);
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  await page.locator('body').click({position:{x:2,y:2},force:true});
  return (id:string, text:string, appearance:object={},outcome:object={},donationFields:object={})=>{
    const now=new Date();
    heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',
      donation:{id,user:'Ada',amount:1,text,appearance,currency:'PLN',created_at:now.toISOString(),profile_id:'voice',
        delivered_at:now.toISOString(),expires_at:new Date(+now+15000).toISOString(),display_seconds:8,...donationFields},
      outcome:{type:'donation_audio',id,audio_url:'/api/audio/long.wav',duration:8,...outcome}}));
  };
}

test('a narrow OBS caption follows the current spoken word inside its own box',async({page})=>{
  await page.addInitScript(()=>{
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){Object.assign(window,{captionMedia:this});return play.call(this);};
  });
  const send=await openSource(page);
  const text=Array.from({length:100},(_,i)=>'słowo'+i).join(' ');
  send('long-caption',text,{width:240,height:240,font_size:36,text_animation:'words'});
  const caption=page.locator('.overlay-message');
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  expect(await caption.evaluate(p=>p.scrollHeight>p.clientHeight*2)).toBe(true);
  await page.evaluate(()=>{(window as unknown as {captionMedia:HTMLMediaElement}).captionMedia.currentTime=7.75;});
  await expect.poll(()=>caption.evaluate(p=>{
    const shown=[...p.querySelectorAll('[data-revealed="true"]')].at(-1)?.getBoundingClientRect(),bounds=p.getBoundingClientRect();
    return Boolean(shown && p.scrollTop>0 && shown.top>=bounds.top-2 && shown.bottom<=bounds.bottom+2 && window.scrollY===0);
  })).toBe(true);
});

test('equal word counts cannot certify a changed transcript',async({page})=>{
  const send=await openSource(page);
  const words=[{word:'Garbage',start:0,end:.5},{word:'timestamp',start:.8,end:1}];
  send('different','Cześć świecie!',{text_animation:'typewriter'},{word_timing:'audio',words});
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  await expect(page.locator('.overlay-stage')).toHaveAttribute('data-timing','approximate');
});

test('explicit approximate timing stays approximate for a matching transcript',async({page})=>{
  const send=await openSource(page);
  send('estimated','Cześć świecie!',{text_animation:'words'},{word_timing:'approximate',words:[
    {word:'Cześć',start:0,end:.8},{word:'świecie!',start:1,end:2}
  ]});
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  await expect(page.locator('.overlay-stage')).toHaveAttribute('data-timing','approximate');
});

test('an element frozen after playing releases the next donation at the scheduled deadline',async({page})=>{
  await page.clock.install();
  await page.addInitScript(()=>{
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      if(this.src.includes('/frozen.wav')){this.dispatchEvent(new Event('playing'));return Promise.resolve();}
      return play.call(this);
    };
  });
  const send=await openSource(page);
  send('stuck','Pierwsza.',{},{audio_url:'/api/audio/frozen.wav'});
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  send('after','Następna.',{},{},{expires_at:new Date(Date.now()+60000).toISOString()});
  await page.clock.fastForward(12100);
  await page.clock.fastForward(3500);
  await expect(page.locator('.overlay-message')).toHaveText('Następna.');
});

test('a buffered voice finishes after the visual deadline even when Chrome reports a network stall',async({page})=>{
  await page.addInitScript(()=>{
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      Object.assign(window,{bufferedVoice:this});
      return play.call(this);
    };
  });
  const send=await openSource(page);
  await page.route(HEART+'/api/audio/buffered.wav',route=>route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*'},contentType:'audio/wav',body:silentWav(2.5)
  }));
  send('buffered','Dziękuję za wsparcie.',{},{audio_url:'/api/audio/buffered.wav',duration:2.5},
    {expires_at:new Date(Date.now()+1200).toISOString()});
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  await page.evaluate(()=>{
    const player=(window as unknown as {bufferedVoice:HTMLMediaElement}).bufferedVoice;
    player.dispatchEvent(new Event('stalled'));
  });
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {bufferedVoice:HTMLMediaElement}).bufferedVoice.ended)).toBe(true);
});

for(const volume of [0,.25]){
  test(`intro level ${volume} keeps speech at unity`,async({page})=>{
    await page.addInitScript(()=>{
      const create=AudioContext.prototype.createMediaElementSource,play=HTMLMediaElement.prototype.play;
      const clipGains=new WeakMap<HTMLMediaElement,GainNode>();
      const seen:[string,number][]=[];
      Object.assign(window,{clipLevels:seen});
      AudioContext.prototype.createMediaElementSource=function(player){
        const source=create.call(this,player),connect=source.connect;
        source.connect=((...args:unknown[])=>{
          const [destination]=args;
          if(destination instanceof GainNode)clipGains.set(player,destination);
          return Reflect.apply(connect,source,args);
        }) as typeof connect;
        return source;
      };
      HTMLMediaElement.prototype.play=function(){seen.push([new URL(this.src).pathname,clipGains.get(this)?.gain.value??-1]);return play.call(this);};
    });
    const send=await openSource(page);
    await page.route(HEART+'/api/live/sounds/intro/audio',route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},contentType:'audio/wav',body:silentWav(1)}));
    send('sound','Cześć!',{}, {},{alert_sound:{id:'intro',duration:1,audio_url:'/api/live/sounds/intro/audio',volume}});
    await expect.poll(()=>page.evaluate(()=>(window as unknown as {clipLevels:[string,number][]}).clipLevels)).toEqual([
      ...(volume?[['/api/live/sounds/intro/audio',volume]]:[]),['/api/audio/long.wav',1]
    ]);
  });
}

test('neon responds to changing frequency bands without changing every glyph style per frame',async({page},testInfo)=>{
  await page.addInitScript(()=>{
    let n=0;
    AnalyserNode.prototype.getByteFrequencyData=function(samples){samples.fill(++n%2?210:30);};
  });
  const send=await openSource(page);
  send('neon','Cześć widzowie '.repeat(35),{typography:'neon',visualizer:'bars',text_animation:'none'});
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  const mutations=await page.locator('.overlay-message').evaluate(async el=>{
    let writes=0;
    const observer=new MutationObserver(entries=>{writes+=entries.filter(e=>(e.target as Element).classList.contains('neon-character')).length;});
    observer.observe(el,{attributes:true,attributeFilter:['style'],subtree:true});
    await new Promise<void>(resolve=>setTimeout(resolve,750));observer.disconnect();return writes;
  });
  await testInfo.attach('glyph-style-writes',{body:String(mutations),contentType:'text/plain'});
  expect(mutations).toBe(0);
});

test('first use keeps the dashboard monitor silent without requesting generated audio',async({page})=>{
  const heart=await mockHeart(page);
  const audio:string[]=[];
  page.on('request',r=>{if(r.url().includes('/api/audio/')) audio.push(r.url());});
  await page.goto(livePrefix?livePrefix+'/streamer/?tab=dashboard':'/live/');
  const monitor=page.getByRole('region',{name:'Live alert monitor',exact:true});
  await expect(monitor.getByText('Connected',{exact:true})).toBeVisible();
  await expect(monitor.getByRole('button',{name:'Mute this monitor'})).toHaveAttribute('aria-pressed','true');
  const now=new Date().toISOString();
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:{id:'monitor',user:'Ewa',amount:1,text:'Witaj!',currency:'PLN',created_at:now,delivered_at:now},outcome:{type:'donation_audio',id:'monitor',audio_url:'/api/audio/check.wav',duration:2}}));
  await expect(monitor.getByText('Preview audio muted for this alert')).toBeVisible();
  expect(audio).toEqual([]);
});

test('muting an already unlocked monitor avoids fetching the next intro and voice',async({page})=>{
  const heart=await mockHeart(page);
  await page.addInitScript(()=>localStorage.setItem('mymio.live.monitor-muted','false'));
  const requests:string[]=[];
  page.on('request',r=>{if(r.url().includes('/api/audio/')||r.url().endsWith('/sounds/intro/audio'))requests.push(r.url());});
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/?tab=overlay');
  const monitor=page.getByRole('region',{name:'Draft overlay preview',exact:true});
  await expect(monitor.getByText('Connected',{exact:true})).toBeVisible();
  await monitor.locator('.checker-canvas').click({position:{x:3,y:3}});
  const mute=monitor.getByRole('button',{name:'Mute this monitor',exact:true});
  await mute.click();
  await expect(mute).toHaveAttribute('aria-pressed','true');
  const now=new Date().toISOString();
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:{id:'quiet',user:'Ewa',amount:1,text:'Hej!',currency:'PLN',created_at:now,delivered_at:now,alert_sound:{audio_url:'/api/live/sounds/intro/audio',volume:.25,duration:1}},outcome:{id:'quiet',type:'donation_audio',audio_url:'/api/audio/quiet.wav',duration:2}}));
  await expect(monitor.getByText('Preview audio muted for this alert')).toBeVisible();
  expect(requests).toEqual([]);
});
