import {expect,test,type Page,type WebSocketRoute} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

test.use({permissions:['microphone'],launchOptions:{args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']}});
const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const endpoint=HEART+'/api/studio/obs/voice-command';
async function open(page:Page,buffer:boolean|null=true,ready=true){
  await mockHeart(page);
  await page.route(HEART+'/api/studio/obs/replay',route=>route.fulfill({json:{connected:true,active:buffer,message:''}}));
  await page.route(endpoint,route=>route.fulfill({json:{ready,armed:false,phrase:'record video',model_id:ready?'whisper-tiny':null,install_model_ids:ready?[]:['whisper-tiny']}}));
  const microphone={requests:0};
  await page.exposeFunction('voiceMicRequested',()=>{microphone.requests++;});
  await page.addInitScript(()=>{
    const read=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async constraints=>{
      await (window as unknown as {voiceMicRequested:()=>Promise<void>}).voiceMicRequested();
      const stream=await read(constraints);(window as unknown as {testVoiceStream:MediaStream}).testVoiceStream=stream;return stream;
    };
  });
  await page.goto(prefix+'/studio/?tool=sources');
  await page.locator('summary').filter({hasText:'Hands-free capture'}).click();
  return microphone;
}

test('an armed voice command streams only after ready, saves a replay and releases the mic from another workspace',async({page})=>{
  const mic=await open(page), frames:Buffer[]=[];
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
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name:'My voices'}).click();
  await expect(page.locator('main[data-view=voices]')).toBeVisible();
  await page.getByRole('button',{name:'Disarm microphone',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {testVoiceStream:MediaStream}).testVoiceStream.getTracks()[0].readyState)).toBe('ended');
  await expect(page.getByRole('button',{name:'Disarm microphone',exact:true})).toHaveCount(0);
  expect(mic.requests).toBe(1);
});

test('forward recording can arm with a stopped replay buffer and disarms after OBS confirms the start',async({page})=>{
  const mic=await open(page,false);
  await expect(page.getByText('Start the Replay Buffer above to save past footage.')).toBeVisible();
  await page.getByLabel('When I say “record video”').selectOption('record');
  const requests:string[]=[];
  await page.routeWebSocket('**/ws/studio/obs/voice-command**',ws=>{
    requests.push(new URL(ws.url()).searchParams.get('mode')!);
    ws.send(JSON.stringify({type:'ready',phrase:'record video'}));
    ws.onMessage(()=>ws.send(JSON.stringify({type:'recording',started:true})));
  });
  await page.getByRole('button',{name:'Arm voice command',exact:true}).click();
  await expect(page.getByText('OBS is recording. Stop recording in OBS when you finish.')).toBeVisible();
  expect(requests).toEqual(['record']);expect(mic.requests).toBe(1);
  await expect(page.getByRole('button',{name:'Arm voice command',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>(window as unknown as {testVoiceStream:MediaStream}).testVoiceStream.getTracks()[0].readyState)).toBe('ended');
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
