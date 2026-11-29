import {expect,test} from '@playwright/test';
import {HEART,appearance,liveSettings,mockHeart} from './heart-fixture';
import {defaultAppearance,defaultLiveSettings} from '../src/lib/streamer-defaults';
import {decodeStreamerDraft,encodeStreamerDraft,type StreamerDraft} from '../src/lib/streamer-draft';

const editor=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/?tab=overlay';

for(const width of [1280,360]){
  test('overlay save controls remain clickable above live logs at '+width+'px',async({page})=>{
    const heart=await mockHeart(page);
    await page.setViewportSize({width,height:800});
    await page.route(HEART+'/api/observability/settings',route=>route.fulfill({json:{show_live_logs:true,record_history:true}}));
    await page.goto(editor);
    const footer=page.getByRole('complementary',{name:'Save shared alert settings'});
    const logs=page.getByRole('complementary',{name:'Live log viewer'});
    await page.getByLabel('Text size',{exact:true}).fill('40');
    const clear=footer.getByRole('button',{name:'Discard draft'});
    await clear.click({trial:true});
    await logs.getByRole('button',{name:'Expand live log drawer'}).click();
    await expect.poll(async()=>{
      const a=await footer.boundingBox(),b=await logs.boundingBox();
      return a!==null&&b!==null&&a.y+a.height<=b.y;
    }).toBe(true);
    await clear.click();
    await page.getByRole('dialog',{name:'Discard Streamer draft?'}).getByRole('button',{name:'Discard unsaved changes'}).click();
    await expect(footer).toHaveCount(0);
    await logs.getByRole('button',{name:'Collapse live log drawer'}).click();
    await page.getByLabel('Text size',{exact:true}).fill('41');
    await footer.getByRole('button',{name:'Save changes'}).click();
    await expect.poll(()=>heart.requests.find(entry=>entry.path==='/api/live/appearance')?.body.font_size).toBe(41);
  });
}

test('shared artwork fits once even when several drafts, poses and saved baselines use it',()=>{
  const gif='data:image/gif;base64,R0lGODlh'+ 'A'.repeat(640_000);
  const design={...defaultAppearance,sticker_asset:gif,background_asset:gif,custom_assets:[gif,gif,gif,gif]};
  const settings={...defaultLiveSettings,appearances:[{id:'gift',name:'Gift',appearance:design}]};
  const draft:StreamerDraft={version:1,appearance:design,settings,baseAppearance:design,baseSettings:settings,baseKnown:true};
  expect(JSON.stringify(draft).length).toBeGreaterThan(5*1024*1024);
  const compact=encodeStreamerDraft(draft);
  expect(compact.length).toBeLessThan(gif.length+16_000);
  expect(decodeStreamerDraft(compact)).toEqual(draft);
  expect(decodeStreamerDraft(JSON.stringify(draft))).toEqual(draft);
  const broken=JSON.parse(compact);broken.images=[];
  expect(()=>decodeStreamerDraft(JSON.stringify(broken))).toThrow('Missing draft artwork');
});

for(const target of ['base','preset'] as const){
  test('keeps '+target+' edits until the restarted backend can save the full design',async({page})=>{
    const heart=await mockHeart(page);
    let upgraded=false;
    await page.route(HEART+'/api/live/appearance',async route=>{
      if(upgraded||route.request().method()!=='GET')return route.fallback();
      await route.fulfill({json:{...appearance,height:420,text_animation:'words',enter_ms:400,exit_ms:400}});
    });
    await page.goto(editor);
    await page.getByRole('button',{name:'Browse templates'}).click();
    const gallery=page.getByRole('dialog');
    await gallery.getByRole('button',{name:'Preview From Płock'}).click();
    if(target==='preset')await gallery.getByRole('combobox',{name:'Apply design to'}).selectOption('new');
    await gallery.getByRole('button',{name:target==='preset'?'Create preset':'Use this design'}).click();
    const footer=page.getByRole('complementary',{name:'Save shared alert settings'});
    await expect(footer.getByText('Restart Mymio to publish this design')).toBeVisible();
    await expect(footer.getByRole('button',{name:'Save changes'})).toHaveCount(0);
    await footer.getByRole('button',{name:'Check again'}).click();
    await expect(footer.getByRole('button',{name:'Check again'})).toBeEnabled();
    expect(heart.requests).toEqual([]);
    upgraded=true;
    await footer.getByRole('button',{name:'Check again'}).click();
    await footer.getByRole('button',{name:'Save changes'}).click();
    const endpoint='/api/live/'+(target==='base'?'appearance':'settings');
    await expect.poll(()=>heart.requests.find(entry=>entry.path===endpoint)?.body).toBeTruthy();
    const payload=heart.requests.find(entry=>entry.path===endpoint)!.body;
    const design=target==='base'?payload:(payload.appearances as {appearance:unknown}[])[0].appearance;
    expect(design).toMatchObject({head_motion:'sway',avatar:'plocek',block_layout:'media-left'});
    await expect(footer).toHaveCount(0);
  });
}

test('older engines still save supported overlay edits',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(HEART+'/api/live/appearance',route=>route.request().method()==='GET'?route.fulfill({json:appearance}):route.fallback());
  await page.goto(editor);
  await page.getByLabel('Text size',{exact:true}).fill('45');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(entry=>entry.path==='/api/live/appearance')?.body.font_size).toBe(45);
});

test('adding a new block with its default settings keeps the draft until the engine supports that block',async({page})=>{
  const heart=await mockHeart(page);
  const {amount_style,...previous}=defaultAppearance;
  let upgraded=false;
  await page.route(HEART+'/api/live/appearance',route=>route.request().method()==='GET'
    ?route.fulfill({json:upgraded?defaultAppearance:previous}):route.fallback());
  await page.goto(editor);
  await page.getByRole('button',{name:'Layout and blocks',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Layout and blocks'});
  await dialog.getByRole('button',{name:'Add a block',exact:true}).click();
  await dialog.getByRole('button',{name:'Add Amount badge',exact:true}).click();
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  const footer=page.getByRole('complementary',{name:'Save shared alert settings'});
  await expect(footer.getByText('Restart Mymio to publish this design')).toBeVisible();
  expect(heart.requests.filter(request=>request.path==='/api/live/appearance')).toHaveLength(0);
  upgraded=true;
  await footer.getByRole('button',{name:'Check again'}).click();
  await footer.getByRole('button',{name:'Save changes'}).click();
  await expect.poll(()=>heart.requests.find(request=>request.path==='/api/live/appearance')?.body)
    .toMatchObject({block_order:expect.arrayContaining(['amount']),amount_style});
});

test('returning to the designer keeps editing the named style and protects the base',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(HEART+'/api/live/settings',route=>route.request().method()==='GET'?route.fulfill({json:{
    ...liveSettings,appearances:[{id:'vip',name:'VIP',appearance:{...defaultAppearance,font_size:36}}],
  }}):route.fallback());
  await page.goto(editor);
  const target=page.getByLabel('Edit overlay style');
  await target.selectOption('vip');
  await page.getByLabel('Text size',{exact:true}).fill('39');
  await page.getByRole('tab',{name:'Dashboard',exact:true}).click();
  await page.getByRole('tab',{name:'Overlay & OBS',exact:true}).click();
  await expect(target).toHaveValue('vip');
  await page.reload();
  await expect(target).toHaveValue('vip');
  await expect(page.getByLabel('Text size',{exact:true})).toHaveValue('39');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(entry=>entry.path==='/api/live/settings')?.body.appearances).toMatchObject([
    {id:'vip',appearance:{font_size:39}},
  ]);
  expect(heart.requests.some(entry=>entry.path==='/api/live/appearance')).toBe(false);
});

test('recovering a preset preserves newer server edits and leaves unrelated deleted presets removed',async({page})=>{
  const heart=await mockHeart(page);
  const prior={id:'used',name:'Before',appearance:{...defaultAppearance,width:480}};
  const removed={id:'other',name:'Removed elsewhere',appearance:defaultAppearance};
  const baseSettings={...defaultLiveSettings,appearances:[prior,removed]};
  const local={...prior,appearance:{...prior.appearance,width:530}};
  const draft:StreamerDraft={version:1,appearance:defaultAppearance,baseAppearance:defaultAppearance,baseKnown:true,
    baseSettings,settings:{...baseSettings,appearances:[local,removed]}};
  await page.addInitScript(({key,draft})=>sessionStorage.setItem(key,draft),{
    key:'mymio:personal:streamer-draft:v1:'+HEART,draft:JSON.stringify(draft),
  });
  await page.route(HEART+'/api/live/settings',route=>route.request().method()==='GET'?route.fulfill({json:{
    ...liveSettings,appearances:[{...prior,name:'Renamed elsewhere',appearance:{...prior.appearance,head_zoom:1.4}}],
  }}):route.fallback());
  await page.goto(editor);
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(entry=>entry.path==='/api/live/settings')?.body.appearances).toEqual([
    expect.objectContaining({id:'used',name:'Renamed elsewhere',appearance:expect.objectContaining({width:530,head_zoom:1.4})}),
  ]);
});
