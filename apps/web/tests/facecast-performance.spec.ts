import {expect, test, type Locator, type Page, type WebSocketRoute} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const facecast = pathToFileURL(resolve(__dirname, '../../live/public/facecast/index.html')).href;

function galleryPaintings(gallery: Locator) {
  return gallery.locator('button:not([hidden]) canvas').evaluateAll(elements=>{
    const frames = elements.map(element=>(element as HTMLCanvasElement).toDataURL());
    const blank = document.createElement('canvas');
    blank.width = (elements[0] as HTMLCanvasElement).width;
    blank.height = (elements[0] as HTMLCanvasElement).height;
    return {count:new Set(frames).size, hasBlank:frames.includes(blank.toDataURL())};
  });
}

async function openPetSettings(page: Page) {
  await page.getByRole('tab',{name:'Companion',exact:true}).click();
  const settings = page.getByRole('tabpanel',{name:'Companion'});
  await settings.getByText('Pet companion',{exact:true}).click();
  return settings.getByRole('combobox',{name:'Pet animal',exact:true});
}

test('still Facecast sleeps and a new capture stream receives its first frame', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.addInitScript(() => {
    const work = {frames:0, stagePaints:0};
    const animate = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => animate(time => {
      work.frames++;
      callback(time);
    });
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...rect) {
      if (this.canvas.id === 'facecast-canvas') work.stagePaints++;
      return clear.apply(this, rect);
    };
    Object.defineProperty(window, 'facecastWork', {value:work});
  });
  await page.goto(facecast);
  await expect(page.getByRole('heading',{name:'Facecast',exact:true})).toBeVisible();
  const idle = await page.evaluate(async () => {
    // The document can become visible before the initial stage frame is delivered.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const work = Reflect.get(window, 'facecastWork');
    const before = [work.frames, work.stagePaints];
    await new Promise(resolve => setTimeout(resolve, 350));
    return [work.frames-before[0], work.stagePaints-before[1]];
  });
  expect(idle).toEqual([0,0]);

  const capture = await page.evaluate(async () => {
    const stream:MediaStream = Reflect.get(window, 'MymioFacecast').captureStream(30);
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    document.body.append(video);
    try {
      await video.play();
      return {width:video.videoWidth, height:video.videoHeight, tracks:stream.getTracks().map(track=>track.kind)};
    } finally {
      for (const track of stream.getTracks()) track.stop();
      video.remove();
    }
  });
  expect(capture).toEqual({width:1280,height:720,tracks:['video']});
});

test('does not create the gallery or open PNG storage before their first use', async ({page}) => {
  await page.addInitScript(() => {
    const png = {opens:0};
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, version) {
      if (name === 'mymio-facecast-art') png.opens++;
      return open.call(this, name, version);
    };
    Object.defineProperty(window, 'facecastPng', {value:png});
  });
  const pngOpens = () => page.evaluate(() => Reflect.get(window,'facecastPng').opens);
  await page.goto(facecast);
  await expect(page.locator('#sample-avatars canvas')).toHaveCount(0);
  expect(await pngOpens()).toBe(0);
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  const gallery = page.getByRole('group',{name:'Built-in avatars'});
  await expect(gallery.getByRole('button')).toHaveCount(67);
  await page.getByLabel('Show avatars').selectOption('christmas-after-dark');
  await expect(gallery.getByRole('button',{name:'Belsnickel Inspector',exact:true})).toBeVisible();
  await page.getByLabel('Show avatars').selectOption('people');
  await expect(gallery.getByRole('button')).toHaveCount(4);
  await expect(gallery.getByRole('button',{name:'Mara'})).toBeVisible();
  await page.getByLabel('Show avatars').selectOption('imagined');
  await expect(gallery.getByRole('button')).toHaveCount(10);
  await expect(gallery.getByRole('button',{name:'Vela'})).toBeVisible();
  await page.getByLabel('Show avatars').selectOption('magic');
  await expect(gallery.getByRole('button',{name:'Ashwing'})).toBeVisible();
  await expect(gallery.getByRole('button',{name:'Mara'})).toHaveCount(0);
  expect(await pngOpens()).toBe(0);
  await page.getByRole('button',{name:'Use PNG layers',exact:true}).click();
  await expect.poll(pngOpens).toBe(1);
});

test('turns a separate PNG head while keeping the body pixels still', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await page.getByRole('button',{name:'Use PNG layers',exact:true}).click();
  const pngs = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 300;
    const paint = canvas.getContext('2d')!;
    paint.fillStyle = '#0286a2';
    paint.fillRect(90,170,120,110);
    const body = canvas.toDataURL().split(',')[1];
    paint.clearRect(0,0,300,300);
    paint.fillStyle = '#dea040';
    paint.fillRect(75,65,131,106);
    return {body,head:canvas.toDataURL().split(',')[1]};
  });
  for (const [layer,key] of [['Base','body'],['Head','head']] as const) {
    await page.getByLabel(`${layer} PNG`,{exact:true}).setInputFiles({
      name:`${key}.png`, mimeType:'image/png', buffer:Buffer.from(pngs[key],'base64'),
    });
    await expect(page.locator('#layer-status')).toHaveText(`Loaded ${layer}.`);
  }
  await page.getByText('Head pivot',{exact:true}).click();
  await expect(page.locator('#head-pivot-marker')).toBeVisible();

  const pixels = await page.evaluate(() => {
    const stage = document.querySelector<HTMLCanvasElement>('#facecast-canvas')!;
    const paint = stage.getContext('2d')!;
    const readHead = () => paint.getImageData(430,170,440,205).data;
    const readBody = () => paint.getImageData(540,480,200,90).data;
    const changed = (first:Uint8ClampedArray, second:Uint8ClampedArray) => first.reduce(
      (count, channel, index) => count + Number(channel !== second[index]), 0,
    );
    window.eval('draw(neutralPose)');
    const head = readHead();
    const body = readBody();
    window.eval('draw({...neutralPose,turn:.85,lean:.21,nod:.18})');
    return {headChange:changed(head,readHead()),bodyChange:changed(body,readBody())};
  });
  expect(pixels.headChange).toBeGreaterThan(1500);
  expect(pixels.bodyChange).toBe(0);
  await page.getByRole('tab',{name:'Tracking',exact:true}).click();
  await expect(page.locator('#head-pivot-marker')).toBeHidden();
});

test('companion gestures work without capture and can be cleared', async ({page}) => {
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Companion',exact:true}).click();
  await expect(page.getByLabel('Idle movement')).toHaveValue('off');
  await page.getByRole('button',{name:'Wave',exact:true}).click();
  await expect.poll(() => page.evaluate(() => window.eval('renderedPose?.hands.length'))).toBe(1);
  await page.getByRole('button',{name:'Clear',exact:true}).click();
  await expect.poll(() => page.evaluate(() => window.eval('renderedPose?.hands.length'))).toBe(0);
  await expect(page.locator('#state')).toHaveText('Preview only');
});

test('Center head pose keeps the hand position and independent eye response', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByText('Head, face and hands',{exact:true}).click();
  await page.evaluate(() => window.eval(`
    {
      const sampleHead = {yaw:.40,pitch:-.22,roll:.12};
      current = {
        ready:true, tracker:{}, measured:{head:sampleHead, jaw:0, eyes:[0,0], brows:[0,0]},
        faceFrame:{x:.5,y:.35,span:.20,aspect:16/9},
      };
      settings.trackHands = true;
      syncControls();
      window.facecastTrackingFrame = (leftEye,rightEye,handX,faceX,elapsed) => {
        const now = performance.now();
        current.faceTime = current.handTime = now;
        current.measured.eyes = [leftEye,rightEye];
        current.faceFrame.x = faceX;
        current.detectedHands = [{side:'right',x:handX,y:.46,angle:.12,openness:.74,pinch:.15,fingers:[.6,.7,.75,.8,.7]}];
        updatePose(now,elapsed);
        const pose = livePose();
        return {turn:pose.turn, nod:pose.nod, lean:pose.lean, eyes:pose.eyes, hands:pose.hands};
      };
      document.getElementById('center-head').addEventListener('pointerdown', () => {
        current.faceTime = current.handTime = performance.now();
      }, {once:true});
    }
  `));
  const frame = (leftEye:number, rightEye:number, handX:number, faceX=.5, elapsed=1200) => page.evaluate(
    ([left,right,x,origin,dt]) => Reflect.get(window, 'facecastTrackingFrame')(left,right,x,origin,dt),
    [leftEye,rightEye,handX,faceX,elapsed],
  );

  const before = await frame(0,0,.8);
  expect(before.turn).toBeGreaterThan(.3);
  expect(before.hands).toHaveLength(1);
  await page.getByRole('button',{name:'Center head pose',exact:true}).click();
  await expect(page.locator('#center-status')).toContainText(/centered/i);
  const centered = await frame(0,0,.8);
  expect(centered.turn).toBeCloseTo(0,2);
  expect(centered.nod).toBeCloseTo(0,2);
  expect(centered.lean).toBeCloseTo(0,2);
  expect(centered.hands[0].x).toBeCloseTo(before.hands[0].x,3);
  expect(centered.hands[0].y).toBeCloseTo(before.hands[0].y,3);
  expect(centered.hands[0].angle).toBeCloseTo(before.hands[0].angle,3);

  const leftWink = await frame(.39,0,.8,.5,33);
  expect(leftWink.eyes[0]).toBeGreaterThan(.2);
  expect(leftWink.eyes[1]).toBeLessThan(.05);
  const rightWink = await frame(0,.82,.65);
  expect(rightWink.eyes[0]).toBeLessThan(.05);
  expect(rightWink.eyes[1]).toBeGreaterThan(.8);
  expect(rightWink.hands[0].x).toBeLessThan(centered.hands[0].x-.1);

  const shiftedInCamera = await frame(0,0,.76,.61);
  expect(shiftedInCamera.hands[0].x).toBeCloseTo(rightWink.hands[0].x,2);
  expect(shiftedInCamera.hands[0].y).toBeCloseTo(rightWink.hands[0].y,2);

  await page.getByRole('button',{name:'Reset center',exact:true}).click();
  const reset = await frame(0,0,.76,.61);
  expect(reset.turn).toBeCloseTo(before.turn,2);
  expect(reset.hands[0].x).toBeCloseTo(shiftedInCamera.hands[0].x,2);
});

test('a lost hand holds its pose before fading while the other hand stays live', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByText('Head, face and hands',{exact:true}).click();
  const result = await page.evaluate(() => window.eval(`
    (()=>{
      current = {mode:'face',ready:true,handTracker:{}};
      settings.trackHands = true;
      syncControls();
      const hand = (side,x) => ({side,x,y:.5,angle:0,across:0,openness:.7,pinch:0,fingers:[.2,1,.7,.6,.5]});
      const frame = (elapsed,...detectedHands) => {
        current.handTime = 1000+elapsed;
        current.detectedHands = detectedHands;
        updatePose(current.handTime,120);
        const visible = livePose().hands;
        return Object.fromEntries(visible.map(({side,x,opacity,tracked})=>[side,{x,opacity,tracked}]));
      };
      const before = frame(0,hand('left',.22),hand('right',.76));
      const held = frame(2499,hand('right',.83));
      const fading = frame(2630,hand('right',.83));
      const after = frame(2761,hand('right',.83));
      const returned = frame(2900,hand('left',.24),hand('right',.83));
      draw();
      return {before,held,fading,after,returned};
    })()
  `) as Record<string,Record<string,{x:number,opacity:number,tracked:boolean}>>);
  expect(result.held.left).toEqual({...result.before.left,tracked:false});
  expect(result.held.right).toMatchObject({tracked:true});
  expect(result.held.right.x).not.toBe(result.before.right.x);
  expect(result.fading.left.opacity).toBeCloseTo(result.before.left.opacity/2);
  expect(result.after.left).toBeUndefined();
  expect(result.after.right.tracked).toBe(true);
  expect(result.returned.left.tracked).toBe(true);

  await page.getByLabel('Track hands',{exact:true}).uncheck();
  await expect.poll(() => page.evaluate(() => window.eval('renderedPose.hands.length'))).toBe(0);
});

test('mirror preview keeps the OBS canvas orientation independent', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Output',exact:true}).click();
  const mirror = page.getByLabel('Mirror preview',{exact:true});
  const canvas = () => page.locator('#facecast-canvas').evaluate(element => {
    const stage = element as HTMLCanvasElement;
    const sample=document.createElement('canvas');
    sample.width=96; sample.height=54;
    const brush=sample.getContext('2d',{willReadFrequently:true})!;
    brush.drawImage(stage,0,0,sample.width,sample.height);
    const pixels=Array.from(brush.getImageData(0,0,sample.width,sample.height).data);
    return {pixels,direction:new DOMMatrix(getComputedStyle(stage).transform).a};
  });
  const changedChannels=(before:number[],after:number[])=>before.filter((value,index)=>Math.abs(value-after[index])>6).length;

  await expect(mirror).toBeChecked();
  const preview = await canvas();
  expect(preview.direction).toBe(-1);
  await mirror.uncheck();
  const straight = await canvas();
  expect(straight.direction).toBe(1);
  expect(changedChannels(straight.pixels,preview.pixels)).toBeLessThan(20);

  await mirror.check();
  await page.getByRole('button',{name:'Open capture view',exact:true}).click();
  const capture = await canvas();
  expect(capture.direction).toBe(1);
  expect(changedChannels(capture.pixels,preview.pixels)).toBeLessThan(20);
});

test('mixes human and magical parts and preserves the design through reload and JSON', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  const gallery = page.getByRole('group',{name:'Built-in avatars'});
  await gallery.getByRole('button',{name:'Ashwing',exact:true}).click();
  await expect(gallery.getByRole('button',{name:'Ashwing',exact:true})).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Create avatar',exact:true}).click();

  const dialog = page.getByRole('dialog');
  const frame = () => dialog.locator('#creator-canvas').evaluate(element => (element as HTMLCanvasElement).toDataURL());
  const start = await frame();
  await dialog.getByLabel('Avatar name').fill('Hybrid stage host');
  const groups = [
    ['Shape', [['Body type','female'],['Head shape','draconic'],['Face type','fae']]],
    ['Eyes & brows', [['Eyebrow type','jeweled'],['Eye type','slit']]],
    ['Nose & mouth', [['Nose type','aquiline'],['Mouth type','fangs'],['Cheek shape','angular'],['Cheeks','runes']]],
    ['Hair & ears', [['Hair type','braids'],['Beard type','goatee'],['Ear type','fin'],['Special feature','horns'],['Second special feature','glasses']]],
    ['Outfit & colors', [['Clothes','armor']]],
    ['Pet', [['Pet companion','rat'],['Position','left']]],
  ] as const;
  for (const [group, choices] of groups) {
    await dialog.getByRole('tab',{name:group,exact:true}).click();
    for (const [label,value] of choices) await dialog.getByRole('combobox',{name:label,exact:true}).selectOption(value);
  }
  const positionLabel = 'Eye position';
  await dialog.getByRole('tab',{name:'Eyes & brows',exact:true}).click();
  const position = dialog.getByRole('slider',{name:positionLabel,exact:true});
  const previousPosition = await position.inputValue();
  await position.press('End');
  expect(await position.inputValue()).not.toBe(previousPosition);

  const designed = await frame();
  expect(designed).not.toBe(start);
  await dialog.getByRole('button',{name:'Turn',exact:true}).click();
  expect(await frame()).not.toBe(designed);
  await dialog.getByRole('button',{name:'Save and use',exact:true}).click();
  const selected = () => page.getByRole('group',{name:'My avatars'}).getByRole('button',{name:'Hybrid stage host',exact:true});
  await expect(selected()).toHaveAttribute('aria-pressed','true');

  await page.reload();
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await expect(selected()).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Edit selected avatar',exact:true}).click();
  expect(await frame()).toBe(designed);
  const download = page.waitForEvent('download');
  await dialog.getByRole('button',{name:'Download design',exact:true}).click();
  const bundle = await readFile(await (await download).path());
  expect(JSON.parse(bundle.toString())).toMatchObject({
    format:'mymio.facecast-avatar', version:2, design:{name:'Hybrid stage host', parts:{body:'female',ear:'fin',pet:'rat',petSide:'left'}},
  });
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.locator('#avatar-file').setInputFiles({name:'hybrid.facecast.json',mimeType:'application/json',buffer:bundle});
  await expect(page.getByRole('button',{name:'Hybrid stage host (2)',exact:true})).toHaveAttribute('aria-pressed','true');
});

test('still accepts and reloads a version 1 avatar design', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  const original = {
    format:'mymio.facecast-avatar', version:1,
    design:{name:'Legacy Copper', base:'fox', colors:{primary:'#bf6e3f',secondary:'#faf4dc',accent:'#237d74'},
      features:{eyes:'wide',mouth:'small',accessory:'headset'}},
  };
  await page.locator('#avatar-file').setInputFiles({
    name:'legacy-copper.facecast.json', mimeType:'application/json', buffer:Buffer.from(JSON.stringify(original)),
  });
  const saved = page.getByRole('button',{name:'Legacy Copper',exact:true});
  await expect(saved).toHaveAttribute('aria-pressed','true');
  const stage = () => page.locator('#facecast-canvas').evaluate(element => (element as HTMLCanvasElement).toDataURL());
  const appearance = await stage();
  await page.reload();
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await expect(saved).toHaveAttribute('aria-pressed','true');
  expect(await stage()).toBe(appearance);
  await page.getByRole('button',{name:'Edit selected avatar',exact:true}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Original style options',{exact:true}).click();
  const eyes = dialog.getByRole('combobox',{name:'Eyes',exact:true});
  await expect(eyes).toHaveValue('wide');
  await eyes.selectOption('soft');
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  expect(await stage()).toBe(appearance);
});

test('shows individually painted animal presets in their own gallery filter', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await page.getByLabel('Show avatars').selectOption('animals');
  const gallery = page.getByRole('group',{name:'Built-in avatars'});
  await expect(gallery.getByRole('button')).toHaveCount(25);
  await expect(gallery.getByRole('button',{name:'Copper · Fox',exact:true})).toBeVisible();
  await expect(gallery.getByRole('button',{name:'Pip · Hare',exact:true})).toBeVisible();
  await expect(gallery.getByRole('button',{name:'Rio · Parrot',exact:true})).toBeVisible();
  await expect(gallery.getByRole('button',{name:'Mara',exact:true})).toHaveCount(0);
  expect(await galleryPaintings(gallery)).toEqual({count:25,hasBlank:false});
});

test('fantasy adventurers have distinct art and editable equipment that survives a design export', async ({page,browser}) => {
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  const filter=page.getByLabel('Show avatars');
  await expect(filter.locator('option[value="fantasy"]')).toHaveText('Fantasy adventurers');
  await filter.selectOption('fantasy');
  const gallery=page.getByRole('group',{name:'Built-in avatars'});
  const fantasy=[
    ['tauren-guardian','Tauren Guardian · Tauren'],['tauren-totemkeeper','Tauren Totemkeeper · Tauren'],
    ['tauren-moonwarden','Tauren Moonwarden · Tauren'],['ironback-orc','Ironback Orc · Orc'],
    ['reed-troll','Reed Troll · Troll'],['copper-gnome','Copper Gnome · Gnome'],
    ['ashbound-undead','Ashbound Undead · Undead'],
  ];
  await expect(gallery.getByRole('button')).toHaveCount(fantasy.length);
  for(const [id,label] of fantasy)
    await expect(gallery.getByRole('button',{name:label,exact:true})).toHaveAttribute('data-avatar',id);
  expect(await galleryPaintings(gallery)).toEqual({count:fantasy.length,hasBlank:false});

  await filter.selectOption('magic');
  await expect(gallery.getByRole('button',{name:/Tauren Guardian/})).toHaveCount(0);
  await filter.selectOption('fantasy');
  await gallery.getByRole('button',{name:'Tauren Guardian · Tauren',exact:true}).click();
  await page.getByRole('button',{name:'Customize selected',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('combobox',{name:'Starting look',exact:true})).toHaveValue('tauren-guardian');
  await dialog.getByLabel('Avatar name').fill('Ridgewater adventurer');
  const equipment=()=>dialog.getByRole('tab',{name:'Class armour & weapons',exact:true}).click();
  const frame=()=>dialog.locator('#creator-canvas').evaluate(element=>(element as HTMLCanvasElement).toDataURL());
  await equipment();
  const armour=dialog.getByRole('combobox',{name:'Class armour',exact:true});
  const weapon=dialog.getByRole('combobox',{name:'Weapon',exact:true});
  const side=dialog.getByRole('combobox',{name:'Weapon side',exact:true});
  const changes=[
    [armour,await armour.inputValue()==='shaman'?'death-knight':'shaman'],
    [weapon,await weapon.inputValue()==='totem-mace'?'greatsword':'totem-mace'],
    [side,await side.inputValue()==='left'?'right':'left'],
  ] as const;
  for(const [field,value] of changes){
    const before=await frame();
    await field.selectOption(value);
    expect(await frame()).not.toBe(before);
  }
  const customized=await frame();
  await dialog.getByRole('button',{name:'Save and use',exact:true}).click();
  await page.reload();
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  const saved=page.getByRole('group',{name:'My avatars'}).getByRole('button',{name:'Ridgewater adventurer',exact:true});
  await expect(saved).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Edit selected avatar',exact:true}).click();
  await equipment();
  expect(await frame()).toBe(customized);
  const download=page.waitForEvent('download');
  await dialog.getByRole('button',{name:'Download design',exact:true}).click();
  const bundle=await readFile(await (await download).path());
  expect(JSON.parse(bundle.toString())).toMatchObject({
    format:'mymio.facecast-avatar',version:2,design:{base:'tauren-guardian',name:'Ridgewater adventurer',
      parts:{classArmor:changes[0][1],weapon:changes[1][1],weaponSide:changes[2][1]}},
  });

  const fresh=await browser.newContext({reducedMotion:'reduce'});
  try{
    const opened=await fresh.newPage();
    await opened.goto(facecast);
    await opened.getByRole('tab',{name:'Avatar',exact:true}).click();
    await opened.locator('#avatar-file').setInputFiles({name:'ridgewater.facecast.json',mimeType:'application/json',buffer:bundle});
    await expect(opened.getByRole('button',{name:'Ridgewater adventurer',exact:true})).toHaveAttribute('aria-pressed','true');
    await opened.getByRole('button',{name:'Edit selected avatar',exact:true}).click();
    const imported=opened.getByRole('dialog');
    await imported.getByRole('tab',{name:'Class armour & weapons',exact:true}).click();
    await expect(imported.getByRole('combobox',{name:'Class armour',exact:true})).toHaveValue(changes[0][1]);
    await expect(imported.getByRole('combobox',{name:'Weapon',exact:true})).toHaveValue(changes[1][1]);
    await expect(imported.getByRole('combobox',{name:'Weapon side',exact:true})).toHaveValue(changes[2][1]);
    expect(await imported.locator('#creator-canvas').evaluate(element=>(element as HTMLCanvasElement).toDataURL())).toBe(customized);
  }finally{await fresh.close();}
  expect(errors).toEqual([]);
});

test('matches the persona catalog and opens the PlocekPrime outfit in the avatar creator', async ({page}) => {
  const catalogPath=resolve(__dirname,'../../../core/mymio_heart/sandbox_personas.json');
  const catalog=JSON.parse(await readFile(catalogPath,'utf8')) as {personas:{id:string;name:string}[]};
  const expected=catalog.personas.map(({id,name})=>[id,name].join('|')).sort();
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await page.getByLabel('Show avatars').selectOption('personas');
  const gallery=page.getByRole('group',{name:'Built-in avatars'});
  const cards=gallery.getByRole('button');
  await expect(cards).toHaveCount(19);
  expect(await cards.evaluateAll(items=>items.map(card=>[card.getAttribute('data-avatar'),card.textContent?.trim()].join('|')).sort())).toEqual(expected);
  expect(await galleryPaintings(gallery)).toEqual({count:19,hasBlank:false});

  await gallery.getByRole('button',{name:'PlocekPrime',exact:true}).click();
  await page.getByRole('button',{name:'Customize selected',exact:true}).click();
  const editor=page.getByRole('dialog');
  await expect(editor.getByRole('combobox',{name:'Starting look',exact:true})).toHaveValue('plocek-prime');
  await editor.getByRole('tab',{name:'Hair & ears',exact:true}).click();
  await expect(editor.getByRole('combobox',{name:'Special feature',exact:true})).toHaveValue('bucket-hat');
  await expect(editor.getByRole('combobox',{name:'Second special feature',exact:true})).toHaveValue('headset');
  await editor.getByRole('tab',{name:'Outfit & colors',exact:true}).click();
  await expect(editor.getByRole('combobox',{name:'Clothes',exact:true})).toHaveValue('track-jacket');
});

test('keeps gallery thumbnails and captions visible in a scrollable desktop grid', async ({page}) => {
  await page.setViewportSize({width:1280,height:720});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  const gallery = page.getByRole('group',{name:'Built-in avatars'});
  const scrollRoom = () => gallery.evaluate(element=>element.scrollHeight-element.clientHeight);

  for (const filter of ['all','animals']) {
    await page.getByLabel('Show avatars').selectOption(filter);
    const card = gallery.getByRole('button').first();
    const geometry = await card.evaluate(element=>{
      const cardBox = element.getBoundingClientRect();
      const picture = element.querySelector('canvas')!.getBoundingClientRect();
      const caption = element.querySelector('span')!.getBoundingClientRect();
      return {pictureHeight:picture.height,captionHeight:caption.height,covered:caption.bottom<=cardBox.bottom};
    });
    expect(geometry.pictureHeight).toBeGreaterThan(50);
    expect(geometry.captionHeight).toBeGreaterThan(18);
    expect(geometry.covered).toBe(true);
    expect(await scrollRoom()).toBeGreaterThan(0);
  }

  const lastAnimal = gallery.getByRole('button',{name:'Radar · Bat',exact:true});
  await lastAnimal.scrollIntoViewIfNeeded();
  expect(await gallery.evaluate(element=>element.scrollTop)).toBeGreaterThan(0);
  await expect(lastAnimal).toBeInViewport({ratio:.9});
  await lastAnimal.click();
  await expect(lastAnimal).toHaveAttribute('aria-pressed','true');
});

test('mixes animal anatomy with independently tracked facial parts and preserves the design', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await page.getByLabel('Show avatars').selectOption('animals');
  await page.getByRole('button',{name:'Rio · Parrot',exact:true}).click();
  await page.getByRole('button',{name:'Customize selected',exact:true}).click();
  const dialog = page.getByRole('dialog');
  const canvas = dialog.locator('#creator-canvas');
  const frame = () => canvas.evaluate(element=>(element as HTMLCanvasElement).toDataURL());
  const torso = () => canvas.evaluate(element=>{
    const paint = (element as HTMLCanvasElement).getContext('2d')!;
    const pixels = paint.getImageData(235,267,170,47).data;
    return pixels.reduce((hash,value)=>(Math.imul(hash,31)+value)|0,0);
  });

  const neutral = await frame();
  await dialog.getByRole('button',{name:'Talk',exact:true}).click();
  expect(await frame()).not.toBe(neutral);
  await dialog.getByRole('button',{name:'Rest',exact:true}).click();
  await dialog.getByLabel('Avatar name').fill('Woodland parrot');

  await dialog.getByRole('tab',{name:'Animal traits',exact:true}).click();
  await expect(dialog.getByRole('combobox',{name:'Coat texture',exact:true})).toHaveValue('feathers');
  await expect(dialog.getByRole('combobox',{name:'Wings',exact:true})).toHaveValue('bird');
  const parts = [
    ['Coat texture','short-fur'],['Coat markings','raccoon'],['Muzzle shape','feline'],
    ['Tail','ringed'],['Wings','bat'],['Paws','webbed'],
  ] as const;
  for (const [field,value] of parts) {
    const before = await frame();
    await dialog.getByRole('combobox',{name:field,exact:true}).selectOption(value);
    expect(await frame(),field).not.toBe(before);
  }
  await dialog.getByRole('tab',{name:'Hair & ears',exact:true}).click();
  await dialog.getByRole('combobox',{name:'Ear type',exact:true}).selectOption('rabbit');
  const rest = await frame();
  const restTorso = await torso();
  await dialog.getByRole('button',{name:'Turn',exact:true}).click();
  expect(await frame()).not.toBe(rest);
  expect(await torso()).toBe(restTorso);
  await dialog.getByRole('button',{name:'Save and use',exact:true}).click();
  const saved = page.getByRole('button',{name:'Woodland parrot',exact:true});
  await expect(saved).toHaveAttribute('aria-pressed','true');

  await page.reload();
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await expect(saved).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Edit selected avatar',exact:true}).click();
  expect(await frame()).toBe(rest);
  const downloaded = page.waitForEvent('download');
  await dialog.getByRole('button',{name:'Download design',exact:true}).click();
  const bundle = await readFile(await (await downloaded).path());
  expect(JSON.parse(bundle.toString())).toMatchObject({
    format:'mymio.facecast-avatar',version:2,
    design:{base:'rio',parts:{coat:'short-fur',markings:'raccoon',muzzle:'feline',tail:'ringed',wings:'bat',paws:'webbed',ear:'rabbit'}},
  });
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.locator('#avatar-file').setInputFiles({name:'woodland-parrot.facecast.json',mimeType:'application/json',buffer:bundle});
  await expect(page.getByRole('button',{name:'Woodland parrot (2)',exact:true})).toHaveAttribute('aria-pressed','true');
});

test('renders distinct pet companions and accepts a click on the mirrored preview', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  const animal = await openPetSettings(page);
  const frame = () => page.locator('#facecast-canvas').evaluate(element => (element as HTMLCanvasElement).toDataURL());
  let previous = await frame();
  const previews = new Set([previous]);
  for (const species of ['possum','rat','cat','dog']) {
    await animal.selectOption(species);
    await expect.poll(frame).not.toBe(previous);
    previous = await frame();
    previews.add(previous);
  }
  expect(previews.size).toBe(5);
  const position = await page.evaluate(() => window.eval(`
    (()=>{
      const size=settings.size/100;
      const layout=avatarPetLayout(avatarPetSelection(activeDesign,'stage'),size);
      const petX=layout.x-31*layout.direction*layout.scale;
      const petY=layout.y-43*layout.scale;
      const box=canvas.getBoundingClientRect();
      return {x:box.left+box.width*(.5-petX*size/1280),y:box.top+box.height*(.5+petY*size/720)};
    })()
  `) as {x:number,y:number});
  const before = await frame();
  await page.mouse.click(position.x,position.y);
  await expect(page.locator('#avatar-pet-status')).toHaveText('Dog reacted to your tap.');
  await expect.poll(frame).not.toBe(before);
});

test('a brief tracked pinch reacts on release and held hands cannot tap the pet', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await (await openPetSettings(page)).selectOption('rat');
  await page.getByLabel('React to tracked hands',{exact:true}).check();
  const result = await page.evaluate(() => window.eval(`
    (()=>{
      current={handTracker:{}};
      settings.trackHands=true;
      const size=settings.size/100;
      const layout=avatarPetLayout(avatarPetSelection(activeDesign,'stage'),size);
      const target={x:layout.x-31*layout.direction*layout.scale,y:layout.y-43*layout.scale};
      const hand={side:'right',x:0,y:.5,angle:0,openness:.7,pinch:.05,opacity:1,tracked:true,thumbRight:false,fingers:[.2,1,.25,.2,.25]};
      hands=[hand];
      const now=performance.now();
      const frame=(elapsed,pinch,tracked=true)=>{
        Object.assign(hand,{x:0,y:.5,pinch,tracked});
        const tip=facecastHandTip(hand,size);
        hand.x=(target.x-tip.x)/444;
        hand.y=.5+(target.y-tip.y)/546;
        updateAvatarPet(now+elapsed);
        return Boolean(avatarPetReaction);
      };
      return {
        before:frame(0,.05),held:frame(50,.83,false),found:frame(100,.05),
        pinched:frame(150,.83),released:frame(200,.05),
      };
    })()
  `) as {before:boolean,held:boolean,found:boolean,pinched:boolean,released:boolean});
  expect(result).toEqual({before:false,held:false,found:false,pinched:false,released:true});
});

test('a tracked hand drags the pet, drops it on release, and leaves it in place on tracking loss', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await (await openPetSettings(page)).selectOption('rat');
  const trace = await page.evaluate(() => window.eval(`
    (()=>{
      current={handTracker:{}};
      settings.trackHands=true;
      const size=settings.size/100, selected=avatarPetSelection(activeDesign,'stage');
      const initial=avatarPetLayout(selected,size);
      const target={x:initial.x-31*initial.direction*initial.scale,y:initial.y-43*initial.scale};
      const hand={side:'right',angle:0,openness:.7,opacity:1,thumbRight:false,fingers:[.2,1,.25,.2,.25]};
      hands=[hand];
      const now=performance.now();
      const frame=(elapsed,dx,dy,pinch,tracked=true)=>{
        Object.assign(hand,{x:0,y:.5,pinch,tracked});
        const tip=facecastHandTip(hand,size);
        hand.x=(target.x+dx-tip.x)/444;
        hand.y=.5+(target.y+dy-tip.y)/546;
        updateAvatarPet(now+elapsed);
        const {x,y}=avatarPetLayout(selected,size);
        return {x,y,reacted:Boolean(avatarPetReaction)};
      };
      const open=frame(0,0,0,.05), grabbed=frame(40,0,0,.85);
      const moved=frame(80,-160,-90,.85), released=frame(120,-160,-90,.05);
      frame(240,-160,-90,.05);
      const openMoved=frame(280,-235,-140,.05);
      const back=frame(320,-160,-90,.05);
      frame(360,-160,-90,.85);
      const movedAgain=frame(400,-220,-135,.85);
      const lost=frame(440,-300,-200,.85,false);
      const expired=frame(1120,-300,-200,.85,false);
      const returnedClosed=frame(1160,-300,-200,.85);
      return {open,grabbed,moved,released,openMoved,back,movedAgain,lost,expired,returnedClosed};
    })()
  `) as Record<string,{x:number,y:number,reacted:boolean}>);
  expect(trace.grabbed).toEqual(trace.open);
  expect(trace.moved.x).toBeLessThan(trace.open.x-90);
  expect(trace.moved.y).toBeLessThan(trace.open.y-50);
  expect(trace.moved.reacted).toBe(false);
  expect(trace.released).toEqual(trace.moved);
  expect(trace.openMoved).toEqual(trace.released);
  expect(trace.back).toEqual({...trace.released,reacted:true});
  expect(trace.movedAgain.x).toBeLessThan(trace.moved.x-30);
  expect(trace.lost).toEqual(trace.movedAgain);
  expect(trace.expired).toEqual(trace.lost);
  expect(trace.returnedClosed).toEqual(trace.expired);
});

test('a pinched pet crosses the avatar and can be picked up again over its torso', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await (await openPetSettings(page)).selectOption('rat');
  const trace = await page.evaluate(() => window.eval(`
    (()=>{
      current={handTracker:{}};
      settings.trackHands=true;
      const size=settings.size/100, selected=avatarPetSelection(activeDesign);
      const original=avatarPetLayout(selected,size);
      const hand={side:'right',x:0,y:.5,angle:0,openness:.7,pinch:.05,opacity:1,tracked:true,
        thumbRight:false,fingers:[.2,1,.25,.2,.25]};
      const tip=facecastHandTip(hand,size);
      const start={x:original.x-31*original.direction*original.scale-tip.x,y:original.y-43*original.scale-tip.y};
      const now=performance.now();
      hands=[hand];
      const frame=(elapsed,dx,dy,pinch,angle=0,tracked=true,observedAt=elapsed)=>{
        Object.assign(hand,{x:(start.x+dx)/444,y:.5+(start.y+dy)/546,pinch,angle,tracked,
          observedPinch:pinch,lastSeenAt:now+observedAt});
        updateAvatarPet(now+elapsed);
        return avatarPetLayout(selected,size).x;
      };
      frame(0,0,0,.05);
      frame(40,0,0,.85);
      const edge=frame(80,-270,-25,.85);
      const center=frame(120,-424,-25,.85,.55);
      frame(160,-430,-25,.23,.63);
      const resumed=frame(200,-456,-25,.85,.55);
      const missing=frame(240,-485,-25,.85,.55,false);
      const recovered=frame(365,-490,-25,.85,.55);
      hand.side='left';
      const relabeled=frame(385,-490,-25,.85,.55);
      const crossed=frame(405,-544,-25,.85,.55);
      frame(445,-544,-25,.05);
      frame(605,-544,-25,.05,0,true,445);
      const repeatStatus=document.getElementById('avatar-pet-status').textContent;
      frame(765,-544,-25,.05);
      const dropStatus=document.getElementById('avatar-pet-status').textContent;
      const dropped=frame(805,-616,-25,.05);
      frame(845,-544,-25,.05);
      frame(885,-544,-25,.85);
      const pickedUp=frame(925,-465,-25,.85);
      return {edge,center,resumed,missing,recovered,relabeled,crossed,repeatStatus,dropStatus,dropped,pickedUp};
    })()
  `) as {edge:number,center:number,resumed:number,missing:number,recovered:number,relabeled:number,crossed:number,
    repeatStatus:string,dropStatus:string,dropped:number,pickedUp:number});
  expect(trace.edge).toBeCloseTo(154,1);
  expect(trace.center).toBeCloseTo(0,1);
  expect(trace.resumed).toBeCloseTo(-32,1);
  expect(trace.missing).toBeCloseTo(trace.resumed,1);
  expect(trace.recovered).toBeCloseTo(-66,1);
  expect(trace.relabeled).toBeCloseTo(trace.recovered,1);
  expect(trace.crossed).toBeCloseTo(-120,1);
  expect(trace.repeatStatus).toBe('');
  expect(trace.dropStatus).toBe('Rat moved.');
  expect(trace.dropped).toBeCloseTo(trace.crossed,1);
  expect(trace.pickedUp).toBeCloseTo(-41,1);
});

test('pinch contact can lift a pet over the avatar when the index tip misses', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await (await openPetSettings(page)).selectOption('cat');
  const result = await page.evaluate(() => window.eval(`
    (()=>{
      current={handTracker:{}};
      settings.trackHands=true;
      const size=settings.size/100, selected=avatarPetSelection(activeDesign);
      avatarPetSettings.placement={...selected,x:0,y:205*size/360};
      const initial=avatarPetLayout(selected,size);
      // The pinch midpoint touches the visible ear while both index-tip poses miss.
      const palm={x:initial.x+2*initial.scale+23.747,y:initial.y-63*initial.scale+42.259};
      const hand={side:'right',angle:0,openness:.7,opacity:1,tracked:true,thumbRight:false,
        fingers:[.2,1,.25,.2,.25]};
      const now=performance.now();
      hands=[hand];
      function frame(elapsed,pinch,dy=0){
        Object.assign(hand,{x:palm.x/444,y:.5+(palm.y+dy)/546,pinch,observedPinch:pinch,lastSeenAt:now+elapsed});
        updateAvatarPet(now+elapsed);
        return avatarPetLayout(selected,size).y;
      }
      const open=frame(0,.05), closed=frame(50,.84), lifted=frame(100,.84,-75);
      return {open,closed,lifted};
    })()
  `) as {open:number,closed:number,lifted:number});
  expect(result.closed).toBeCloseTo(result.open,2);
  expect(result.lifted).toBeCloseTo(result.open-75,2);
});

test('a hand reacquired already pinching can lift the pet after a fresh confirmation', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await (await openPetSettings(page)).selectOption('cat');
  const result = await page.evaluate(() => window.eval(`
    (()=>{
      current={handTracker:{}};
      settings.trackHands=true;
      const size=settings.size/100, selected=avatarPetSelection(activeDesign);
      avatarPetSettings.placement={...selected,x:0,y:205*size/360};
      const initial=avatarPetLayout(selected,size);
      const hand={side:'right',x:0,y:.5,angle:0,openness:.7,pinch:.84,observedPinch:.84,
        opacity:1,thumbRight:false,fingers:[.2,1,.25,.2,.25]};
      const tip=facecastHandTip(hand,size);
      const palm={x:initial.x-31*initial.scale*initial.direction-tip.x,y:initial.y-43*initial.scale-tip.y};
      const now=performance.now();
      hands=[hand];
      function frame(elapsed,seen,tracked,dy=0){
        Object.assign(hand,{x:palm.x/444,y:.5+(palm.y+dy)/546,tracked,lastSeenAt:now+seen});
        updateAvatarPet(now+elapsed);
        return {gripped:Boolean(avatarPetDrag),y:avatarPetLayout(selected,size).y};
      }
      const missing=frame(0,0,false), reacquired=frame(45,45,true);
      const repeated=frame(225,45,true), confirmed=frame(265,265,true), lifted=frame(310,310,true,-70);
      return {missing,reacquired,repeated,confirmed,lifted};
    })()
  `) as Record<string,{gripped:boolean,y:number}>);
  expect(result.missing.gripped).toBe(false);
  expect(result.reacquired.gripped).toBe(false);
  expect(result.repeated.gripped).toBe(false);
  expect(result.confirmed.gripped).toBe(true);
  expect(result.lifted.y).toBeCloseTo(result.missing.y-70,2);
});

test('the visible tail remains draggable when the pet lies across the avatar', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await (await openPetSettings(page)).selectOption('cat');
  const initial = await page.evaluate(() => window.eval(`
    (()=>{
      const size=settings.size/100, selected=avatarPetSelection(activeDesign);
      avatarPetSettings.placement={...selected,x:0,y:205*size/360};
      draw();
      const layout=avatarPetLayout(selected,size);
      const box=canvas.getBoundingClientRect();
      const yAt=localY=>box.top+box.height*(.5+(layout.y+localY*layout.scale)*size/720);
      return {x:box.left+box.width*(.5-(layout.x+96*layout.direction*layout.scale)*size/1280),
        y:yAt(-48), emptyY:yAt(30), stageY:layout.y};
    })()
  `) as {x:number,y:number,emptyY:number,stageY:number});
  const currentY=()=>page.evaluate(() => window.eval('avatarPetLayout(avatarPetSelection(activeDesign), settings.size/100).y') as number);
  async function dragUp(y: number) {
    await page.mouse.move(initial.x,y);
    await page.mouse.down();
    await page.mouse.move(initial.x,y-68,{steps:6});
    await page.mouse.up();
  }
  await dragUp(initial.emptyY);
  expect(await currentY()).toBeCloseTo(initial.stageY,2);
  await dragUp(initial.y);
  expect(await currentY()).toBeLessThan(initial.stageY-65);
});

test('mouse drag follows the mirrored preview and saves the drop until reset', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await (await openPetSettings(page)).selectOption('cat');
  const petPoint=()=>page.evaluate(()=>window.eval(`
    (()=>{
      const size=settings.size/100;
      const {x,y,direction,scale}=avatarPetLayout(avatarPetSelection(activeDesign,'stage'),size);
      const box=canvas.getBoundingClientRect();
      return {x:box.left+box.width*(.5-(x-31*direction*scale)*size/1280),
        y:box.top+box.height*(.5+(y-43*scale)*size/720)};
    })()
  `) as {x:number,y:number});
  const start=await petPoint(), offset={x:115,y:-65};
  await page.mouse.move(start.x,start.y);
  await page.mouse.down();
  await page.mouse.move(start.x+offset.x,start.y+offset.y,{steps:8});
  await page.mouse.up();
  const dropped=await petPoint();
  expect(dropped.x).toBeCloseTo(start.x+offset.x,0);
  expect(dropped.y).toBeCloseTo(start.y+offset.y,0);
  expect(await page.evaluate(()=>window.eval('Boolean(avatarPetReaction)'))).toBe(false);
  await page.reload();
  const restored=await petPoint();
  expect(restored.x).toBeCloseTo(dropped.x,0);
  expect(restored.y).toBeCloseTo(dropped.y,0);
  await openPetSettings(page);
  await page.getByRole('button',{name:'Reset pet position',exact:true}).click();
  expect(await petPoint()).toEqual(start);
});

test('an interaction preview can hit or be dodged while keeping live health intact', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Interactions',exact:true}).click();
  const effect = page.getByRole('combobox',{name:'Preview effect',exact:true});
  const preview = page.getByRole('button',{name:'Play preview',exact:true});
  const state = () => page.evaluate(() => window.eval(`
    avatarInteractionActive && {hit:avatarInteractionActive.hit,health:avatarInteractionActive.demoHP,
      test:avatarInteractionActive.test,effect:avatarInteractionActive.effect}
  `));

  await effect.selectOption('tomato');
  await preview.click();
  await page.keyboard.press('d');
  await expect.poll(state).toMatchObject({effect:'tomato',hit:true,health:90,test:true});
  await expect.poll(state).toBeNull();

  await effect.selectOption('wheelchair');
  await preview.click();
  await page.getByRole('button',{name:'Duck',exact:true}).dispatchEvent('click');
  await expect.poll(() => page.evaluate(() => window.eval("avatarInteractionProps.find(prop=>prop.effect==='wheelchair')?.hit"))).toBe(false);
  expect(await page.evaluate(() => window.eval('avatarInteractionHealth()'))).toBe(100);
});

test('Facecast paints six distinct toy shots and keeps splash gun preview wetness private', async ({page}) => {
  const shots=['splashgun','foamdart','paintsplat','slimeball','paperplane','sockball'];
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.goto(`${facecast}?tab=interactions`);
  const effects=page.getByRole('combobox',{name:'Preview effect',exact:true});
  const options=await effects.locator('option').evaluateAll(nodes=>nodes.map(node=>(node as HTMLOptionElement).value));
  expect(options).toEqual(expect.arrayContaining(shots));

  const frames=await page.evaluate(items=>window.eval(`(() => {
    const surface=document.createElement('canvas');
    surface.width=1280;
    surface.height=720;
    const brush=surface.getContext('2d',{willReadFrequently:true});
    const output=[];
    for(const effect of ${JSON.stringify(items)}) {
      const started=performance.now();
      queueAvatarInteraction({id:'art-preview-'+effect,effect,source:'test'},started);
      const active=avatarInteractionActive;
      active.direction=1;
      brush.clearRect(0,0,1280,720);
      avatarEffectProp(brush,effect,640,262,1);
      const prop=brush.getImageData(530,152,220,220).data;
      let visible=0, signature=2166136261;
      for(let index=0;index<prop.length;index+=4){
        if(!prop[index+3])continue;
        visible++;
        signature=Math.imul(signature ^ index,16777619);
        for(let channel=0;channel<4;channel++)signature=Math.imul(signature ^ prop[index+channel],16777619);
      }
      brush.clearRect(0,0,1280,720);
      paintAvatarEffectThrow(brush,active,active.impactAt-avatarInteractionTimings.flight*.45,false);
      // Sample the throw itself below the text and warning line.
      const pixels=brush.getImageData(0,150,1280,260).data;
      const flightVisible=pixels.some((value,index)=>index%4===3 && value>0);
      output.push({effect,visible,signature,flightVisible});
      clearAvatarInteractions();
    }
    return output;
  })()`),shots) as Array<{effect:string;visible:number;signature:number;flightVisible:boolean}>;
  expect(frames.map(({effect})=>effect)).toEqual(shots);
  expect(frames.every(({visible,flightVisible})=>visible>100 && flightVisible)).toBe(true);
  expect(new Set(frames.map(({signature})=>signature)).size).toBe(shots.length);

  await effects.selectOption('splashgun');
  await page.getByRole('button',{name:'Play preview',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.eval(`({effect:avatarInteractionActive?.effect,
    hit:avatarInteractionActive?.hit,previewWet:Boolean(avatarInteractionLooks.preview.wet),
    liveWet:Boolean(avatarInteractionLooks.live.wet),liveHealth:avatarInteractionHealth()})`))).toEqual({
    effect:'splashgun',hit:true,previewWet:true,liveWet:false,liveHealth:100,
  });
  const impactPaint=await page.evaluate(()=>window.eval(`(() => {
    const surface=document.createElement('canvas');
    surface.width=1280;
    surface.height=720;
    const brush=surface.getContext('2d');
    const active=avatarInteractionActive;
    paintAvatarEffectThrow(brush,active,active.impactAt+120,false);
    return brush.getImageData(520,170,240,200).data.some((value,index)=>index%4===3 && value>0);
  })()`));
  expect(impactPaint).toBe(true);
  expect(errors).toEqual([]);
});

test('landed props outlast hits and resets while damage appears on the avatar', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  const result = await page.evaluate(() => window.eval(`(() => {
    let now=performance.now();
    const trigger=(effect,id=effect,source='donation')=>{
      queueAvatarInteraction({id,effect,source},now);
      const active=avatarInteractionActive;
      if (Number.isFinite(active.impactAt)) advanceAvatarInteractions(active.impactAt);
      now=active.ends+1;
      advanceAvatarInteractions(now);
      return active;
    };
    const surface=document.createElement('canvas');
    surface.width=1280; surface.height=720;
    const brush=surface.getContext('2d',{willReadFrequently:true});
    const cheek=()=>{
      brush.clearRect(0,0,1280,720);
      paintAvatar(brush,'milo',neutralPose,1,false,'stage',now);
      const side=avatarInteractionDamage(now).side;
      return Array.from(brush.getImageData(side===-1?491:719,326,70,64).data);
    };
    const healthy=cheek();
    const tomato=trigger('tomato');
    const marked=cheek();
    trigger('shield','preview-shield','test');
    const wheelchair=trigger('wheelchair');
    trigger('shield','live-shield');
    const blocked=trigger('wheelchair','protected-throw');
    const snowball=trigger('snowball');
    const damage=avatarInteractionDamage(now).severity;
    const residues=()=>avatarInteractionProps.map(prop=>[prop.effect,prop.hit]);
    const afterHits=residues();
    clearAvatarInteractions();
    const reset=residues();
    const restored=cheek();
    brush.clearRect(0,0,1280,720);
    paintSettledAvatarInteractions(brush,now);
    const drawChecks=avatarInteractionProps.map(({x,y})=>brush.getImageData(x-35,y-35,70,70).data.some((value,index)=>index%4===3 && value>0));
    const tomatoExpiry=tomato.impactAt+60000;
    advanceAvatarInteractions(tomatoExpiry-1);
    const beforeTomatoExpiry=residues();
    const wake=avatarInteractionWakeTime()-tomatoExpiry;
    advanceAvatarInteractions(tomatoExpiry);
    const atTomatoExpiry=residues();
    const wheelchairExpiry=wheelchair.impactAt+180000;
    advanceAvatarInteractions(wheelchairExpiry-1);
    const beforeWheelchairExpiry=residues();
    advanceAvatarInteractions(wheelchairExpiry);
    const atWheelchairExpiry=residues();
    advanceAvatarInteractions(blocked.impactAt+180000);
    const changedPixels=(pixels)=>pixels.filter((value,index)=>Math.abs(value-healthy[index])>8).length;
    return {afterHits,reset,wake,drawChecks,beforeTomatoExpiry,atTomatoExpiry,beforeWheelchairExpiry,atWheelchairExpiry,
      afterFinalExpiry:residues(), damage, blocked:blocked.blocked, snowball:snowball.hit,
      markPainted:changedPixels(marked)>300, markCleared:changedPixels(restored)<30};
  })()`));
  const landed = [['tomato',true],['wheelchair',true],['wheelchair',false]];
  expect(result).toEqual({
    afterHits:landed, reset:landed, wake:0, drawChecks:[true,true,true], beforeTomatoExpiry:landed,
    atTomatoExpiry:landed.slice(1), beforeWheelchairExpiry:landed.slice(1), atWheelchairExpiry:landed.slice(2),
    afterFinalExpiry:[], damage:.43, blocked:true, snowball:true, markPainted:true, markCleared:true,
  });
});

test('Facecast previews accessories and remembers the choice to require hands for water', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(`${facecast}?tab=interactions`);
  const preview=page.getByRole('button',{name:'Play preview',exact:true});
  const effect=page.getByRole('combobox',{name:'Preview effect',exact:true});
  const equipped=()=>page.evaluate(()=>window.eval('Object.keys(avatarInteractionAccessories(performance.now()))'));
  await effect.selectOption('glasses');
  await preview.click();
  await expect.poll(equipped).toEqual(['glasses']);
  await effect.selectOption('headphones');
  await preview.click();
  await expect.poll(equipped).toEqual(['glasses','headphones']);
  await page.getByRole('button',{name:'Remove accessories',exact:true}).click();
  await expect.poll(equipped).toEqual([]);
  await page.getByText('Water controls',{exact:true}).click();
  await page.getByLabel('How to hold the bottle').selectOption('tracked');
  await page.reload();
  await page.getByText('Water controls',{exact:true}).click();
  await expect(page.getByLabel('How to hold the bottle')).toHaveValue('tracked');
  await effect.selectOption('water');
  await preview.click();
  await expect(page.locator('#interaction-preview-status')).toHaveText('Start the camera and enable Track hands to use this mode.');
  expect(await page.evaluate(()=>window.eval('avatarInteractionWetness(performance.now())'))).toBeNull();
});

test('water sips on aim, splashes on a miss, and requires a real pinch in tracked mode', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  const result=await page.evaluate(()=>window.eval(`(() => {
    let now=performance.now();
    const trigger=id=>{
      queueAvatarInteraction({id,effect:'water',source:'donation'},now);
      return avatarInteractionActive.water;
    };
    const first=trigger('sip');
    advanceAvatarInteractions(first.pourAt);
    advanceAvatarInteractions(first.resolveAt);
    const stayedDry=avatarInteractionWetness(first.resolveAt)===null;
    now=first.ends+1;
    advanceAvatarInteractions(now);
    const second=trigger('spill');
    advanceAvatarInteractions(second.pourAt);
    requestAvatarDuck(second.pourAt+20);
    advanceAvatarInteractions(second.resolveAt);
    const wet=avatarInteractionWetness(second.resolveAt)?.strength;
    now=second.resolveAt+12000;
    advanceAvatarInteractions(now);
    const dried=avatarInteractionWetness(now)===null;
    settings.waterHands='tracked'; settings.trackHands=true;
    current={handTracker:{}};
    const third=trigger('tracked drink');
    const setHand=(point,pinch,time)=>{
      const size=settings.size/100;
      hands=[{side:'left',x:(point.x-640)/(size*444),y:.5+(point.y-360)/(size*546),
        tracked:true,opacity:1,pinch,lastSeenAt:time,angle:0}];
      advanceAvatarInteractions(time);
    };
    setHand(third.station,0,now+200);
    const waitsForPinch=!third.grip && !Number.isFinite(third.pourAt);
    setHand(third.station,.9,now+240);
    const grip=Boolean(third.grip && third.guide && !Number.isFinite(third.pourAt));
    const guide=third.guide;
    setHand(guide,.9,now+540);
    const pouring=third.pouring;
    setHand(guide,.9,third.resolveAt);
    now=third.ends+1;
    advanceAvatarInteractions(now);
    const fourth=trigger('dropped bottle');
    setHand(fourth.station,.9,now+200);
    const nextGuide=fourth.guide;
    setHand(nextGuide,.9,now+450);
    setHand(nextGuide,0,now+520);
    advanceAvatarInteractions(fourth.resolveAt);
    const releasedAndSplashed=fourth.released && fourth.hit===false && avatarInteractionWetness(fourth.resolveAt)?.strength===1;
    current=null; hands=[];
    return {hit:first.hit,stayedDry,miss:second.hit===false,wet,dried,waitsForPinch,grip,pouring,trackedHit:third.hit,releasedAndSplashed};
  })()`));
  expect(result).toEqual({hit:true,stayedDry:true,miss:true,wet:1,dried:true,waitsForPinch:true,grip:true,pouring:true,trackedHit:true,releasedAndSplashed:true});
});

test('the grouped preview menu offers a playable, harmless beach ball catch', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(`${facecast}?tab=interactions`);
  const effects=page.getByRole('combobox',{name:'Preview effect',exact:true});
  expect(await effects.locator('optgroup').evaluateAll(groups=>groups.map(group=>group.getAttribute('label'))))
    .toEqual(['Throws and catch','Toy shots','Christmas','Christmas After Dark','Accessories','Outfits','Care and pets','Reactions']);
  await expect(effects.locator('optgroup[label="Christmas"] option')).toHaveText(['Snowball','Candy cane','Open a gift']);
  for (const effect of ['beachball','crown','partyhat','mustache','towel','pettreat','applause','rainbow','fireworks'])
    await expect(effects.locator(`option[value="${effect}"]`)).toHaveCount(1);
  await effects.selectOption('beachball');
  await page.getByRole('button',{name:'Play preview',exact:true}).click();
  const catchButton=page.getByRole('button',{name:'Catch ball',exact:true});
  await expect(catchButton).toBeVisible();
  await catchButton.click();
  await expect(page.locator('#interaction-preview-status')).toHaveText('Beach ball caught.');
  await expect(catchButton).toBeHidden();
  expect(await page.evaluate(()=>window.eval('avatarInteractionHealth()'))).toBe(100);
});

test('costumes respect preview isolation and timed gestures catch, dry, and feed the pet', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  const outcomes=await page.evaluate(()=>window.eval(`(() => {
    let now=performance.now();
    const play=(effect,source='donation')=>{
      queueAvatarInteraction({id:effect+now,effect,source},now);
      return avatarInteractionActive;
    };
    const through=active=>{ now=active.ends+1; advanceAvatarInteractions(now); };
    through(play('crown'));
    const previewHat=play('partyhat','test');
    const previewLook=Object.keys(avatarInteractionAccessories(now));
    through(previewHat);
    now=previewHat.started+7001;
    advanceAvatarInteractions(now);
    const restoredLook=Object.keys(avatarInteractionAccessories(now));
    through(play('partyhat'));
    through(play('mustache'));
    const liveLook=Object.keys(avatarInteractionAccessories(now));
    avatarInteractionLooks.live.wet={started:now,until:now+12000};
    const previewTowel=play('towel','test');
    const previewWipe=previewTowel.cueAt;
    advanceAvatarInteractions(previewWipe);
    const stillWet=Boolean(avatarInteractionWetness(previewWipe));
    through(previewTowel);
    const towel=play('towel');
    const wasWet=Boolean(avatarInteractionWetness(towel.cueAt-1));
    advanceAvatarInteractions(towel.cueAt);
    const dry=avatarInteractionWetness(now)===null;
    through(towel);
    avatarPetSettings.animal='rat';
    const treat=play('pettreat');
    advanceAvatarInteractions(treat.cueAt);
    const petReacted=avatarPetReaction?.species==='rat' && treat.cueLabel==='Treat delivered';
    through(treat);
    const first=play('beachball');
    const earlyPress=catchAvatarBeachBall(first.ball.opens-1);
    advanceAvatarInteractions(first.ball.deadline);
    const missed=first.ball.outcome;
    through(first);
    const second=play('beachball');
    const aim=second.ball.target,size=settings.size/100;
    settings.trackHands=true;
    current={handTracker:{}};
    hands=[{side:'left',x:(aim.x-640)/(size*444),y:.5+(aim.y-360)/(size*546),
      tracked:true,opacity:1,openness:.9,lastSeenAt:second.ball.opens,angle:0}];
    advanceAvatarInteractions(second.ball.opens);
    current=null; hands=[];
    return {previewLook,restoredLook,liveLook,stillWet,wasWet,dry,petReacted,earlyPress,missed,trackedCatch:second.ball.outcome};
  })()`));
  expect(outcomes).toEqual({previewLook:['partyhat'],restoredLook:['crown'],liveLook:['partyhat','mustache'],
    stillWet:true,wasWet:true,dry:true,petReacted:true,earlyPress:false,missed:'missed',trackedCatch:'caught'});
});

test('Facecast wardrobe offers all six outfits, manual wear, and movement-only actions', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(`${facecast}?tab=interactions`);
  await page.getByText('Wardrobe',{exact:true}).click();
  const outfits=page.getByLabel('Choose an outfit',{exact:true});
  expect(await outfits.locator('option').evaluateAll(options=>options.map(option=>option.getAttribute('value'))))
    .toEqual(['trucker','maid','rockstar','business','nerd','dinosaur']);
  await outfits.selectOption('trucker');
  await page.getByRole('button',{name:'Wear outfit',exact:true}).click();
  const status=page.locator('#interaction-outfit-status');
  await expect(status).toHaveText('Trucker outfit on until you take it off.');
  const horn=page.getByRole('button',{name:'Pull horn',exact:true});
  await horn.click();
  await expect(status).toHaveText('Honk!');
  await page.getByLabel('Require movement for outfit actions',{exact:true}).check();
  await horn.click();
  await expect(status).toHaveText('Start the camera and enable Track hands to use this action.');
  await page.reload();
  await page.getByText('Wardrobe',{exact:true}).click();
  await expect(outfits).toHaveValue('trucker');
  await expect(page.getByLabel('Require movement for outfit actions',{exact:true})).toBeChecked();
  await page.getByRole('button',{name:'Take off outfit',exact:true}).click();
  await expect(horn).toBeHidden();
});

test('a timed maid redemption cleans with a tracked wipe and restores the manual outfit on expiry', async ({page}) => {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  const result=await page.evaluate(()=>window.eval(`(() => {
    const now=performance.now();
    applyFacecastWardrobeChoice('business',now);
    queueAvatarInteraction({id:'queued maid',effect:'maid',source:'channel_points',duration_seconds:10},now+10);
    const worn=facecastOutfitAt(now+10);
    const props=['tomato','tomato','wheelchair'].map((effect,index)=>({effect,test:index===1,x:360,y:612,
      expiresAt:now+20000,settled:true}));
    avatarInteractionProps.push(...props);
    avatarInteractionLooks.live.wet={started:now,until:now+12000};
    avatarInteractionLooks.preview.wet={started:now,until:now+12000};
    current={handTracker:{}};
    settings.trackHands=true;
    settings.outfitTracking=true;
    requestFacecastOutfitAction(now+20);
    const action=facecastWardrobeAction;
    const move=(point,pinch,time)=>{
      const scale=settings.size/100;
      hands=[{side:'left',x:(point.x-640)/(scale*444),y:.5+(point.y-360)/(scale*546),
        tracked:true,opacity:1,pinch,lastSeenAt:time,angle:0}];
      advanceFacecastWardrobe(time);
    };
    move(action.targets[0],.9,now+50);
    move(action.targets[1],0,now+100);
    const stoppedOnRelease=action.next===0 && action.label===null;
    move(action.targets[0],.9,now+150);
    move(action.targets[1],.9,now+220);
    const residues=avatarInteractionProps.map(prop=>[prop.effect,prop.test]);
    const dry=avatarInteractionLooks.live.wet===null && Boolean(avatarInteractionLooks.preview.wet);
    advanceAvatarInteractions(worn.until-1);
    const before=facecastOutfitAt(worn.until-1)?.id;
    advanceAvatarInteractions(worn.until);
    const after=facecastOutfitAt(worn.until)?.id;
    current=null; hands=[];
    return {duration:worn.until-worn.started,stoppedOnRelease,residues,dry,before,after,result:action.label};
  })()`));
  expect(result).toEqual({duration:10000,stoppedOnRelease:true,residues:[['tomato',true],['wheelchair',false]],
    dry:true,before:'maid',after:'business',result:'Tomatoes cleared and water dried'});
});

test('saved donation and Twitch mappings receive viewer effects on a transparent source', async ({page}) => {
  const localFacecast = 'http://127.0.0.1:8765/live/facecast/index.html';
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.route(url=>url.origin===new URL(localFacecast).origin&&url.pathname===new URL(localFacecast).pathname,
    route=>route.fulfill({path:resolve(__dirname,'../../live/public/facecast/index.html'),contentType:'text/html; charset=utf-8'}));
  let settings = {enabled:false,donation_enabled:false,donation_min_amount:0,twitch_rewards:{} as Record<string,string>,cooldown_seconds:3};
  const saves:{settings:typeof settings;header:string|undefined}[] = [];
  await page.route('**/api/avatar-interactions/settings', async route=>{
    if(route.request().method()==='PUT'){
      settings=route.request().postDataJSON();
      saves.push({settings,header:route.request().headers()['x-mymio-launchpad']});
    }
    await route.fulfill({json:settings});
  });
  const sockets:WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws\/events(?:\?|$)/,socket=>{
    sockets.push(socket);
    socket.send(JSON.stringify({type:'connected',version:2}));
  });
  await page.addInitScript(() => {
    const drawn = new Set<string>();
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      drawn.add(args[0]);
      return fill.apply(this,args);
    };
    Object.defineProperty(window,'facecastInteractionText',{value:drawn});
  });
  await page.goto(localFacecast);
  await page.getByRole('tab',{name:'Interactions',exact:true}).click();
  await expect(page.locator('#interaction-live-options')).toHaveAttribute('open','');
  await page.getByLabel('Enable viewer interactions',{exact:true}).check();
  await page.getByLabel('Donation tags',{exact:true}).check();
  await page.getByLabel('Minimum donation amount',{exact:true}).fill('5');
  await page.getByText('Twitch channel points',{exact:true}).click();
  await page.getByRole('button',{name:'Add reward mapping',exact:true}).click();
  await page.getByLabel('Twitch reward ID',{exact:true}).fill('viewer-note-reward');
  await page.locator('#interaction-reward-rows').getByRole('combobox',{name:'Effect',exact:true}).selectOption('note');
  await page.getByRole('button',{name:'Save viewer inputs',exact:true}).click();
  await expect.poll(()=>saves.at(-1)).toMatchObject({header:'1',settings:{
    enabled:true,donation_enabled:true,donation_min_amount:5,twitch_rewards:{'viewer-note-reward':'note'},
  }});
  await expect.poll(()=>sockets.length).toBeGreaterThan(0);
  sockets.at(-1)!.send(JSON.stringify({type:'avatar_interaction',interaction:{id:'live-bottle',effect:'bottle',source:'donation',text:''}}));
  await expect.poll(()=>page.evaluate(()=>window.eval('avatarInteractionHealth()'))).toBe(85);

  await page.getByText('Use over your real camera in OBS',{exact:true}).click();
  const effectsView = await page.getByRole('link',{name:'Open effects view',exact:true}).getAttribute('href');
  expect(effectsView).toBeTruthy();
  const connected = sockets.length;
  await page.goto(effectsView!);
  await expect(page.getByRole('heading',{name:'Facecast',exact:true})).toBeHidden();
  const hasArtwork = () => page.locator('#facecast-canvas').evaluate(element=>{
    const canvas=element as HTMLCanvasElement;
    const pixels=canvas.getContext('2d')!.getImageData(0,0,canvas.width,canvas.height).data;
    return pixels.some((value,index)=>index%4===3&&value!==0);
  });
  expect(await hasArtwork()).toBe(false);
  await expect.poll(()=>sockets.length).toBeGreaterThan(connected);
  sockets.at(-1)!.send(JSON.stringify({type:'avatar_interaction',interaction:{id:'reward-note',effect:'note',source:'channel_points',text:'ŻÓŁĆ'}}));
  await expect.poll(()=>page.evaluate(()=>Reflect.get(window,'facecastInteractionText').has('ŻÓŁĆ'))).toBe(true);
  expect(await hasArtwork()).toBe(true);
  expect(await page.evaluate(()=>window.eval('avatarInteractionHealth()'))).toBe(100);
});
