import {expect,test,type BrowserContext,type Page,type WebSocketRoute} from '@playwright/test';
import {resolve} from 'node:path';

const facecast='http://127.0.0.1:8765/live/facecast/index.html';
const publicFiles=resolve(__dirname,'../../live/public/facecast');
const avatarTabs=['Tracking','Avatar','Companion','Interactions','Christmas pack','Output'];
const cameraTabs=['Tracking','Interactions','Christmas pack','OBS output'];

type Inputs={
  enabled:boolean;
  donation_enabled:boolean;
  donation_min_amount:number;
  twitch_rewards:Record<string,string>;
  cooldown_seconds:number;
  outfit_seconds:number;
};
const defaultInputs:Inputs={
  enabled:false,donation_enabled:false,donation_min_amount:0,twitch_rewards:{},cooldown_seconds:3,outfit_seconds:60,
};

async function serveFacecast(context:BrowserContext,initial:Inputs=defaultInputs){
  const updates:Inputs[]=[];
  let inputs=initial;
  const origin=new URL(facecast).origin;
  await context.route(url=>url.origin===origin&&url.pathname.startsWith('/api/'),
    route=>route.fulfill({status:404,json:{detail:'This test only uses mocked Facecast endpoints.'}}));
  for(const filename of ['index.html','snow.js']){
    const endpoint=new URL(filename,facecast);
    await context.route(url=>url.origin===endpoint.origin&&url.pathname===endpoint.pathname,
      route=>route.fulfill({path:resolve(publicFiles,filename)}));
  }
  await context.route('**/api/avatar-interactions/settings',route=>{
    if(route.request().method()==='PUT'){
      inputs=route.request().postDataJSON() as Inputs;
      updates.push(inputs);
    }
    return route.fulfill({json:inputs});
  });
  await context.route('**/api/facecast/output',route=>route.fulfill({json:{output:null}}));
  await context.routeWebSocket(/\/ws\/events(?:\?|$)/,socket=>
    socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:inputs.enabled})));
  await context.routeWebSocket(/\/ws\/facecast\/tracking\?role=output$/,socket=>
    socket.send(JSON.stringify({type:'tracking_status',active:false})));
  return updates;
}

function canvasHasPixels(page:Page){
  return page.locator('#facecast-canvas').evaluate(element=>{
    const canvas=element as HTMLCanvasElement;
    const pixels=canvas.getContext('2d')!.getImageData(0,0,canvas.width,canvas.height).data;
    return pixels.some((value,index)=>index%4===3&&value>0);
  });
}

function tabs(page:Page){
  return page.locator('.tablist').getByRole('tab');
}

test('camera effects have their own preview and keyboard tabs without replacing the saved avatar',async({page})=>{
  await serveFacecast(page.context());
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await expect(page.locator('body')).toHaveAttribute('data-facecast-workspace','avatar');
  await expect(page.locator('#workspace-avatar')).toHaveAttribute('aria-pressed','true');
  await expect(tabs(page)).toHaveCount(avatarTabs.length);
  for(const name of avatarTabs) await expect(page.getByRole('tab',{name,exact:true})).toBeVisible();
  await expect(page.getByRole('tab',{name:'Tracking',exact:true})).toHaveAttribute('aria-selected','true');
  await expect.poll(()=>canvasHasPixels(page)).toBe(true);
  await page.locator('#mode').selectOption('mic');
  await expect(page.getByRole('button',{name:'Start microphone',exact:true})).toBeVisible();

  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await page.getByRole('button',{name:'Create avatar',exact:true}).click();
  const creator=page.getByRole('dialog');
  await creator.getByLabel('Avatar name',{exact:true}).fill('Journey avatar');
  await creator.getByRole('button',{name:'Save and use',exact:true}).click();
  const saved=page.getByRole('button',{name:'Journey avatar',exact:true});
  await expect(saved).toHaveAttribute('aria-pressed','true');
  await page.getByRole('tab',{name:'Christmas pack',exact:true}).click();
  await page.locator('#snow').selectOption('snowfall');
  await page.locator('#snowWind').selectOption('calm');
  await page.getByRole('tab',{name:'Output',exact:true}).click();
  await page.locator('#background').selectOption('solid');

  await page.locator('#workspace-effects').click();
  await expect(page.locator('body')).toHaveAttribute('data-facecast-workspace','effects');
  await expect(page.locator('#workspace-effects')).toHaveAttribute('aria-pressed','true');
  await expect(tabs(page)).toHaveCount(cameraTabs.length);
  for(const name of cameraTabs) await expect(page.getByRole('tab',{name,exact:true})).toBeVisible();
  await expect(page.getByRole('tab',{name:'Interactions',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.locator('#preview-title')).toContainText(/effects preview/i);
  await expect(page.locator('#interaction-wardrobe')).toBeHidden();
  await expect.poll(()=>canvasHasPixels(page)).toBe(false);
  await page.getByRole('tab',{name:'Tracking',exact:true}).click();
  await expect(page.getByRole('button',{name:'Start camera',exact:true})).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab',{name:'Interactions',exact:true})).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('tab',{name:'OBS output',exact:true})).toBeFocused();

  for(const viewport of [{width:1280,height:800},{width:1512,height:982}]){
    await page.setViewportSize(viewport);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    const preview=await page.locator('#preview-region').boundingBox();
    expect(preview?.width).toBeGreaterThan(300);
  }
  await page.getByRole('tab',{name:'Christmas pack',exact:true}).click();
  await expect(page.locator('#christmas-elf')).toBeHidden();
  await expect(page.locator('#christmas-preview-gift')).toBeVisible();
  await expect(page.locator('#snow')).toBeHidden();
  await page.locator('#effectsSnow').selectOption('blizzard');
  await page.locator('#effectsSnowWind').selectOption('gusts');
  const snowUrl=new URL(await page.locator('#snow-obs-url').inputValue());
  expect(Object.fromEntries(snowUrl.searchParams)).toEqual({density:'blizzard',wind:'gusts'});

  await page.locator('#workspace-avatar').click();
  await expect(page.getByRole('tab',{name:'Output',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.locator('#background')).toHaveValue('solid');
  await page.getByRole('tab',{name:'Christmas pack',exact:true}).click();
  await expect(page.locator('#snow')).toHaveValue('snowfall');
  await expect(page.locator('#snowWind')).toHaveValue('calm');
  await page.getByRole('tab',{name:'Avatar',exact:true}).click();
  await expect(saved).toHaveAttribute('aria-pressed','true');
  await expect.poll(()=>canvasHasPixels(page)).toBe(true);
  await page.getByRole('tab',{name:'Tracking',exact:true}).click();
  await expect(page.locator('#mode')).toHaveValue('mic');
});

test('camera previews filter avatar effects but keep shared viewer mappings when saving',async({page})=>{
  const original={
    ...defaultInputs,enabled:true,donation_enabled:true,twitch_rewards:{'watch-hat':'glasses','winter-throw':'snowball'},
  };
  const updates=await serveFacecast(page.context(),original);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast+'?workspace=effects');
  await expect(page.getByRole('tab',{name:'Interactions',exact:true})).toHaveAttribute('aria-selected','true');
  const effect=page.locator('#interaction-demo-effect');
  for(const id of ['glasses','trucker'])
    await expect(effect.locator(`option[value="${id}"]:not([hidden]):not(:disabled)`)).toHaveCount(0);
  await expect(effect.locator('option[value="eggnog"]')).toBeAttached();
  await expect.poll(()=>canvasHasPixels(page)).toBe(false);
  await effect.selectOption('eggnog');
  await page.locator('#interaction-demo').click();
  await expect(page.locator('#interaction-preview-status')).toContainText('Private preview queued');
  await expect.poll(()=>canvasHasPixels(page)).toBe(true);
  expect(updates).toEqual([]);

  const inputs=page.locator('#interaction-live-options');
  await expect(inputs).toHaveJSProperty('open',false);
  await inputs.locator('summary').first().click();
  await page.locator('#interaction-cooldown').fill('5');
  await page.locator('#interaction-save').click();
  await expect(page.locator('#interaction-live-status')).toHaveText('Viewer inputs saved.');
  expect(updates).toEqual([{...original,cooldown_seconds:5}]);

  await page.goto(facecast+'?tab=interactions');
  await expect(page.locator('body')).toHaveAttribute('data-facecast-workspace','avatar');
  await expect(page.locator('#interaction-wardrobe')).toBeVisible();
  await expect(effect.locator('option[value="trucker"]')).toBeAttached();
});

test('camera OBS output copies the legacy transparent source and keeps controls out of capture',async({page,browser})=>{
  await serveFacecast(page.context());
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,'clipboard',{
      value:{writeText:async (text:string)=>{Reflect.set(window,'copiedEffectsUrl',text);}},
    });
  });
  await page.goto(facecast+'?workspace=effects&tab=effects-output');
  await expect(page.getByRole('tab',{name:'OBS output',exact:true})).toHaveAttribute('aria-selected','true');
  const link=facecast+'?view=interactions';
  await expect(page.locator('#interaction-obs-url')).toHaveValue(link);
  await expect(page.locator('#open-interaction-output')).toHaveAttribute('href',link);
  await page.locator('#copy-interaction-url').click();
  await expect(page.locator('#effects-output-status')).toContainText(/copied/i);
  expect(await page.evaluate(()=>Reflect.get(window,'copiedEffectsUrl'))).toBe(link);
  await page.locator('#capture').click();
  await expect(page.locator('body')).toHaveClass(/\bis-output\b/);
  await expect.poll(()=>canvasHasPixels(page)).toBe(false);
  await page.keyboard.press('Escape');
  await expect(page.locator('#workspace-effects')).toHaveAttribute('aria-pressed','true');
  await expect(page.getByRole('tab',{name:'OBS output',exact:true})).toHaveAttribute('aria-selected','true');

  const obs=await browser.newContext({reducedMotion:'reduce'});
  try{
    await serveFacecast(obs);
    let signal:WebSocketRoute|undefined;
    await obs.routeWebSocket(/\/ws\/events(?:\?|$)/,socket=>{
      signal=socket;
      socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:false}));
    });
    await page.route('**/api/avatar-interactions/obs-preview',route=>{
      const preview=route.request().postDataJSON();
      expect(preview).toEqual({effect:'gift',text:''});
      signal?.send(JSON.stringify({type:'avatar_interaction_preview',
        interaction:{id:'camera-gift',...preview,source:'test'}}));
      return route.fulfill({json:{sent:true}});
    });
    const source=await obs.newPage();
    await source.goto(link);
    await expect.poll(()=>Boolean(signal)).toBe(true);
    await expect(source.locator('body')).toHaveClass(/\bis-output\b/);
    await expect(source.locator('body')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
    await expect(source.locator('#workspace-effects')).toBeHidden();
    await expect(source.locator('#effects-output')).toBeHidden();
    await expect.poll(()=>canvasHasPixels(source)).toBe(false);
    await page.getByRole('tab',{name:'Interactions',exact:true}).click();
    await page.locator('#interaction-demo-effect').selectOption('gift');
    await page.locator('#interaction-obs-preview').click();
    await expect(page.locator('#interaction-preview-status')).toContainText('Preview sent');
    await expect.poll(()=>canvasHasPixels(source)).toBe(true);
  } finally {await obs.close();}
});
