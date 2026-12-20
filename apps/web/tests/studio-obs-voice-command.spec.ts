import {expect,test,type Page,type WebSocketRoute} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';

test.use({permissions:['microphone'],launchOptions:{args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']}});
const entry=process.env.MYMIO_STUDIO_TEST_ENTRY??(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/studio/';
const endpoint=HEART+'/api/studio/obs/voice-command';
const wav={headers:{'Access-Control-Allow-Origin':'*'},contentType:'audio/wav',body:silentWav()};
type CuePlay={duration:number|null;microphone:string|null};

const cuePlays=(page:Page)=>page.evaluate(()=>(window as unknown as {testVoiceCuePlays:CuePlay[]}).testVoiceCuePlays);
const cuePreviews=(page:Page)=>page.evaluate(()=>(window as unknown as {testVoiceCuePreviews:string[]}).testVoiceCuePreviews);

async function open(page:Page,buffer:boolean|null=true,ready=true){
  await mockHeart(page);
  await page.route(HEART+'/api/studio/obs/replay',route=>route.fulfill({json:{connected:true,active:buffer,message:''}}));
  await page.route(endpoint,route=>route.fulfill({json:{ready,armed:false,phrase:'record video',model_id:ready?'whisper-tiny':null,install_model_ids:ready?[]:['whisper-tiny']}}));
  await page.route(endpoint+'/cue',route=>route.fulfill(wav));
  const microphone={requests:0};
  await page.exposeFunction('voiceMicRequested',()=>{microphone.requests++;});
  await page.addInitScript(()=>{
    const test=window as unknown as {voiceMicRequested:()=>Promise<void>;testVoiceStream?:MediaStream;testVoiceCuePlays:CuePlay[];testVoiceCuePreviews:string[]};
    test.testVoiceCuePlays=[];
    test.testVoiceCuePreviews=[];
    const start=AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start=function(...args:Parameters<AudioBufferSourceNode['start']>){
      test.testVoiceCuePlays.push({duration:this.buffer?.duration??null,microphone:test.testVoiceStream?.getTracks()[0]?.readyState??null});
      return start.apply(this,args);
    };
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      if(this instanceof HTMLAudioElement&&this.src)test.testVoiceCuePreviews.push(new URL(this.src).pathname);
      return play.call(this);
    };
    const read=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async constraints=>{
      await test.voiceMicRequested();
      const stream=await read(constraints);test.testVoiceStream=stream;return stream;
    };
  });
  await page.goto(entry+'?tool=sources');
  await page.locator('summary').filter({hasText:'Hands-free capture'}).click();
  return microphone;
}

test('an armed voice command streams only after ready, saves a replay and releases the mic from another workspace',async({page})=>{
  const mic=await open(page), frames:Buffer[]=[];
  await page.getByLabel('When I say “record video”').selectOption('replay');
  let socket:WebSocketRoute|undefined;
  await page.routeWebSocket('**/ws/studio/obs/voice-command**',ws=>{socket=ws;ws.onMessage(data=>{if(Buffer.isBuffer(data))frames.push(data);});});
  await expect(page.getByRole('button',{name:'Arm voice command',exact:true})).toBeEnabled();
  expect(mic.requests).toBe(0);expect(socket).toBeUndefined();
  await page.getByRole('button',{name:'Arm voice command',exact:true}).click();
  await expect.poll(()=>Boolean(socket)).toBe(true);
  expect(new URL(socket!.url()).searchParams.get('mode')).toBe('replay');
  expect(frames).toHaveLength(0);
  socket!.send(JSON.stringify({type:'ready',model_id:'whisper-tiny',phrase:'record video'}));
  await expect.poll(()=>frames.length).toBeGreaterThan(2);
  expect(frames.every(frame=>frame.length===3200)).toBe(true);
  socket!.send(JSON.stringify({type:'saving',message:'Saving'}));
  await expect(page.getByText('Saving replay…',{exact:true})).toBeVisible();
  const id='5'.repeat(32);
  socket!.send(JSON.stringify({type:'saved',source:{id,name:'Voice replay.mp4',duration:7,width:1280,height:720,has_audio:true,media_url:'/api/studio/video/sources/'+id+'/media'}}));
  await expect(page.getByRole('list',{name:'Captured replays'})).toContainText('Voice replay.mp4');
  expect(await cuePlays(page)).toEqual([]);
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name:'My voices'}).click();
  await expect(page.locator('main[data-view=voices]')).toBeVisible();
  await page.getByRole('button',{name:'Disarm microphone',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {testVoiceStream:MediaStream}).testVoiceStream.getTracks()[0].readyState)).toBe('ended');
  await expect(page.getByRole('button',{name:'Disarm microphone',exact:true})).toHaveCount(0);
  expect(mic.requests).toBe(1);
});

test('forward recording is default and the built-in cue plays once after OBS confirms and the microphone stops',async({page})=>{
  const mic=await open(page,false);
  await expect(page.getByLabel('When I say “record video”')).toHaveValue('record');
  let socket:WebSocketRoute|undefined;
  await page.routeWebSocket('**/ws/studio/obs/voice-command**',ws=>{socket=ws;});
  await page.getByRole('button',{name:'Arm voice command',exact:true}).click();
  await expect.poll(()=>Boolean(socket)).toBe(true);
  expect(new URL(socket!.url()).searchParams.get('mode')).toBe('record');
  socket!.send(JSON.stringify({type:'ready',phrase:'record video'}));
  await expect(page.getByText('Listening for “record video”.',{exact:true})).toBeVisible();
  expect(await cuePlays(page)).toEqual([]);
  socket!.send(JSON.stringify({type:'error',fatal:false,message:'OBS could not start a recording.'}));
  await expect(page.getByText('OBS could not start a recording.',{exact:true})).toBeVisible();
  expect(await cuePlays(page)).toEqual([]);
  socket!.send(JSON.stringify({type:'recording',started:true}));
  await expect(page.getByText('OBS is recording. Stop recording in OBS when you finish.')).toBeVisible();
  await expect.poll(()=>cuePlays(page)).toEqual([{duration:expect.closeTo(1,4),microphone:'ended'}]);
  expect(mic.requests).toBe(1);
  await expect(page.getByRole('button',{name:'Arm voice command',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>(window as unknown as {testVoiceStream:MediaStream}).testVoiceStream.getTracks()[0].readyState)).toBe('ended');
});

test('an existing OBS recording is acknowledged silently',async({page})=>{
  await open(page,false);
  await page.routeWebSocket('**/ws/studio/obs/voice-command**',ws=>{
    ws.send(JSON.stringify({type:'ready',phrase:'record video'}));
    ws.onMessage(()=>ws.send(JSON.stringify({type:'recording',started:false})));
  });
  await page.getByRole('button',{name:'Arm voice command',exact:true}).click();
  await expect(page.getByText('OBS was already recording. Stop recording in OBS when you finish.')).toBeVisible();
  expect(await cuePlays(page)).toEqual([]);
});

test('the recording cue can be previewed, replaced with a WAV, and turned off across reloads',async({page})=>{
  const mic=await open(page,false);
  const sound={id:'a'.repeat(32),name:'My recording cue',duration:1,volume:1,audio_url:'/api/live/sounds/'+ 'a'.repeat(32) +'/audio'};
  const uploads:string[]=[];
  let customRequests=0;
  await page.route(HEART+'/api/live/sounds',route=>{
    if(route.request().method()==='POST'){
      uploads.push(route.request().postData()??'');
      return route.fulfill({headers:wav.headers,json:sound});
    }
    return route.fulfill({headers:wav.headers,json:uploads.length?[sound]:[]});
  });
  await page.route(HEART+sound.audio_url,route=>{
    customRequests++;
    return route.fulfill(wav);
  });
  async function showSound(){
    await page.locator('summary').filter({hasText:/^Confirmation sound/}).click();
  }
  await showSound();
  const select=page.getByLabel('Confirmation sound',{exact:true});
  const preview=page.getByRole('button',{name:'Preview sound',exact:true});
  await expect(select).toHaveValue('builtin');
  await preview.click();
  await expect.poll(()=>cuePreviews(page)).toEqual(['/api/studio/obs/voice-command/cue']);
  const choose=page.waitForEvent('filechooser');
  await page.getByRole('button',{name:'Upload WAV',exact:true}).click();
  await (await choose).setFiles({name:'recording-bell.wav',mimeType:'audio/wav',buffer:silentWav()});
  await expect(select).toHaveValue(sound.id);
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toContain('filename="recording-bell.wav"');
  await preview.click();
  await expect.poll(()=>cuePreviews(page)).toEqual(['/api/studio/obs/voice-command/cue',sound.audio_url]);
  expect(mic.requests).toBe(0);
  const volume=page.getByLabel('Cue volume',{exact:true});
  await volume.press('Home');
  await volume.press('ArrowRight');
  const adjustedVolume=await volume.inputValue();
  await expect.poll(()=>customRequests).toBeGreaterThan(0);
  const beforeCapture=customRequests;
  await page.routeWebSocket('**/ws/studio/obs/voice-command**',ws=>{
    ws.send(JSON.stringify({type:'ready',phrase:'record video'}));
    ws.onMessage(()=>ws.send(JSON.stringify({type:'recording',started:true})));
  });
  const arm=page.getByRole('button',{name:'Arm voice command',exact:true});
  await arm.click();
  await expect.poll(()=>cuePlays(page)).toEqual([{duration:expect.closeTo(1,4),microphone:'ended'}]);
  expect(customRequests).toBeGreaterThan(beforeCapture);
  await select.selectOption('off');
  await expect(preview).toBeDisabled();

  await page.reload();
  await page.locator('summary').filter({hasText:'Hands-free capture'}).click();
  await showSound();
  await expect(select).toHaveValue('off');
  await expect(volume).toHaveValue(adjustedVolume);
  await expect(preview).toBeDisabled();
  await arm.click();
  await expect(page.getByText('OBS is recording. Stop recording in OBS when you finish.')).toBeVisible();
  expect(await cuePlays(page)).toEqual([]);
});

test('missing recognizer offers a Tiny setup without requesting a microphone or downloading on page open',async({page})=>{
  const mic=await open(page,true,false),installs:unknown[]=[];
  await page.route(HEART+'/api/voice-import/config',route=>route.fulfill({json:{runtime:{ready:false,python_ready:true,packages_ready:true,models:[{id:'whisper-tiny',name:'Multilingual Whisper Tiny',ready:false,size_bytes:76000000}]}}}));
  await page.route(HEART+'/api/voice-import/runtime/install',route=>{installs.push(route.request().postDataJSON());return route.fulfill({json:{id:'5'.repeat(32),status:'queued'}});});
  await page.getByRole('button',{name:'Set up voice commands'}).click();
  const dialog=page.getByRole('dialog',{name:'Set up voice commands'});
  await expect(dialog.getByText('Multilingual Whisper Tiny')).toBeVisible();
  expect(installs).toEqual([]);expect(mic.requests).toBe(0);
  await dialog.getByRole('button',{name:'Install speech tools'}).click();
  expect(installs).toEqual([{model_ids:['whisper-tiny']}]);expect(mic.requests).toBe(0);
});

test('a permission refusal and a failed recognizer both leave the microphone disarmed',async({page})=>{
  await open(page);
  await page.evaluate(()=>{
    const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async ()=>{
      navigator.mediaDevices.getUserMedia=original;
      throw new DOMException('Blocked','NotAllowedError');
    };
  });
  const arm=page.getByRole('button',{name:'Arm voice command',exact:true});
  await arm.click();
  await expect(page.getByRole('alert').filter({hasText:'Microphone access was denied'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Disarm microphone',exact:true})).toHaveCount(0);
  await page.routeWebSocket('**/ws/studio/obs/voice-command**',ws=>ws.send(JSON.stringify({type:'error',fatal:true,message:'OBS disconnected during startup.'})));
  await arm.click();
  await expect(page.getByText('OBS disconnected during startup.',{exact:true})).toBeVisible();
  await expect(arm).toBeEnabled();
  expect(await page.evaluate(()=>(window as unknown as {testVoiceStream:MediaStream}).testVoiceStream.getTracks()[0].readyState)).toBe('ended');
});
