import {test,expect,type Route} from '@playwright/test';
import {appearance,HEART,mockHeart,silentWav} from './heart-fixture';
const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const editor=prefix+'/streamer/?tab=overlay';
const headers={'access-control-allow-origin':'*','access-control-allow-headers':'content-type','access-control-allow-methods':'GET,POST,OPTIONS'};

function tone(frequency:number,seconds:number){
  const wav=silentWav(seconds),rate=wav.readUInt32LE(24);
  for(let i=0;i<(wav.length-44)/2;i++)wav.writeInt16LE(Math.round(3500*Math.sin(i*frequency*2*Math.PI/rate)),44+i*2);
  return wav;
}

function serveAudio(route:Route,file:Buffer){
  const mediaHeaders={...headers,'Accept-Ranges':'bytes'};
  const range=route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
  if(!range)return route.fulfill({headers:mediaHeaders,contentType:'audio/wav',body:file});
  const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),file.length-1):file.length-1;
  return route.fulfill({status:206,headers:{...mediaHeaders,'Content-Range':`bytes ${start}-${end}/${file.length}`},contentType:'audio/wav',body:file.subarray(start,end+1)});
}

function speakerWav(channels:number,bits:number,rate:number,frames:number){
  const frameBytes=channels*bits/8,file=Buffer.alloc(44+frames*frameBytes);
  file.write('RIFF');file.writeUInt32LE(file.length-8,4);file.write('WAVEfmt ',8);
  file.writeUInt32LE(16,16);file.writeUInt16LE(1,20);file.writeUInt16LE(channels,22);file.writeUInt32LE(rate,24);
  file.writeUInt32LE(rate*frameBytes,28);file.writeUInt16LE(frameBytes,32);file.writeUInt16LE(bits,34);
  file.write('data',36);file.writeUInt32LE(file.length-44,40);
  const channel=channels>2?2:0;
  for(let i=0;i<frames;i++)file.writeIntLE(Math.round(2048*Math.sin(2*Math.PI*i*330/rate)),44+i*frameBytes+channel*bits/8,bits/8);
  return file;
}

test('the real alert player loops its own bed, ducks only the bed during speech and releases it after the alert',async({page})=>{
  const heart=await mockHeart(page),bedPath='/api/live/background-sounds/bed/audio',introPath='/api/live/sounds/intro/audio';
  await page.addInitScript(()=>{
    const players:HTMLMediaElement[]=[];Object.assign(window,{mixPlayers:players});
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){players.push(this);return play.call(this);};
  });
  for(const [path,frequency,length] of [[bedPath,240,.45],[introPath,470,1.4],['/api/audio/mix.wav',800,2]] as const){
    await page.route(HEART+path,route=>route.fulfill({headers:{'access-control-allow-origin':'*'},contentType:'audio/wav',body:tone(frequency,length)}));
  }
  await page.goto(prefix+'/overlay/');await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  await page.locator('body').click({position:{x:3,y:3}});
  const now=Date.now(),id='mix-journey';
  const bg={id:'bed',name:'Bed',duration:.45,audio_url:bedPath,volume:.4,loop:true,duck:true};
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:{id,user:'Jo',amount:5,text:'Dobry wieczór',kind:'donation',currency:'PLN',appearance,
    created_at:new Date(now).toISOString(),delivered_at:new Date(now).toISOString(),expires_at:new Date(now+5000).toISOString(),display_seconds:5,
    background_sound:bg,alert_sound:{id:'intro',name:'Intro',volume:.25,duration:1.4,audio_url:introPath}},
    outcome:{id,type:'donation_audio',audio_url:'/api/audio/mix.wav',duration:2}}));
  const state=()=>page.evaluate(()=>{
    const players=(window as unknown as {mixPlayers:HTMLMediaElement[]}).mixPlayers;
    const bed=players.find(p=>p.src.includes('/background-sounds/'));
    return {bed:bed?.volume??-1,loop:bed?.loop,playing:bed&&!bed.paused,voice:players.some(p=>p.src.includes('/api/audio/mix.wav')&&!p.paused)};
  });
  await expect.poll(state).toMatchObject({bed:.4,loop:true,playing:true,voice:false});
  await expect.poll(async()=>{const s=await state();return s.voice&&s.playing&&Math.abs(s.bed-.14)<.005;}).toBe(true);
  await expect.poll(async()=>{const s=await state();return !s.voice&&s.playing&&s.bed>.39;}).toBe(true);
  await expect(page.locator('.overlay-stage')).toHaveCount(0,{timeout:8500});
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {mixPlayers:HTMLMediaElement[]}).mixPlayers.every(p=>p.paused))).toBe(true);
});

for(const loop of [false,true]){
  test('an OBS reconnect '+(loop?'resumes a loop at the live position and keeps music through a long visual exit':'skips a one-shot background that already ended'),async({page})=>{
    const heart=await mockHeart(page),path='/api/live/background-sounds/reconnect/audio';
    let reads=0;
    const file=tone(330,4);
    await page.route(HEART+path,route=>{reads++;return serveAudio(route,file);});
    await page.addInitScript(()=>{
      const players:HTMLMediaElement[]=[];
      Object.assign(window,{bedPlayers:players});
      const play=HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play=function(){players.push(this);return play.call(this);};
    });
    await page.goto(prefix+'/overlay/');await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
    await page.locator('body').click({position:{x:3,y:3}});
    const now=Date.now(),id='reconnected-bed',at=new Date(now-6300).toISOString();
    heart.sockets.at(-1)!.send(JSON.stringify({type:'connected',queue_paused:false,active_delivery:{
      donation:{id,user:'Ada',text:'Wracamy!',amount:4,currency:'PLN',appearance:{...appearance,exit_animation:'fade',exit_ms:3000},
        delivered_at:at,created_at:at,expires_at:new Date(now+3400).toISOString(),display_seconds:10,
        background_sound:{id:'reconnect',name:'Bed',audio_url:path,volume:.45,duration:4,loop,duck:true}},
      outcome:{id,type:'donation_audio',audio_url:null}
    }}));
    const stage=page.locator('.overlay-stage');await expect(stage).toBeVisible();
    await expect(stage).toHaveClass(/is-exiting/);
    if(loop){
      const sound=()=>page.evaluate(delivered=>{
        const bed=(window as unknown as {bedPlayers:HTMLMediaElement[]}).bedPlayers.find(p=>p.src.includes('/background-sounds/'));
        const expected=((Date.now()-Date.parse(delivered))/1000)%4;
        const delta=Math.abs((bed?.currentTime??0)-expected);
        return {inTime:Math.min(delta,4-delta)<.65,volumePercent:Math.round((bed?.volume??0)*100),playing:!!bed&&!bed.paused};
      },at);
      await expect.poll(sound,{timeout:1700}).toEqual({playing:true,volumePercent:45,inTime:true});
      expect(reads).toBeGreaterThan(0);
    }else{
      expect(reads).toBe(0);
      expect(await page.evaluate(()=>(window as unknown as {bedPlayers:HTMLMediaElement[]}).bedPlayers.length)).toBe(0);
    }
  });
}

test('a mastered WAV reaches the sound library byte-for-byte and Done waits for the import',async({page})=>{
  await mockHeart(page);
  const wav=speakerWav(2,24,96000,24000);
  let imported:Buffer|null=null;
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  await page.route(HEART+'/api/live/background-sounds',async route=>{
    if(route.request().method()==='POST'){
      imported=route.request().postDataBuffer();await wait;
      await route.fulfill({headers,json:{id:'master',name:'master.wav',duration:.17,audio_url:'/api/live/background-sounds/master/audio',volume:1}});return;
    }
    await route.fulfill({headers,json:[]});
  });
  await page.goto(editor);await page.getByRole('button',{name:'Sound mix',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Upload background track file').setInputFiles({name:'master.wav',mimeType:'audio/wav',buffer:wav});
  try{
    await expect.poll(()=>imported!==null).toBe(true);
    expect((imported as unknown as Buffer).indexOf(wav)).not.toBe(-1);
    await expect(dialog.getByRole('button',{name:'Done',exact:true})).toBeDisabled();
    await expect(dialog.getByText('Importing master.wav…')).toBeVisible();
  }finally{release();}
  await expect(dialog.getByRole('combobox',{name:'Background track file'})).toHaveValue('master');
  await expect(dialog.getByRole('button',{name:'Done',exact:true})).toBeEnabled();
  await dialog.getByLabel('Upload intro sound file').setInputFiles({name:'overlong.wav',mimeType:'audio/wav',buffer:silentWav(11)});
  await expect(dialog.getByRole('alert')).toContainText('10 seconds');
});

test('the background editor retains center-channel audio from a surround recording',async({page})=>{
  await mockHeart(page);
  let posted:Buffer|undefined;
  await page.route(HEART+'/api/live/background-sounds',async route=>{
    if(route.request().method()==='POST'){
      posted=route.request().postDataBuffer()??undefined;
      await route.fulfill({headers,json:{id:'surround',name:'center.wav',duration:1,audio_url:'/api/live/background-sounds/surround/audio',volume:1}});return;
    }
    await route.fulfill({headers,json:[]});
  });
  await page.goto(editor);await page.getByRole('button',{name:'Sound mix',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Upload background track file').setInputFiles({name:'center.wav',mimeType:'audio/wav',buffer:speakerWav(6,16,48000,48000)});
  await expect(dialog.getByRole('combobox',{name:'Background track file'})).toHaveValue('surround');
  const body=posted!,start=body.indexOf('RIFF');
  expect(start).toBeGreaterThan(0);
  expect(body.readUInt16LE(start+22)).toBe(2);
  expect(body.readUInt32LE(start+24)).toBe(48000);
  let peak=0;const bytes=body.readUInt32LE(start+40);
  for(let i=start+44;i<start+44+bytes;i+=2)peak=Math.max(peak,Math.abs(body.readInt16LE(i)));
  expect(peak).toBeGreaterThan(300);
});

test('an older running Heart explains how to restore the background library and retries in place',async({page})=>{
  await mockHeart(page);
  let updated=false;
  await page.route(HEART+'/api/live/background-sounds',route=>route.fulfill({headers,status:updated?200:404,json:updated?[]:{detail:'Not Found'}}));
  await page.goto(editor);await page.getByRole('button',{name:'Sound mix',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('quit Mymio from its tray icon');
  await expect(dialog.getByRole('combobox',{name:'Intro sound file'})).toBeEnabled();
  updated=true;await dialog.getByRole('button',{name:'Retry'}).click();
  await expect(dialog.getByRole('combobox',{name:'Background track file'})).toBeEnabled();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
});

test('closing a slow import immediately releases its local audio probe and leaves the draft alone',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(HEART+'/api/live/background-sounds',route=>route.fulfill({headers,json:[]}));
  await page.addInitScript(()=>{
    const descriptor=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'src')!;
    const probes=new Set<string>(),revoked=new Set<string>(),original=URL.revokeObjectURL;
    Object.assign(window,{probes,revoked});
    Object.defineProperty(HTMLMediaElement.prototype,'src',{...descriptor,set(url:string){
      if(url.startsWith('blob:')){probes.add(url);return;}
      descriptor.set!.call(this,url);
    }});
    URL.revokeObjectURL=function(url){revoked.add(url);original.call(URL,url);};
  });
  await page.goto(editor);await page.getByRole('button',{name:'Sound mix',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Upload background track file').setInputFiles({name:'slow.mp3',mimeType:'audio/mpeg',buffer:Buffer.from('a recording waiting for metadata')});
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {probes:Set<string>}).probes.size)).toBe(1);
  await dialog.getByRole('button',{name:'Close dialog'}).click();
  await expect.poll(()=>page.evaluate(()=>{
    const {probes,revoked}=window as unknown as {probes:Set<string>;revoked:Set<string>};
    return Array.from(probes).every(url=>revoked.has(url));
  }),{timeout:1200}).toBe(true);
  expect(heart.requests).toEqual([]);
});

test('enabling a blocked one-shot resumes its remaining audio and releases it before the alert ends',async({page})=>{
  const heart=await mockHeart(page),path='/api/live/background-sounds/oneshot/audio';
  const file=tone(440,3);
  await page.route(HEART+path,route=>serveAudio(route,file));
  await page.addInitScript(()=>{
    let attempted=false;
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      if(this.getAttribute('src')?.includes('/background-sounds/')){
        Object.assign(window,{oneShot:this});
        if(!attempted){attempted=true;return Promise.reject(new DOMException('Permission required','NotAllowedError'));}
      }
      return play.call(this);
    };
  });
  await page.goto(prefix+'/overlay/');await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  const id='unblock-bed',now=Date.now(),at=new Date(now-900).toISOString();
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:{
    id,user:'Mira',text:'Dzięki!',amount:5,currency:'PLN',appearance,created_at:at,delivered_at:at,
    expires_at:new Date(now+7000).toISOString(),display_seconds:8,
    background_sound:{id:'oneshot',name:'One-shot',duration:3,audio_url:path,volume:.3,loop:false,duck:true}
  },outcome:{id,type:'donation_audio',audio_url:null}}));
  await page.getByRole('button',{name:'Enable overlay audio'}).click();
  await expect.poll(()=>page.evaluate(()=>{
    const bed=(window as unknown as {oneShot:HTMLMediaElement}).oneShot;
    return !bed.paused&&bed.currentTime>.85&&bed.currentTime<2.9;
  })).toBe(true);
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {oneShot:HTMLMediaElement}).oneShot.hasAttribute('src')),{timeout:4400}).toBe(false);
  await expect(page.locator('.overlay-stage')).toBeVisible();
});
