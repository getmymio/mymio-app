import {expect,test} from '@playwright/test';
import {appearance,HEART,liveSettings,mockHeart} from './heart-fixture';
import {defaultAppearance} from '../src/lib/streamer-defaults';

const route=(tab:string)=>`${process.env.MYMIO_LIVE_TEST_PREFIX??''}/streamer/?tab=${tab}`;

test('a first template is reachable on a phone with the live log and bottom navigation enabled',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await page.route(HEART+'/api/observability/settings',route=>route.fulfill({json:{show_live_logs:true,record_history:true}}));
  await page.setViewportSize({width:390,height:844});
  await page.goto(route('overlay'));
  await expect(page.locator('.observability-footer')).toBeVisible();
  const starter=page.getByRole('button',{name:'Preview Shiba Mail preset'});
  await expect(starter).toBeVisible();
  await expect.poll(()=>starter.evaluate(element=>{
    const rect=element.getBoundingClientRect();
    return window.scrollY===0&&element.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
  })).toBe(true);
});

test('the visual starter presets preview privately, restore focus and save only the applied design',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:360,height:800});
  await page.goto(route('overlay'));
  const starters=page.getByRole('region',{name:'Starter presets'});
  const card=starters.getByRole('button',{name:'Preview Shiba Mail preset'});
  await expect(starters.locator('.template-swatch')).toHaveCount(3);
  await expect(card.locator('.avatar-shiba')).toBeVisible();
  await card.click();
  let dialog=page.getByRole('dialog',{name:'Shiba Mail',exact:true});
  await expect(dialog.locator('.avatar-shiba')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toBeFocused();
  const saves=()=>heart.requests.filter(row=>row.path==='/api/live/appearance');
  expect(saves()).toHaveLength(0);
  await starters.getByRole('button',{name:'Browse templates',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Template library'})).toBeVisible();
  await page.keyboard.press('Escape');
  await card.click();
  dialog=page.getByRole('dialog',{name:'Shiba Mail',exact:true});
  await dialog.getByRole('button',{name:'Use this design'}).click();
  await expect(page.getByRole('region',{name:'Draft overlay preview'}).locator('.avatar-shiba')).toBeVisible();
  expect(saves()).toHaveLength(0);
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>saves().at(-1)?.body).toMatchObject({avatar:'shiba',visualizer:'avatar'});
});
test('a streamer can select part of either sample and change its settings directly',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:390,height:844});
  await page.goto(route('overlay'));
  const preview=page.getByRole('region',{name:'Draft overlay preview'});
  await preview.getByLabel('Show in preview').selectOption('reply');
  const caption=preview.getByRole('button',{name:'Open settings for Spoken message'});
  await expect(caption).toContainText('Thanks, Nova.');
  await caption.click();
  const layout=page.getByRole('dialog',{name:'Layout and blocks'});
  await expect(layout.getByRole('button',{name:'Preview AI reply'})).toHaveAttribute('aria-pressed','true');
  await layout.getByLabel('Text reveal').selectOption('spotlight');
  await layout.getByRole('button',{name:'Done',exact:true}).click();
  await expect(caption).toBeFocused();
  await expect(preview.locator('.overlay-stage')).toHaveAttribute('data-text-animation','spotlight');
  await preview.getByLabel('Show in preview').selectOption('donation');
  await expect(caption).toContainText('Thank you for the stream!');
  await caption.focus();
  await page.keyboard.press('Enter');
  await expect(layout.getByLabel('Text reveal')).toHaveValue('spotlight');
  await page.keyboard.press('Escape');
  await expect(caption).toBeFocused();
  expect(heart.requests).toHaveLength(0);
});

test('dashboard widget previews connect only when expanded and use the on-air supporter',async({page})=>{
  await mockHeart(page);
  const connections:string[]=[];
  await page.routeWebSocket('**/ws/widgets**',socket=>{
    const kind=new URL(socket.url()).searchParams.get('kind');
    connections.push(kind??'');
    socket.send(JSON.stringify({type:'widget',value:{recent:{user:'On-air viewer',amount:15,currency:'PLN'}}}));
  });
  await page.goto(route('dashboard'));
  const widgets=page.getByRole('region',{name:'OBS stream widgets'});
  await expect(widgets).toBeVisible();
  expect(connections).toEqual([]);
  await widgets.getByText('Latest supporter',{exact:true}).click();
  await expect(widgets.locator('.stream-stat-value')).toContainText('On-air viewer');
  expect(connections).toEqual(['recent']);
  await widgets.locator('summary').filter({hasText:'Latest supporter'}).click();
  await expect(widgets.locator('.stream-stat-value')).toHaveCount(0);
});

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,PUT,PATCH,OPTIONS','Access-Control-Allow-Headers':'Content-Type'};
const preset={id:'large-tip',name:'Large tip',appearance:{...appearance,width:390}};

test('a streamer can set up a browser source without connecting OBS scene controls',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:1440,height:900});
  await page.goto(route('connections'));
  const sceneControls=page.getByRole('region',{name:'OBS scene connection'});
  await expect(sceneControls.getByRole('heading',{name:'Optional OBS scene controls'})).toBeVisible();
  await sceneControls.getByRole('link',{name:'get your overlay URL'}).click();
  await expect(page.getByRole('textbox',{name:'Browser source URL'})).toBeFocused();
  const guide=page.getByRole('list',{name:'Set up an alert in OBS'});
  await expect(guide).toBeVisible();
  await guide.scrollIntoViewIfNeeded();
  await expect.poll(()=>guide.locator('strong').first().evaluate(label=>{
    const box=label.getBoundingClientRect();
    return label.contains(document.elementFromPoint(box.left+8,box.top+box.height/2));
  })).toBe(true);
  expect(heart.requests).toEqual([]);
});

test('moving an alert shows its real position and keeps rehearsal available during a live alert',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(route('overlay'));
  const preview=page.getByRole('region',{name:'Draft overlay preview'});
  await expect(preview.getByText('Connected',{exact:true})).toBeVisible();
  await page.getByText('Size and position', {exact:true}).click();
  const position=page.getByRole('slider',{name:'Horizontal position (%)',exact:true});
  await position.press('End');
  const board=preview.locator('.overlay-artboard'),alertBox=preview.locator('.overlay-positioned');
  await expect(board).toBeVisible();
  await expect(alertBox).toHaveCSS('width','720px');
  await expect.poll(async()=>{
    const bounds=await Promise.all([board.boundingBox(),alertBox.boundingBox()]);
    return bounds.every(Boolean)?Math.abs(bounds[0]!.x+bounds[0]!.width-bounds[1]!.x-bounds[1]!.width):Infinity;
  }).toBeLessThan(1);
  const now=new Date().toISOString(),id='live-tip';
  const donation={id,user:'On-air supporter',kind:'donation',currency:'PLN',amount:5,text:'Tak trzymać!',created_at:now,delivered_at:now,expires_at:new Date(Date.now()+60000).toISOString(),display_seconds:45};
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation,outcome:{type:'donation_audio',id,audio_url:null}}));
  await expect(preview.locator('.overlay-donor')).toContainText('On-air supporter');
  await expect(preview.locator('[data-overlay-block][role="button"]')).toHaveCount(0);
  await preview.getByRole('button',{name:'Preview animation'}).click();
  await expect(preview.locator('.overlay-donor')).toContainText('Nova');
  await expect(preview.locator('[data-overlay-block][role="button"]')).toHaveCount(0);
  await expect(preview.locator('.overlay-stage')).not.toHaveClass(/is-speaking/);
  await expect(preview.locator('.overlay-donor')).toContainText('On-air supporter',{timeout:6000});
  await preview.getByLabel('Show in preview').selectOption('reply');
  await expect(preview.getByRole('button',{name:'Open settings for Spoken message'})).toContainText('Thanks, Nova.');
  await preview.getByLabel('Show in preview').selectOption('live');
  await expect(preview.locator('.overlay-donor')).toContainText('On-air supporter');
  expect(heart.requests).toHaveLength(0);
});

test('OBS copy waits for the confirmed URL and a new pairing requires checking the source again',async({page})=>{
  await mockHeart(page);
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{}}}));
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let enabled=true;
  const token='1234567890ab'.repeat(4);
  await page.route(HEART+'/api/live/playback/source',async req=>{
    if(req.request().method()==='OPTIONS')return req.fulfill({headers,status:204});
    if(req.request().method()==='GET')await gate;
    else enabled=req.request().postDataJSON().enabled;
    return req.fulfill({headers,json:{enabled,source_token:enabled?token:null}});
  });
  try{
    await page.goto(route('overlay'),{waitUntil:'domcontentloaded'});
    const source=page.getByRole('region',{name:'OBS browser source'});
    const copy=source.getByRole('button',{name:'Copy browser source URL'});
    const confirmed=source.getByLabel('I added this saved source in OBS');
    const url=source.getByRole('textbox',{name:'Browser source URL'});
    const guide=source.getByRole('list',{name:'Set up an alert in OBS'});
    const current=guide.locator('[aria-current="step"]');
    await expect(url).toBeVisible();
    await expect(url).toHaveValue('');
    await expect(copy).toBeDisabled();
    await expect(current).toContainText('Checking the saved URL');
    await expect(confirmed).toBeDisabled();
    release();
    await expect(url).toHaveValue(new RegExp('#playback='+token+'$'));
    await expect(current).toContainText('Copy the overlay URL');
    await copy.click();
    await expect(current).toContainText('Add it in OBS');
    await expect(current).toContainText('1920 × 1080');
    await expect(confirmed).not.toBeChecked();
    await confirmed.check();
    await expect(current).toContainText('Check a test alert');
    await expect(source.getByText('If you are streaming, viewers can see and hear this test.')).toBeVisible();
    await source.getByLabel('Confirm voice playback from OBS').uncheck();
    await expect(url).toHaveValue(/\/overlay\/$/);
    await expect(confirmed).not.toBeChecked();
    await expect(current).toContainText('Copy the overlay URL');
    await page.reload();
    await expect(confirmed).toBeEnabled();
    await expect(confirmed).not.toBeChecked();
  }finally{release();}
});

test('a failed or interrupted OBS update can recover the actual source before copying',async({page})=>{
  await mockHeart(page);
  const token='bbbbbbbbbbbb'.repeat(4);
  let source={enabled:false,source_token:null as string|null};
  await page.route(HEART+'/api/live/playback/source',async req=>{
    if(req.request().method()==='OPTIONS')return req.fulfill({headers,status:204});
    if(req.request().method()==='PUT'){
      source={enabled:true,source_token:token};
      return req.fulfill({headers,status:503,json:{detail:'The confirmation response was interrupted.'}});
    }
    return req.fulfill({headers,json:source});
  });
  await page.goto(route('overlay'));
  const panel=page.getByRole('region',{name:'OBS browser source'});
  const url=panel.getByRole('textbox',{name:'Browser source URL'});
  await expect(url).toHaveValue(/\/overlay\/$/);
  await panel.getByLabel('I added this saved source in OBS').check();
  await panel.getByLabel('Confirm voice playback from OBS').click();
  await expect(panel.getByRole('alert')).toContainText('interrupted');
  await expect(panel.getByRole('list',{name:'Set up an alert in OBS'}).locator('[aria-current="step"]')).toContainText('Needs attention');
  await expect(panel.getByRole('button',{name:'Copy browser source URL'})).toBeDisabled();
  await panel.getByRole('button',{name:'Reload settings'}).click();
  await expect(url).toHaveValue(new RegExp('#playback='+token+'$'));
  await expect(panel.getByLabel('I added this saved source in OBS')).not.toBeChecked();
});

test('a Simple avatar choice supersedes an upload that is still decoding',async({page})=>{
  const heart=await mockHeart(page);
  await page.addInitScript(()=>{
    localStorage.setItem('mymio-interface-mode','simple');
    const read=FileReader.prototype.readAsDataURL;
    const src=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src')!;
    let decoded!:()=>void;
    Object.assign(window,{avatarDecoded:new Promise<void>(resolve=>{decoded=resolve;})});
    Object.defineProperty(HTMLImageElement.prototype,'src',{...src,set(value:string){
      if(value.startsWith('data:image/gif;'))this.addEventListener('load',()=>setTimeout(decoded,0),{once:true});
      return src.set!.call(this,value);
    }});
    FileReader.prototype.readAsDataURL=function(file:Blob){
      if(file.type==='image/gif'){
        Object.assign(window,{finishAvatarRead:()=>read.call(this,file)});
        return;
      }
      return read.call(this,file);
    };
  });
  await page.goto(route('overlay'));
  const avatar=page.getByRole('button',{name:'Choose overlay avatar',exact:true});
  await expect(avatar).toBeVisible();
  await page.getByText('Upload your own avatar', {exact:true}).click();
  await page.getByRole('group',{name:'Custom avatar drop zone'}).locator('input[type=file]').setInputFiles({
    name:'delayed.gif',mimeType:'image/gif',buffer:Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64'),
  });
  await expect(page.getByRole('button',{name:/Preparing avatar images/})).toBeVisible();
  await avatar.click();
  await page.getByRole('dialog',{name:'Choose an avatar'}).getByRole('button',{name:'Holographic Owl'}).click();
  await page.evaluate(async()=>{
    const probe=window as unknown as {finishAvatarRead:()=>void;avatarDecoded:Promise<void>};
    probe.finishAvatarRead();
    await probe.avatarDecoded;
  });
  await expect(avatar).toContainText('Holographic Owl');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(row=>row.path==='/api/live/appearance')?.body).toMatchObject({avatar:'owl',custom_assets:[]});
});

for(const paired of [false,true])test(`an older setup confirmation is reconciled with the ${paired?'paired':'unpaired'} URL`,async({page})=>{
  await mockHeart(page);
  // Earlier builds stored a sorted appearance hash, without a source identifier.
  const look:Record<string,unknown>={...defaultAppearance,...appearance};
  const encoded='{'+Object.keys(look).sort((a,b)=>a.localeCompare(b)).map(key=>JSON.stringify(key)+':'+JSON.stringify(look[key])).join(',')+'}';
  let hash=2166136261;
  for(let i=0;i<encoded.length;i++)hash=Math.imul(hash^encoded.charCodeAt(i),16777619);
  const key='mymio:live:setup:v1:'+HEART;
  await page.addInitScript(({key,obs})=>localStorage.setItem(key,JSON.stringify({version:1,visualOnly:true,filters:null,obs,test:null})),{key,obs:(hash>>>0).toString(36)});
  const token='abcdef012345'.repeat(4);
  await page.route(HEART+'/api/live/playback/source',req=>req.fulfill({headers,json:{enabled:paired,source_token:paired?token:null}}));
  await page.goto(route('overlay'));
  const confirmed=page.getByLabel('I added this saved source in OBS');
  await expect(confirmed).toBeEnabled();
  await expect(confirmed).toBeChecked({checked:!paired});
  const read=()=>page.evaluate(key=>JSON.parse(localStorage.getItem(key)!).obs,key);
  if(paired)await expect.poll(read).toBeNull();
  else await expect.poll(read).toMatch(/^source-/);
});

test('editing a tier updates its private design and keeps the base overlay independent',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(HEART+'/api/live/settings',async request=>{
    if(request.request().method()==='GET')return request.fulfill({headers,json:{...liveSettings,appearances:[preset],default_appearance_id:preset.id}});
    return request.fallback();
  });
  await page.goto(route('overlay'));
  const target=page.getByLabel('Edit overlay style');
  await expect(target).toHaveValue('');
  await target.selectOption(preset.id);
  await page.getByText('Size and position', {exact:true}).click();
  await expect(page.getByLabel('Width (px)',{exact:true})).toHaveValue('390');
  await page.getByLabel('Width (px)',{exact:true}).fill('410');
  await page.getByRole('button',{name:'Preview animation',exact:true}).click();
  await expect(page.locator('.checker-canvas .overlay-message')).toHaveText('Thank you for the stream!');
  await expect(page.getByText('Playing a silent preview on this screen.')).toBeVisible();
  expect(heart.requests).toHaveLength(0);
  await target.selectOption('');
  await expect(page.getByLabel('Width (px)',{exact:true})).toHaveValue('720');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(row=>row.path==='/api/live/settings')?.body.appearances).toEqual([expect.objectContaining({id:preset.id,appearance:expect.objectContaining({width:410})})]);
  expect(heart.requests.some(row=>row.path==='/api/live/appearance')).toBe(false);
});

test('an obsolete voice rule does not block an independent base visual edit',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(HEART+'/api/live/settings',async request=>request.request().method()==='GET'
    ?request.fulfill({headers,json:{...liveSettings,default_profile_id:'removed-voice'}}):request.fallback());
  await page.goto(route('overlay'));
  await expect(page.getByText('Design saved',{exact:true})).toBeVisible();
  await page.getByText('Size and position', {exact:true}).click();
  await page.getByLabel('Width (px)',{exact:true}).fill('652');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(row=>row.path==='/api/live/appearance')?.body.width).toBe(652);
  expect(heart.requests.some(row=>row.path==='/api/live/settings')).toBe(false);
});

test('inaccessible amount tiers can be reordered before saving',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(route('voices'));
  const add=page.getByRole('button',{name:'Add rule',exact:true});
  await add.click();await add.click();
  const second=page.getByRole('group',{name:'Voice rule 2'});
  await second.getByLabel('Command',{exact:true}).fill('!sound');
  await second.getByRole('button',{name:'Move this rule before rule 1'}).click();
  await expect(page.getByRole('group',{name:'Voice rule 1'}).getByLabel('Command',{exact:true})).toHaveValue('!sound');
  await expect(page.getByText(/already matches every donation/)).toHaveCount(0);
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(row=>row.path==='/api/live/settings')?.body.rules).toEqual([expect.objectContaining({command:'!sound'}),expect.anything()]);
});

test('the default wrapper skips embedded media and the fixed wrapper carries the design',async({page})=>{
  await mockHeart(page);
  const gif='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  await page.route(HEART+'/api/live/appearance',async request=>request.fulfill({headers,json:{...appearance,background_asset:gif}}));
  await page.goto(route('overlay'));
  await expect(page.getByText('Design saved',{exact:true})).toBeVisible();
  await page.getByText('HTML file and embed code', {exact:true}).click();
  const snippet=page.getByLabel('Overlay HTML CSS and JavaScript');
  expect(await snippet.inputValue()).not.toContain('data:image/');
  await page.getByLabel('HTML wrapper follows saved donation amount rules').uncheck();
  await expect(snippet).toHaveValue(new RegExp('data:image/gif;base64,'));
  await expect(page.getByRole('button',{name:'Save changes',exact:true})).toHaveCount(0);
});

test('auditioning a tier-only intro and saving its level leaves the default intro untouched',async({page})=>{
  const heart=await mockHeart(page);
  const sound={id:'tier-cue',audio_url:'/api/live/sounds/tier-cue/audio',name:'Bell',duration:1,volume:1};
  let saves=0;
  await page.route(HEART+'/api/live/sounds',request=>request.fulfill({headers,json:[sound]}));
  await page.route(HEART+'/api/live/sounds/tier-cue',request=>{
    if(request.request().method()==='OPTIONS')return request.fulfill({headers,status:204});
    expect(request.request().method()).toBe('PATCH');sound.volume=request.request().postDataJSON().volume;saves++;
    return request.fulfill({headers,json:sound});
  });
  await page.goto(route('voices'));
  await page.getByText('Preview and manage sounds',{exact:true}).click();
  const slider=page.getByRole('slider',{name:'Intro volume'});
  await slider.press('Home');await slider.press('ArrowRight');
  await expect.poll(()=>page.getByLabel('Preview alert sound').evaluate(el=>(el as HTMLMediaElement).volume)).toBe(.01);
  await page.getByRole('button',{name:'Save sound volume'}).click();
  await expect(page.getByText('Volume saved for future donations.')).toBeVisible();
  expect(saves).toBe(1);expect(sound.volume).toBe(.01);expect(heart.requests.some(row=>row.path==='/api/live/settings')).toBe(false);
  await expect(page.getByLabel('Default alert sound')).toHaveValue('');
});
