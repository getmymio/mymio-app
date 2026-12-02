import {expect,test,type BrowserContext,type Page,type WebSocketRoute} from '@playwright/test';
import {resolve} from 'node:path';

const facecast = 'http://127.0.0.1:8765/live/facecast/index.html';
const publicFiles = resolve(__dirname,'../../live/public/facecast');
const viewerInputsOff = {
  enabled:false,
  donation_enabled:false,
  donation_min_amount:0,
  twitch_rewards:{},
  cooldown_seconds:3,
  outfit_seconds:60,
};

async function serveFacecast(context: BrowserContext) {
  for (const filename of ['index.html','snow.js']) {
    const endpoint = new URL(filename,facecast);
    await context.route(url => url.origin === endpoint.origin && url.pathname === endpoint.pathname,
      route => route.fulfill({path:resolve(publicFiles,filename)}));
  }
  await context.route('**/api/avatar-interactions/settings',route => route.fulfill({json:viewerInputsOff}));
  await context.route('**/api/facecast/output',route => route.fulfill({json:{output:null}}));
}

function canvasFrame(page: Page) {
  return page.locator('#facecast-canvas').evaluate(element => (element as HTMLCanvasElement).toDataURL());
}

type PublishedOutput = {output:Record<string,unknown>|null};
async function mockPublishedOutput(context: BrowserContext,state: PublishedOutput) {
  await context.route('**/api/facecast/output',route => {
    if (route.request().method() === 'PUT') state.output = route.request().postDataJSON().output;
    return route.fulfill({json:state});
  });
}

async function selectPngAvatar(page: Page) {
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await page.getByRole('button',{name:'Use PNG layers',exact:true}).click();
  const png = await page.evaluate(() => {
    const image = document.createElement('canvas');
    image.width=image.height=40;
    const paint=image.getContext('2d')!;
    paint.fillStyle='#a83263';
    paint.fillRect(0,0,40,40);
    return image.toDataURL().split(',')[1];
  });
  await page.getByLabel('Base PNG',{exact:true}).setInputFiles({
    name:'avatar.png',mimeType:'image/png',buffer:Buffer.from(png,'base64'),
  });
  await expect(page.locator('#layer-status')).toHaveText('Loaded Base.');
}

async function fakeFaceCamera(page: Page) {
  await page.addInitScript(() => {
    Reflect.set(window,'facecastCameraRequests',0);
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async (constraints:MediaStreamConstraints) => {
      Reflect.set(window,'facecastCameraRequests',Reflect.get(window,'facecastCameraRequests')+1);
      Reflect.set(window,'facecastCameraConstraints',constraints);
      const frame = document.createElement('canvas');
      frame.width=320;
      frame.height=240;
      const paint=frame.getContext('2d')!;
      const stream=frame.captureStream(0);
      const track=stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
      let bright=false;
      const timer=setInterval(() => {
        if (track.readyState==='ended') { clearInterval(timer); return; }
        paint.fillStyle=bright?'#eeeeee':'#222222';
        paint.fillRect(0,0,frame.width,frame.height);
        bright=!bright;
        track.requestFrame();
      },33);
      return stream;
    }});
  });
  await page.route(url => url.hostname==='cdn.jsdelivr.net' && url.pathname.endsWith('/vision_bundle.mjs'),route => route.fulfill({
    contentType:'text/javascript',
    headers:{'Access-Control-Allow-Origin':'*'},
    body:`
      export const FilesetResolver={async forVisionTasks() { return {}; }};
      export const FaceLandmarker={
        async createFromOptions() {
          return {
            close() {},
            detectForVideo() {
              const open=window.facecastFakeFaceOpen===true;
              const landmarks=[];
              landmarks[33]={x:.32,y:.39,z:0};
              landmarks[263]={x:.68,y:.39,z:0};
              landmarks[1]={x:open ? .6 : .5,y:.4866,z:0};
              landmarks[152]={x:.5,y:.6,z:0};
              return {
                faceLandmarks:[landmarks],
                faceBlendshapes:[{categories:[{categoryName:'jawOpen',score:open ? .94 : 0}]}],
              };
            },
          };
        },
      };
    `,
  }));
}

async function mockCaptureSockets(context:BrowserContext) {
  const sockets:{tracking?:WebSocketRoute;events?:WebSocketRoute} = {};
  await context.route('**/api/avatar-interactions/settings',route =>
    route.fulfill({json:{...viewerInputsOff,enabled:true,donation_enabled:true}}));
  await context.routeWebSocket(/\/ws\/facecast\/tracking\?role=output$/,socket => {
    sockets.tracking=socket;
    socket.send(JSON.stringify({type:'tracking_status',active:true}));
  });
  await context.routeWebSocket(/\/ws\/events(?:\?|$)/,socket => {
    sockets.events=socket;
    socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:true}));
  });
  return sockets;
}

for (const kind of ['built-in','creator'] as const) {
  test(`copies a ${kind} avatar into an independent OBS browser context`,async ({page,browser}) => {
    await serveFacecast(page.context());
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.addInitScript(() => {
      Object.defineProperty(navigator,'clipboard',{
        value:{writeText:async (text: string) => { Reflect.set(window,'copiedAvatarUrl',text); }},
      });
    });
    await page.goto(facecast);
    const defaultFrame = await canvasFrame(page);
    await page.getByRole('tab',{name:'Avatar',exact:true}).click();
    await page.getByRole('button',{name:'Ashwing',exact:true}).click();
    if (kind === 'creator') {
      await page.getByRole('button',{name:'Create avatar',exact:true}).click();
      const creator = page.getByRole('dialog');
      await creator.getByLabel('Avatar name').fill('Żółty smok');
      await creator.getByRole('combobox',{name:'Head shape',exact:true}).selectOption('draconic');
      await creator.getByRole('tab',{name:'Hair & ears',exact:true}).click();
      await creator.getByRole('combobox',{name:'Special feature',exact:true}).selectOption('glasses');
      await creator.getByRole('tab',{name:'Class armour & weapons',exact:true}).click();
      await creator.getByRole('combobox',{name:'Class armour',exact:true}).selectOption('warrior');
      await creator.getByRole('combobox',{name:'Weapon',exact:true}).selectOption('greatsword');
      await creator.getByRole('combobox',{name:'Weapon side',exact:true}).selectOption('left');
      await creator.getByRole('button',{name:'Save and use',exact:true}).click();
      await expect(page.getByRole('group',{name:'My avatars'}).getByRole('button',{name:'Żółty smok',exact:true}))
        .toHaveAttribute('aria-pressed','true');
    }
    await expect.poll(() => canvasFrame(page)).not.toBe(defaultFrame);

    await page.locator('#size').press('End');
    await page.getByRole('tab',{name:'Output',exact:true}).click();
    const settings = page.getByRole('tabpanel',{name:'Output'});
    await settings.getByRole('combobox',{name:'Background',exact:true}).selectOption('green');
    await settings.getByLabel('Mirror avatar output',{exact:true}).check();
    await settings.getByRole('button',{name:'Copy avatar URL',exact:true}).click();
    const url = await settings.getByRole('textbox',{name:'OBS Browser Source URL',exact:true}).inputValue();
    await expect.poll(() => page.evaluate(() => Reflect.get(window,'copiedAvatarUrl'))).toBe(url);
    const address = new URL(url);
    expect(address.origin+address.pathname).toBe(facecast);
    expect(address.search).toBe('?view=output');
    expect(address.hash.length).toBeGreaterThan(1);
    const originalFrame = await canvasFrame(page);

    const obsContext = await browser.newContext({reducedMotion:'reduce',viewport:{width:1280,height:720}});
    try {
      await serveFacecast(obsContext);
      const source = await obsContext.newPage();
      await source.addInitScript(() => {
        Reflect.set(window,'facecastCameraRequests',0);
        Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async () => {
          Reflect.set(window,'facecastCameraRequests',Reflect.get(window,'facecastCameraRequests')+1);
          throw new DOMException('Simulated camera permission denial','NotAllowedError');
        }});
      });
      if (kind === 'built-in') {
        await source.goto(facecast+'?view=output');
        await expect.poll(() => canvasFrame(source)).toBe(defaultFrame);
        await source.evaluate(() => Reflect.set(window,'sameOutputPage',true));
      }
      await source.goto(url);
      if (kind === 'built-in') expect(await source.evaluate(() => Reflect.get(window,'sameOutputPage'))).toBe(true);
      await expect(source.getByRole('heading',{name:'Facecast',exact:true})).toBeHidden();
      await expect.poll(() => canvasFrame(source)).toBe(originalFrame);
      expect(await source.evaluate(() => Reflect.get(window,'facecastCameraRequests'))).toBe(0);
      await source.locator('#capture-dock').hover();
      await source.getByRole('button',{name:'Start camera',exact:true}).click();
      await expect(source.locator('#capture-status')).toContainText(/camera (?:access|permission)|allow (?:the )?camera/i);
      expect(await source.evaluate(() => Reflect.get(window,'facecastCameraRequests'))).toBe(1);
      expect(await canvasFrame(source)).toBe(originalFrame);
    } finally {
      await obsContext.close();
    }
  });
}

test('keeps PNG avatars in the original window’s capture view',async ({page}) => {
  await serveFacecast(page.context());
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await selectPngAvatar(page);

  await page.getByRole('tab',{name:'Output',exact:true}).click();
  const settings = page.getByRole('tabpanel',{name:'Output'});
  await expect(settings.getByRole('textbox',{name:'OBS Browser Source URL',exact:true})).toBeHidden();
  await expect(settings.getByRole('button',{name:'Copy avatar URL',exact:true})).toBeHidden();
  await settings.getByRole('combobox',{name:'Background',exact:true}).selectOption('green');
  const pngFrame = await canvasFrame(page);
  await page.getByRole('button',{name:'Open capture view',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Facecast',exact:true})).toBeHidden();
  await expect.poll(() => canvasFrame(page)).toBe(pngFrame);
});

test('publishing updates the stable OBS URL without replacing an explicit avatar link',async ({page,browser}) => {
  const published: PublishedOutput = {output:null};
  await serveFacecast(page.context());
  await mockPublishedOutput(page.context(),published);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  const defaultFrame = await canvasFrame(page);
  const openAvatarTab = () => page.getByRole('tab',{name:'Avatar',exact:true}).click();
  const openOutputTab = () => page.getByRole('tab',{name:'Output',exact:true}).click();
  const output = page.getByRole('tabpanel',{name:'Output'});
  const link = output.getByRole('textbox',{name:'OBS Browser Source URL',exact:true});
  await openAvatarTab();
  await page.getByRole('button',{name:'Ashwing',exact:true}).click();
  await openOutputTab();
  const legacyLink = await link.inputValue();
  const legacyFrame = await canvasFrame(page);
  expect(new URL(legacyLink).hash.length).toBeGreaterThan(1);
  expect(legacyFrame).not.toBe(defaultFrame);

  const stableLink = facecast+'?view=output';
  const obsContext = await browser.newContext({reducedMotion:'reduce',viewport:{width:1280,height:720}});
  try {
    await serveFacecast(obsContext);
    await mockPublishedOutput(obsContext,published);
    const source = await obsContext.newPage();
    const explicitSource = await obsContext.newPage();
    const connections:WebSocketRoute[] = [];
    await obsContext.routeWebSocket(/\/ws\/events(?:\?|$)/,socket => {
      connections.push(socket);
      socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:false}));
    });
    await source.goto(stableLink);
    await explicitSource.goto(legacyLink);
    await expect.poll(() => canvasFrame(source)).toBe(defaultFrame);
    await expect.poll(() => canvasFrame(explicitSource)).toBe(legacyFrame);
    await expect.poll(() => connections.length).toBe(2);

    await openAvatarTab();
    await page.getByRole('button',{name:'Mara',exact:true}).click();
    await openOutputTab();
    await output.getByRole('combobox',{name:'Background',exact:true}).selectOption('green');
    await output.getByRole('button',{name:'Use in OBS',exact:true}).click();
    await expect(link).toHaveValue(stableLink);
    expect(published.output).toMatchObject({v:1,avatar:'mara',background:'green'});
    const publishedFrame = await canvasFrame(page);
    expect(publishedFrame).not.toBe(legacyFrame);
    for (const socket of connections) socket.send(JSON.stringify({type:'facecast_output_changed'}));
    await expect.poll(() => canvasFrame(source)).toBe(publishedFrame);
    expect(await canvasFrame(explicitSource)).toBe(legacyFrame);

    await source.reload();
    await expect.poll(() => canvasFrame(source)).toBe(publishedFrame);
    await explicitSource.reload();
    await expect.poll(() => canvasFrame(explicitSource)).toBe(legacyFrame);
  } finally {
    await obsContext.close();
  }
});

test('an OBS source catches up after reconnecting during an avatar download',async ({page}) => {
  await serveFacecast(page.context());
  const sockets:WebSocketRoute[]=[];
  await page.routeWebSocket(/\/ws\/events(?:\?|$)/,socket=>{
    sockets.push(socket);
    socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:false}));
  });
  await page.routeWebSocket(/\/ws\/facecast\/tracking\?role=output$/,socket=>
    socket.send(JSON.stringify({type:'tracking_status',active:false})));
  let published={revision:'initial',output:{v:1,avatar:'mara',background:'transparent',color:'#314159',size:100,mirror:false}};
  let holdNext=false, heldRequestStarted=false;
  let releaseRequest!:()=>void;
  const release=new Promise<void>(resolve=>{releaseRequest=resolve;});
  await page.route('**/api/facecast/output',async route=>{
    const snapshot=published;
    if (holdNext) {
      holdNext=false;
      heldRequestStarted=true;
      await release;
    }
    await route.fulfill({json:snapshot});
  });
  const stableLink=facecast+'?view=output';
  try {
    await page.goto(stableLink);
    await expect(page.locator('#obs-url')).toHaveValue(stableLink);
    await expect.poll(()=>sockets.length).toBe(1);

    published={revision:'before-disconnect',output:{...published.output,background:'green'}};
    holdNext=true;
    sockets[0].send(JSON.stringify({type:'facecast_output_changed'}));
    await expect.poll(()=>heldRequestStarted).toBe(true);
    await sockets[0].close();

    published={revision:'latest',output:{...published.output,background:'solid'}};
    await expect.poll(()=>sockets.length).toBe(2);
    await expect(page.locator('#interaction-source-status')).toHaveText('Connected for viewer interactions.');
    releaseRequest();
    await expect(page.locator('#background')).toHaveValue('solid');
  } finally {
    releaseRequest();
  }
});

test('publishes PNG layers to a browser profile with no avatar files',async ({page,browser}) => {
  const published: PublishedOutput = {output:null};
  await serveFacecast(page.context());
  await mockPublishedOutput(page.context(),published);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await selectPngAvatar(page);
  await page.getByRole('tab',{name:'Output',exact:true}).click();
  const output = page.getByRole('tabpanel',{name:'Output'});
  const expectedFrame = await canvasFrame(page);
  await output.getByRole('button',{name:'Use in OBS',exact:true}).click();
  const link = output.getByRole('textbox',{name:'OBS Browser Source URL',exact:true});
  await expect(link).toHaveValue(facecast+'?view=output');
  expect(published.output).toMatchObject({v:1,layers:{base:expect.any(String)}});

  const obsContext = await browser.newContext({reducedMotion:'reduce'});
  try {
    await serveFacecast(obsContext);
    await mockPublishedOutput(obsContext,published);
    await obsContext.routeWebSocket(/\/ws\/events(?:\?|$)/,socket =>
      socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:false})));
    const source = await obsContext.newPage();
    await source.goto(await link.inputValue());
    await expect.poll(() => canvasFrame(source)).toBe(expectedFrame);
  } finally {
    await obsContext.close();
  }
});

test('OBS moves with the Facecast camera in another browser profile',async ({page,browser}) => {
  const published: PublishedOutput = {output:{v:1,avatar:'mara',background:'transparent',color:'#17232f',size:88,mirror:false}};
  await serveFacecast(page.context());
  await mockPublishedOutput(page.context(),published);
  await page.emulateMedia({reducedMotion:'reduce'});
  await fakeFaceCamera(page);
  const obsContext=await browser.newContext({reducedMotion:'reduce'});
  try {
    await serveFacecast(obsContext);
    await mockPublishedOutput(obsContext,published);
    await obsContext.addInitScript(() => {
      Reflect.set(window,'facecastCameraRequests',0);
      Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async () => {
        Reflect.set(window,'facecastCameraRequests',Reflect.get(window,'facecastCameraRequests')+1);
        throw new DOMException('OBS has no camera permission','NotAllowedError');
      }});
    });
    const outputs=new Set<WebSocketRoute>();
    let senderActive=false;
    let latestPose:{jaw:number;turn:number}|undefined;
    const trackingSocket=/\/ws\/facecast\/tracking\?role=(?:sender|output)$/;
    const status=() => JSON.stringify({type:'tracking_status',active:senderActive});
    await page.context().routeWebSocket(trackingSocket,socket => {
      expect(new URL(socket.url()).searchParams.get('role')).toBe('sender');
      senderActive=true;
      socket.send(status());
      for (const output of outputs) output.send(status());
      socket.onMessage(message => {
        const frame=JSON.parse(String(message));
        if (frame.type!=='pose') return;
        latestPose=frame.pose;
        for (const output of outputs) output.send(message);
      });
      socket.onClose(() => {
        senderActive=false;
        for (const output of outputs) output.send(status());
      });
    });
    await obsContext.routeWebSocket(trackingSocket,socket => {
      expect(new URL(socket.url()).searchParams.get('role')).toBe('output');
      outputs.add(socket);
      socket.send(status());
      socket.onClose(() => { outputs.delete(socket); });
    });
    await obsContext.routeWebSocket(/\/ws\/events(?:\?|$)/,socket =>
      socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:false})));
    const source=await obsContext.newPage();
    await source.goto(facecast+'?view=output');
    const stage=source.locator('#stage');
    await expect(stage).toHaveAttribute('data-tracking-relay','waiting');
    await expect.poll(() => outputs.size).toBe(1);
    await expect.poll(() => source.evaluate(() => window.eval('settings.art'))).toBe('mara');
    const neutralFrame=await canvasFrame(source);

    await page.goto(facecast);
    await page.getByRole('button',{name:'Start camera',exact:true}).click();
    await expect(page.locator('#state')).toHaveText('Camera on');
    await page.evaluate(() => Reflect.set(window,'facecastFakeFaceOpen',true));
    await expect.poll(() => latestPose?.jaw ?? 0).toBeGreaterThan(.65);
    await expect.poll(() => latestPose?.turn ?? 0).toBeGreaterThan(.35);
    expect(Object.keys(latestPose!).sort()).toEqual([
      'brows','duck','eyes','face','hands','handsEnabled','interaction','jaw','lean','nod','pitch','pucker','smile','tongue','turn',
    ]);
    await expect(stage).toHaveAttribute('data-tracking-relay','connected');
    await expect.poll(() => source.evaluate(() => window.eval('renderedPose.jaw'))).toBeGreaterThan(.65);
    await expect.poll(() => canvasFrame(source)).not.toBe(neutralFrame);
    expect(await page.evaluate(() => Reflect.get(window,'facecastCameraRequests'))).toBe(1);
    expect(await source.evaluate(() => Reflect.get(window,'facecastCameraRequests'))).toBe(0);

    await page.getByRole('button',{name:'Stop',exact:true}).click();
    await expect.poll(() => senderActive).toBe(false);
    await expect(stage).toHaveAttribute('data-tracking-relay','waiting');
    await expect.poll(() => canvasFrame(source)).toBe(neutralFrame);
  } finally {
    await obsContext.close();
  }
});

test('Facecast can select the OBS Virtual Camera as its tracking input',async ({page}) => {
  await serveFacecast(page.context());
  await fakeFaceCamera(page);
  await page.addInitScript(() => {
    Reflect.set(window,'facecastDeviceReads',0);
    Object.defineProperty(navigator.mediaDevices,'enumerateDevices',{value:async () => {
      Reflect.set(window,'facecastDeviceReads',Reflect.get(window,'facecastDeviceReads')+1);
      return [
        {kind:'videoinput',label:'Laptop Webcam',deviceId:'laptop-webcam'},
        {kind:'videoinput',label:'OBS Virtual Camera',deviceId:'obs-virtual-camera'},
        {kind:'audioinput',label:'Desk Microphone',deviceId:'desk-microphone'},
      ];
    }});
  });
  await page.routeWebSocket(/\/ws\/facecast\/tracking\?role=sender$/,socket =>
    socket.send(JSON.stringify({type:'tracking_status',active:true})));
  await page.goto(facecast);
  const camera=page.getByRole('combobox',{name:'Camera source',exact:true});
  await expect(camera.locator('option')).toHaveText(['Default camera','Laptop Webcam','OBS Virtual Camera']);
  const deviceReads=await page.evaluate(() => Reflect.get(window,'facecastDeviceReads'));
  await page.getByRole('button',{name:'Refresh cameras',exact:true}).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window,'facecastDeviceReads'))).toBeGreaterThan(deviceReads);
  await camera.selectOption({label:'OBS Virtual Camera'});
  await page.getByRole('button',{name:'Start camera',exact:true}).click();
  await expect(page.locator('#state')).toHaveText('Camera on');
  expect(await page.evaluate(() => Reflect.get(window,'facecastCameraConstraints'))).toMatchObject({
    video:{deviceId:{exact:'obs-virtual-camera'}},
  });
  expect(await page.evaluate(() => Reflect.get(window,'facecastCameraRequests'))).toBe(1);
  await page.reload();
  await expect(camera).toHaveValue('obs-virtual-camera');
});

for (const view of ['output','interactions'] as const) {
  test(`shared camera gestures dodge and catch live effects in the ${view} view`,async ({page}) => {
    await serveFacecast(page.context());
    await page.emulateMedia({reducedMotion:'reduce'});
    const sockets=await mockCaptureSockets(page.context());
    await page.goto(facecast+'?view='+view);
    await expect.poll(() => Boolean(sockets.tracking && sockets.events)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.eval('avatarInteractionConfigReady'))).toBe(true);
    const pose={eyes:[0,0],brows:[0,0],jaw:0,lean:0,turn:0,nod:0,smile:0,pucker:0,tongue:0,
      duck:0,face:true,pitch:0,handsEnabled:false,hands:[],interaction:{waterHands:'tracked',outfitTracking:true}};
    const motion=(values:Record<string,unknown>) => sockets.tracking!.send(JSON.stringify({type:'pose',pose:{...pose,...values}}));
    const viewerEffect=(effect:string) => sockets.events!.send(JSON.stringify({type:'avatar_interaction',
      interaction:{id:'remote-'+effect,effect,source:'donation',text:''}}));
    viewerEffect('tomato');
    motion({duck:1});
    await expect.poll(() => page.evaluate(() => window.eval(
      "avatarInteractionProps.find(item=>item.effect==='tomato')?.hit",
    ))).toBe(false);
    expect(await page.evaluate(() => window.eval('avatarInteractionHealth()'))).toBe(100);

    motion({});
    viewerEffect('beachball');
    await expect.poll(() => page.evaluate(() => window.eval('avatarInteractionActive?.ball?.ready'))).toBe(true);
    const {target,size}=await page.evaluate(() => window.eval(
      '({target:avatarInteractionActive.ball.target,size:settings.size/100})',
    ));
    motion({handsEnabled:true,hands:[{
      side:'left',x:(target.x-640)/(size*444),y:.5+(target.y-360)/(size*546),
      angle:0,openness:.9,pinch:0,opacity:1,thumbRight:false,tracked:true,observedPinch:0,fingers:[.9,.9,.9,.9,.9],
    }]});
    await expect.poll(() => page.evaluate(() => window.eval('avatarInteractionActive?.ball?.outcome'))).toBe('caught');
  });
}

test('an OBS preview is explicit and leaves viewer health unchanged',async ({page,browser}) => {
  await serveFacecast(page.context());
  await page.emulateMedia({reducedMotion:'reduce'});
  const obsContext=await browser.newContext({reducedMotion:'reduce'});
  try {
    await serveFacecast(obsContext);
    const sockets=await mockCaptureSockets(obsContext);
    const source=await obsContext.newPage();
    await source.goto(facecast+'?view=output');
    await expect.poll(() => Boolean(sockets.events)).toBe(true);
    await expect.poll(() => source.evaluate(() => window.eval('avatarInteractionConfigReady'))).toBe(true);
    let obsPreviewRequests=0;
    await page.route('**/api/avatar-interactions/obs-preview',route => {
      expect(route.request().method()).toBe('POST');
      expect(route.request().postDataJSON()).toEqual({effect:'tomato',text:''});
      obsPreviewRequests++;
      const interaction={id:'obs-preview',effect:'tomato',source:'test',text:''};
      sockets.events!.send(JSON.stringify({type:'avatar_interaction_preview',interaction}));
      return route.fulfill({json:interaction});
    });
    await page.goto(facecast+'?tab=interactions');
    await page.getByRole('combobox',{name:'Preview effect',exact:true}).selectOption('tomato');
    await page.getByRole('button',{name:'Play preview',exact:true}).click();
    await expect(page.locator('#interaction-preview-status')).toContainText('Private preview queued');
    expect(obsPreviewRequests).toBe(0);
    expect(await source.evaluate(() => window.eval('avatarInteractionActive'))).toBeNull();

    await page.getByRole('button',{name:'Preview in OBS',exact:true}).click();
    await expect.poll(() => obsPreviewRequests).toBe(1);
    await expect(page.locator('#interaction-preview-status')).toHaveText('Preview sent to open Facecast OBS sources.');
    await expect.poll(() => source.evaluate(() => window.eval(
      "avatarInteractionActive && {effect:avatarInteractionActive.effect,test:avatarInteractionActive.test,hit:avatarInteractionActive.hit}",
    )),{intervals:[50,100]}).toEqual({effect:'tomato',test:true,hit:true});
    expect(await source.evaluate(() => window.eval('avatarInteractionHealth()'))).toBe(100);
  } finally {
    await obsContext.close();
  }
});

type FacecastGameReport={interaction_id:string;token:string;renderer_id:string;result:'hit'|'miss'|'blocked'};
const scoringToken='a'.repeat(48);

async function mockFacecastGame(context:BrowserContext,primary:boolean,reports:FacecastGameReport[]){
  const requests={claims:0,releases:0};
  await context.route('**/api/facecast/game/**',async route=>{
    const request=route.request();
    const endpoint=new URL(request.url()).pathname.split('/').at(-1);
    if(endpoint==='settings')return route.fulfill({json:{enabled:true,mode:'frags'}});
    if(endpoint==='renderer'){
      if(request.method()==='POST')requests.claims++;
      if(request.method()==='DELETE')requests.releases++;
      return route.fulfill({json:{primary}});
    }
    if(endpoint==='outcome'){
      expect(request.method()).toBe('POST');
      expect(request.headers()['x-mymio-launchpad']).toBe('1');
      const report=request.postDataJSON() as FacecastGameReport;
      expect(report.renderer_id).toBeTruthy();
      reports.push(report);
      return route.fulfill({json:{resolved:true,counted:report.result==='hit'}});
    }
    return route.fulfill({status:404,json:{detail:'Unexpected Facecast game route in test'}});
  });
  return requests;
}

function scoredEffect(id:string,effect:string='tomato',source:string='donation'){
  return {id,effect,source,text:'',score:{token:scoringToken,expires_at:new Date(Date.now()+120_000).toISOString()}};
}

test('only a primary OBS renderer reports viewer shot outcomes',async ({page,browser})=>{
  const primary=await browser.newContext({reducedMotion:'reduce'});
  const duplicate=await browser.newContext({reducedMotion:'reduce'});
  try {
    const contexts=[primary,duplicate,page.context()];
    const reports:FacecastGameReport[][]=contexts.map(()=>[]);
    const rendererRequests: Array<{claims:number;releases:number}>=[];
    const sockets=[];
    for(const [index,context] of contexts.entries()){
      await serveFacecast(context);
      if(index<2)await context.addInitScript(()=>Reflect.set(window,'obsstudio',{}));
      sockets.push(await mockCaptureSockets(context));
      rendererRequests.push(await mockFacecastGame(context,index===0,reports[index]));
    }
    const primaryPage=await primary.newPage(),duplicatePage=await duplicate.newPage();
    await Promise.all([primaryPage.goto(facecast+'?view=output'),duplicatePage.goto(facecast+'?view=output'),page.goto(facecast)]);
    for(const socket of sockets)await expect.poll(()=>Boolean(socket.events)).toBe(true);
    const hit=scoredEffect('11111111111111111111111111111111','splashgun');
    for(const socket of sockets)socket.events!.send(JSON.stringify({type:'avatar_interaction',interaction:hit}));
    await expect.poll(()=>reports[0].length).toBe(1);
    expect(reports[0][0]).toMatchObject({interaction_id:hit.id,token:scoringToken,result:'hit'});
    expect(await primaryPage.evaluate(()=>window.eval('Boolean(avatarInteractionLooks.live.wet)'))).toBe(true);
    await expect.poll(()=>duplicatePage.evaluate(()=>window.eval('avatarInteractionActive?.hit'))).toBe(true);
    await expect.poll(()=>page.evaluate(()=>window.eval('avatarInteractionActive?.hit'))).toBe(true);
    expect(rendererRequests[1].claims).toBeGreaterThan(0);
    expect(rendererRequests[2].claims).toBe(0);
    expect(reports[1]).toHaveLength(0);
    expect(reports[2]).toHaveLength(0);

    await expect.poll(()=>primaryPage.evaluate(()=>window.eval('avatarInteractionActive'))).toBeNull();
    const preview=scoredEffect('22222222222222222222222222222222','tomato','test');
    sockets[0].events!.send(JSON.stringify({type:'avatar_interaction_preview',interaction:preview}));
    await expect.poll(()=>primaryPage.evaluate(()=>window.eval('avatarInteractionActive?.test && avatarInteractionActive.hit'))).toBe(true);
    expect(reports[0]).toHaveLength(1);

    await primaryPage.evaluate(()=>window.dispatchEvent(new CustomEvent('obsSourceActiveChanged',{detail:{active:false}})));
    await expect.poll(()=>rendererRequests[0].releases).toBe(1);
    const offAir=scoredEffect('55555555555555555555555555555555');
    sockets[0].events!.send(JSON.stringify({type:'avatar_interaction',interaction:offAir}));
    await expect.poll(()=>primaryPage.evaluate(id=>window.eval('avatarInteractionActive?.id')===id &&
      window.eval('avatarInteractionActive?.hit'),offAir.id)).toBe(true);
    expect(rendererRequests[0].claims).toBe(1);
    expect(reports[0]).toHaveLength(1);
  } finally {
    await Promise.all([primary.close(),duplicate.close()]);
  }
});

test('the scoring source reports a dodge as a miss and a shield as blocked',async ({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.addInitScript(()=>Reflect.set(window,'obsstudio',{}));
  await serveFacecast(page.context());
  const sockets=await mockCaptureSockets(page.context());
  const reports:FacecastGameReport[]=[];
  await mockFacecastGame(page.context(),true,reports);
  await page.goto(facecast+'?view=interactions');
  await expect.poll(()=>Boolean(sockets.events&&sockets.tracking)).toBe(true);
  await expect.poll(()=>page.evaluate(()=>window.eval('avatarInteractionConfigReady'))).toBe(true);

  const dodged=scoredEffect('33333333333333333333333333333333','foamdart');
  const blocked=scoredEffect('44444444444444444444444444444444','slimeball');
  const pose={eyes:[0,0],brows:[0,0],jaw:0,lean:0,turn:0,nod:0,smile:0,pucker:0,tongue:0,
    duck:1,face:true,pitch:0,handsEnabled:false,hands:[]};
  sockets.events!.send(JSON.stringify({type:'avatar_interaction',interaction:dodged}));
  sockets.tracking!.send(JSON.stringify({type:'pose',pose}));
  await expect.poll(()=>reports.map(({result})=>result)).toEqual(['miss']);
  await expect.poll(()=>page.evaluate(()=>window.eval('avatarInteractionActive'))).toBeNull();

  sockets.tracking!.send(JSON.stringify({type:'pose',pose:{...pose,duck:0}}));
  sockets.events!.send(JSON.stringify({type:'avatar_interaction',
    interaction:{id:'shield-test',effect:'shield',source:'donation',text:''}}));
  await expect.poll(()=>page.evaluate(()=>window.eval('avatarInteractionShields.live'))).toBeGreaterThan(0);
  sockets.events!.send(JSON.stringify({type:'avatar_interaction',interaction:blocked}));
  await expect.poll(()=>reports.map(({result})=>result)).toEqual(['miss','blocked']);
  expect(reports.map(({interaction_id})=>interaction_id)).toEqual([dodged.id,blocked.id]);
});

test('viewer inputs explain an older Heart and recover without reloading Facecast',async ({page}) => {
  await serveFacecast(page.context());
  await page.emulateMedia({reducedMotion:'reduce'});
  let heartUpdated = false;
  let settingsReads = 0;
  await page.route('**/api/avatar-interactions/settings',route => {
    expect(route.request().method()).toBe('GET');
    settingsReads++;
    return route.fulfill(heartUpdated
      ? {json:viewerInputsOff}
      : {status:404,json:{detail:'Not Found'}});
  });

  await page.goto(facecast+'?tab=interactions');
  const interactions = page.getByRole('tabpanel',{name:'Interactions',exact:true});
  const viewerInputs = interactions.locator('#interaction-live-options');
  await expect(viewerInputs).toHaveAttribute('open','');
  await expect(interactions.getByText(/(?:close|quit).*mymio.*tray.*(?:reopen|open|start)/i)).toBeVisible();
  await expect(viewerInputs.locator('#interaction-settings')).toBeHidden();
  const retry = interactions.getByRole('button',{name:'Retry connection',exact:true});
  await expect(retry).toBeEnabled();
  await interactions.getByRole('button',{name:'Play preview',exact:true}).click();
  await expect(interactions.locator('#interaction-preview-status')).toContainText('Private preview queued');
  expect(settingsReads).toBe(1);

  heartUpdated = true;
  await retry.click();
  await expect(viewerInputs.getByRole('checkbox',{name:'Enable viewer interactions',exact:true})).toBeEnabled();
  await expect(viewerInputs.getByRole('checkbox',{name:'Enable viewer interactions',exact:true})).not.toBeChecked();
  await expect(viewerInputs.getByRole('button',{name:'Save viewer inputs',exact:true})).toBeVisible();
  expect(settingsReads).toBe(2);
});

test('an open OBS avatar source receives viewer effects after interactions are enabled elsewhere',async ({page}) => {
  await serveFacecast(page.context());
  await page.emulateMedia({reducedMotion:'reduce'});
  const connections:WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\/events(?:\?|$)/,socket => {
    connections.push(socket);
    socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:false}));
  });

  await page.goto(facecast+'?view=output');
  const health = () => page.evaluate(() => window.eval('avatarInteractionHealth()'));
  await expect.poll(health).toBe(100);
  await expect.poll(() => connections.length).toBe(1);
  await expect.poll(() => page.evaluate(() => window.eval('avatarInteractionConfigReady'))).toBe(true);
  const socket = connections[0];
  socket.send(JSON.stringify({type:'avatar_interaction_settings',enabled:true}));
  await expect.poll(() => page.evaluate(() => window.eval('viewerInteractionsEnabled'))).toBe(true);
  socket.send(JSON.stringify({type:'avatar_interaction',interaction:{
    id:'obs-bottle',effect:'bottle',source:'donation',text:'',
  }}));
  await expect.poll(health).toBe(85);
});

test('a late settings response does not turn off viewer effects enabled over the OBS socket',async ({page}) => {
  await serveFacecast(page.context());
  await page.emulateMedia({reducedMotion:'reduce'});
  const sockets=await mockCaptureSockets(page.context());
  let releaseSettings!:()=>void;
  const release=new Promise<void>(resolve=>{releaseSettings=resolve;});
  await page.route('**/api/avatar-interactions/settings',async route=>{
    await release;
    await route.fulfill({json:viewerInputsOff});
  });

  try {
    await page.goto(facecast+'?view=interactions');
    await expect.poll(()=>Boolean(sockets.events)).toBe(true);
    const socket=sockets.events!;
    socket.send(JSON.stringify({type:'avatar_interaction_settings',enabled:true}));
    await expect(page.locator('#interaction-source-status')).toHaveText('Connected for viewer interactions.');
    releaseSettings();
    await expect.poll(()=>page.evaluate(()=>window.eval('avatarInteractionConfigReady'))).toBe(true);

    socket.send(JSON.stringify({type:'avatar_interaction',interaction:{id:'enabled-while-loading',effect:'bottle',source:'donation',text:''}}));
    await expect.poll(()=>page.evaluate(()=>window.eval('avatarInteractionHealth()'))).toBe(85);
  } finally {
    releaseSettings();
  }
});
