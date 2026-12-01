import {expect,test,type BrowserContext,type Page,type WebSocketRoute} from '@playwright/test';
import {resolve} from 'node:path';

const facecast = 'http://127.0.0.1:8765/live/facecast/index.html';
const snowSource = new URL('snow.html',facecast);
const publicFiles = resolve(__dirname,'../../live/public/facecast');
type PublishedOutput = {output:Record<string,unknown>|null};
const viewerInputsOff = {
  enabled:false,donation_enabled:false,donation_min_amount:0,twitch_rewards:{},cooldown_seconds:3,outfit_seconds:60,
};
const seasonalEffects = {
  christmas:['snowball','candy-cane','gift'],
  afterdark:['eggnog','snowball-barrage','coal','belsnickel-verdict'],
};
const supportedEffects = [
  ...Object.values(seasonalEffects).flat(),
  'tomato','chair','wheelchair','bottle','banana','splashgun','foamdart','paintsplat','slimeball','paperplane','sockball',
  'note','confetti','heart','bubble','spotlight','boop','shield','glasses','headphones','water','beachball',
  'crown','partyhat','mustache','towel','pettreat','applause','rainbow','fireworks','trucker','maid','rockstar',
  'business','nerd','dinosaur',
].join(',');

async function serveFacecast(context:BrowserContext,published:PublishedOutput = {output:null}) {
  for (const filename of ['index.html','snow.html','snow.js']) {
    const asset = new URL(filename,facecast);
    await context.route(url => url.origin===asset.origin && url.pathname===asset.pathname,
      route => route.fulfill({path:resolve(publicFiles,filename)}));
  }
  await context.route('**/api/facecast/output',route => {
    if (route.request().method()==='PUT') published.output=route.request().postDataJSON().output;
    return route.fulfill({json:published});
  });
  await context.route('**/api/avatar-interactions/settings',route => route.fulfill({
    json:viewerInputsOff,headers:{'X-Mymio-Facecast-Effects':supportedEffects},
  }));
  await context.routeWebSocket(/\/ws\/events(?:\?|$)/,socket =>
    socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:false})));
  await context.routeWebSocket(/\/ws\/facecast\/tracking\?role=output$/,socket =>
    socket.send(JSON.stringify({type:'tracking_status',active:false})));
}

function frame(page:Page,id='#facecast-canvas') {
  return page.locator(id).evaluate(element => (element as HTMLCanvasElement).toDataURL());
}

function cornerHasSnow(page:Page,id:string) {
  return page.locator(id).evaluate(element => {
    const canvas=element as HTMLCanvasElement;
    const corner=canvas.getContext('2d')!.getImageData(0,0,Math.floor(canvas.width/4),Math.floor(canvas.height/3)).data;
    return corner.some((value,index) => index%4===3 && value>0);
  });
}

test('Christmas pack applies live snow and gives OBS a transparent snow-only source',async ({page,browser}) => {
  await serveFacecast(page.context());
  await page.addInitScript(() => {
    Object.defineProperty(navigator,'clipboard',{
      value:{writeText:async (text:string) => { Reflect.set(window,'copiedSnowUrl',text); }},
    });
  });
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Christmas pack',exact:true}).click();
  const snow=page.locator('#snow');
  await expect(snow).toHaveValue('off');
  await expect.poll(() => cornerHasSnow(page,'#facecast-canvas')).toBe(false);
  await snow.selectOption('snowfall');
  await page.locator('#snowWind').selectOption('gusts');
  await expect.poll(() => cornerHasSnow(page,'#facecast-canvas')).toBe(true);

  await page.getByText('Snow over your camera or scene',{exact:true}).click();
  const url=new URL(await page.locator('#snow-obs-url').inputValue());
  expect(url.origin+url.pathname).toBe(snowSource.href);
  expect(Object.fromEntries(url.searchParams)).toEqual({density:'snowfall',wind:'gusts'});
  await page.getByRole('button',{name:'Copy snow URL',exact:true}).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window,'copiedSnowUrl'))).toBe(url.href);
  const obs=await browser.newContext({viewport:{width:1280,height:720}});
  try {
    await serveFacecast(obs);
    const source=await obs.newPage();
    await source.goto(url.href);
    await expect(source.locator('body')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
    await expect.poll(() => cornerHasSnow(source,'#snow-canvas')).toBe(true);
    const firstFrame=await frame(source,'#snow-canvas');
    await expect.poll(() => frame(source,'#snow-canvas')).not.toBe(firstFrame);
  } finally { await obs.close(); }

  await page.reload();
  await page.getByRole('tab',{name:'Christmas pack',exact:true}).click();
  await expect(snow).toHaveValue('snowfall');
  await expect(page.locator('#snowWind')).toHaveValue('gusts');
  await snow.selectOption('off');
  await expect.poll(() => cornerHasSnow(page,'#facecast-canvas')).toBe(false);
});

test('a holiday look and snow survive both avatar output methods',async ({page,browser}) => {
  const published:PublishedOutput={output:null};
  await serveFacecast(page.context(),published);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  await page.getByRole('tab',{name:'Christmas pack',exact:true}).click();
  await page.locator('#christmas-elf').click();
  const creator=page.getByRole('dialog');
  await creator.getByLabel('Avatar name',{exact:true}).fill('Holiday host');
  await creator.getByRole('button',{name:'Save and use',exact:true}).click();

  await page.getByRole('tab',{name:'Christmas pack',exact:true}).click();
  await page.locator('#snow').selectOption('blizzard');
  await page.locator('#snowWind').selectOption('calm');
  await page.getByRole('tab',{name:'Output',exact:true}).click();
  const link=page.locator('#obs-url');
  const personalUrl=new URL(await link.inputValue());
  const preferences={density:'blizzard',wind:'calm'};
  const design={name:'Holiday host',parts:{pet:'shelf-elf'}};
  const explicit=new URLSearchParams(personalUrl.hash.slice(1)).get('avatar');
  const snapshot=JSON.parse(explicit??'null');
  expect(snapshot).toMatchObject({avatar:design,snow:preferences});
  const {feature,feature2}=snapshot.avatar.parts;
  expect([feature,feature2]).toContain('elf-hat');

  await page.getByRole('button',{name:'Use in OBS',exact:true}).click();
  const stableUrl=facecast+'?view=output';
  await expect(link).toHaveValue(stableUrl);
  expect(published.output).toMatchObject(snapshot);

  const obs=await browser.newContext({reducedMotion:'reduce',viewport:{width:1280,height:720}});
  try {
    await serveFacecast(obs,published);
    // Both output pages use the same snow layout so we can compare the complete rendered frame.
    await obs.addInitScript(() => {
      let seed=17;
      Math.random=() => {
        seed=(seed*16807)%2147483647;
        return seed/2147483647;
      };
    });
    const direct=await obs.newPage();
    await direct.goto(personalUrl.href);
    const stable=await obs.newPage();
    await stable.goto(stableUrl);
    await expect.poll(() => cornerHasSnow(stable,'#facecast-canvas')).toBe(true);
    await expect.poll(() => frame(stable)).toBe(await frame(direct));
  } finally { await obs.close(); }
});

test('seasonal effects preview privately and play in the OBS effects source',async ({page,browser}) => {
  await serveFacecast(page.context());
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast);
  const clean=await frame(page);
  await page.getByRole('tab',{name:'Christmas pack',exact:true}).click();
  await expect(page.locator('#christmas-runtime-status')).toBeHidden();
  await page.locator('#christmas-preview-gift').click();
  await expect(page.locator('#christmas-preview-status')).toContainText('Private preview');
  await expect.poll(() => frame(page)).not.toBe(clean);

  await page.getByRole('tab',{name:'Interactions',exact:true}).click();
  const effect=page.locator('#interaction-demo-effect');
  for (const id of ['snowball','candy-cane','gift']) {
    await expect(effect.locator(`optgroup[label="Christmas"] option[value="${id}"]`)).toBeAttached();
  }
  await effect.selectOption('snowball');
  const url=await page.locator('#interaction-obs-url').inputValue();
  const obs=await browser.newContext({reducedMotion:'reduce'});
  try {
    await serveFacecast(obs);
    let events:WebSocketRoute|undefined;
    await obs.routeWebSocket(/\/ws\/events(?:\?|$)/,socket => {
      events=socket;
      socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:false}));
    });
    await page.route('**/api/avatar-interactions/obs-preview',route => {
      const input=route.request().postDataJSON();
      expect(input).toEqual({effect:'snowball',text:''});
      events?.send(JSON.stringify({type:'avatar_interaction_preview',interaction:{id:'snowball-preview',...input,source:'test'}}));
      return route.fulfill({json:{sent:true}});
    });
    const source=await obs.newPage();
    await source.goto(url);
    await expect.poll(() => Boolean(events)).toBe(true);
    const before=await frame(source);
    await page.locator('#interaction-obs-preview').click();
    await expect(page.locator('#interaction-preview-status')).toContainText('Preview sent');
    await expect.poll(() => frame(source)).not.toBe(before);
  } finally { await obs.close(); }
});

test('all Christmas effects can preview locally while an older service needs a restart for OBS',async ({page}) => {
  await serveFacecast(page.context());
  await page.emulateMedia({reducedMotion:'reduce'});
  const oldServiceRejection = {status:422,json:{detail:[{type:'literal_error',loc:['body','effect']}]}};
  await page.route('**/api/avatar-interactions/settings',route=>route.fulfill({json:viewerInputsOff}));
  let privateCalls=0;
  await page.route('**/api/avatar-interactions/test',route=>{
    privateCalls++;
    return route.fulfill(oldServiceRejection);
  });
  await page.route('**/api/avatar-interactions/obs-preview',route=>route.fulfill(oldServiceRejection));
  await page.goto(facecast+'?tab=christmas&pack=after-dark');
  await expect(page.locator('#christmas-runtime-status')).toBeVisible();
  await expect(page.locator('#christmas-runtime-status')).toContainText('Mymio is running older interaction code.');
  const clean=await frame(page);
  for (const [group,effects] of Object.entries(seasonalEffects)) {
    for (const effect of effects) {
      await page.locator('#'+group+'-preview-'+effect).click();
      await expect(page.locator('#'+group+'-preview-status')).toContainText('Private preview queued');
    }
  }
  await expect.poll(()=>frame(page)).not.toBe(clean);
  expect(privateCalls).toBe(0);

  await page.getByRole('tab',{name:'Interactions',exact:true}).click();
  await expect(page.locator('#interaction-runtime-status')).toBeVisible();
  await expect(page.locator('#interaction-runtime-status')).toContainText('Mymio is running older interaction code.');
  await page.locator('#interaction-demo-effect').selectOption('candy-cane');
  await page.locator('#interaction-obs-preview').click();
  await expect(page.locator('#interaction-preview-status')).toContainText(/restart/i);
});

test('Christmas After Dark saves distinct avatars and carries their look to OBS',async ({page,browser}) => {
  const published:PublishedOutput={output:null};
  await serveFacecast(page.context(),published);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(facecast+'?tab=christmas&pack=after-dark');
  const clean=await frame(page);

  const looks=[
    {base:'tipsy-santa',name:'Christmas Santa test',parts:{feature:'crooked-santa-hat'}},
    {base:'holiday-grouch',name:'Christmas Grouch test',parts:{feature:'tinsel-hat'}},
    {base:'belsnickel-inspector',name:'Belsnickel test',parts:{
      feature:'square-glasses',feature2:'fur-cap',clothes:'patchwork-coat',
    }},
  ];
  const designs=new Set([clean]);
  for (const {base,name,parts} of looks) {
    await page.getByRole('tab',{name:'Christmas pack',exact:true}).click();
    const button=page.locator('#afterdark-'+base);
    await button.click();
    const creator=page.getByRole('dialog');
    await expect(creator.locator('#creator-base')).toHaveValue(base);
    await creator.getByLabel('Avatar name',{exact:true}).fill(name);
    await creator.getByRole('button',{name:'Save and use',exact:true}).click();
    await expect(button).toBeFocused();
    designs.add(await frame(page));

    await page.getByRole('tab',{name:'Output',exact:true}).click();
    const url=new URL(await page.locator('#obs-url').inputValue());
    const snapshot=JSON.parse(new URLSearchParams(url.hash.slice(1)).get('avatar')??'null');
    expect(snapshot).toMatchObject({avatar:{base,name,parts:{...parts,pet:'coal-sprite'}}});
  }
  expect(designs.size).toBe(looks.length+1);

  const link=page.locator('#obs-url');
  const personalUrl=await link.inputValue();
  await page.reload();
  await page.getByRole('tab',{name:'Output',exact:true}).click();
  await expect(link).toHaveValue(personalUrl);
  await page.getByRole('button',{name:'Use in OBS',exact:true}).click();
  const stableUrl=facecast+'?view=output';
  await expect(link).toHaveValue(stableUrl);

  const obs=await browser.newContext({reducedMotion:'reduce',viewport:{width:1280,height:720}});
  try {
    await serveFacecast(obs,published);
    const direct=await obs.newPage();
    await direct.goto(personalUrl);
    const stable=await obs.newPage();
    await stable.goto(stableUrl);
    await expect.poll(() => frame(stable)).toBe(await frame(direct));
    expect(await frame(stable)).not.toBe(clean);
  } finally { await obs.close(); }
});

test('the Belsnickel verdict previews privately and can play in the OBS effects source',async ({page,browser}) => {
  await serveFacecast(page.context());
  await page.emulateMedia({reducedMotion:'reduce'});
  const obs=await browser.newContext({reducedMotion:'reduce'});
  try {
    await serveFacecast(obs);
    let events:WebSocketRoute|undefined;
    const obsPreviews:unknown[]=[];
    await obs.routeWebSocket(/\/ws\/events(?:\?|$)/,socket => {
      events=socket;
      socket.send(JSON.stringify({type:'connected',version:2,avatar_interactions_enabled:false}));
    });
    await page.route('**/api/avatar-interactions/obs-preview',route => {
      const input=route.request().postDataJSON();
      obsPreviews.push(input);
      events?.send(JSON.stringify({type:'avatar_interaction_preview',interaction:{id:'obs-verdict-preview',...input,source:'test'}}));
      return route.fulfill({json:{sent:true}});
    });
    const source=await obs.newPage();
    await source.goto(facecast+'?view=interactions');
    await expect.poll(() => Boolean(events)).toBe(true);
    const cleanSource=await frame(source);
    await page.goto(facecast+'?tab=christmas');
    const cleanDashboard=await frame(page);
    await page.locator('summary').filter({hasText:/^Christmas After Dark$/}).click();
    await page.locator('#afterdark-preview-belsnickel-verdict').click();
    await expect(page.locator('#afterdark-preview-status')).toContainText('Private preview');
    await expect.poll(() => frame(page)).not.toBe(cleanDashboard);
    expect(await frame(source)).toBe(cleanSource);
    expect(obsPreviews).toEqual([]);

    await page.getByRole('tab',{name:'Interactions',exact:true}).click();
    const picker=page.locator('#interaction-demo-effect');
    for (const id of ['eggnog','snowball-barrage','coal','belsnickel-verdict']) {
      await expect(picker.locator(`optgroup[label="Christmas After Dark"] option[value="${id}"]`)).toBeAttached();
    }
    await picker.selectOption('belsnickel-verdict');
    await page.locator('#interaction-obs-preview').click();
    await expect.poll(() => frame(source)).not.toBe(cleanSource);
    expect(obsPreviews).toEqual([{effect:'belsnickel-verdict',text:''}]);
  } finally { await obs.close(); }
});
