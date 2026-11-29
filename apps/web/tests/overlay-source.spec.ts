import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { appearance, HEART, mockHeart, silentWav } from './heart-fixture';

const design = { ...appearance, avatar: 'owl', typography: 'matrix', width: 480, height: 300, position_x: 100, position_y: 0, font_family: 'mono', background_color: '#123456', background_opacity: 0.5, motion: 'reduced' };
const donation = { id: 'wrapper-alert', user: 'A supporter', amount: 10, currency: 'GBP', text: 'A design made for this source.', profile_id: null, created_at: '2026-11-03T12:00:00Z', appearance };

test('the live snippet includes draft configuration and applies it to its embedded source without saving', async ({ page, context, baseURL }) => {
  const editor = await mockHeart(page);
  await page.goto('/streamer/');
  await expect(page.getByRole('tab', { name: 'Overlay & OBS', exact: true })).toBeEnabled();
  await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).click();
  await page.getByText('Size and position', {exact:true}).click();
  await page.getByLabel('Width (px)', { exact: true }).fill('480');
  await page.getByLabel('Height (px)', { exact: true }).fill('300');
  await page.getByRole('button',{name:'Choose overlay avatar'}).click();
  await page.getByTitle('Holographic Owl', { exact: true }).click();
  await page.getByText('Caption style', {exact:true}).click();
  await page.getByRole('button', { name: /Glitch matrix/ }).click();
  const source = page.getByRole('region', { name: 'OBS browser source', exact: true });
  await page.getByText('HTML file and embed code', {exact:true}).click();
  await source.getByRole('checkbox',{name:'HTML wrapper follows saved donation amount rules'}).uncheck();
  await expect(source.getByText('Unsaved draft', { exact: true })).toBeVisible();
  const code = source.getByRole('textbox', { name: 'Overlay HTML CSS and JavaScript' });
  await expect(code).toHaveValue(/"width": 480/);
  await expect(code).toHaveValue(/"avatar": "owl"/);
  await expect(page.locator('.overlay-stage')).toHaveClass(/text-matrix/);
  expect(editor.requests.filter(request => request.path.startsWith('/api/live/'))).toHaveLength(0);
  const downloadPromise = page.waitForEvent('download');
  await source.getByRole('button', { name: 'Download HTML wrapper', exact: true }).click();
  const download = await downloadPromise, html = await readFile((await download.path())!, 'utf8');
  const configuration = html.match(/overlayConfig\.appearance = ([\s\S]*?);\n    const frame/);
  expect(configuration).not.toBeNull();
  expect(JSON.parse(configuration![1])).toMatchObject({ width: 480, height: 300, avatar: 'owl', typography: 'matrix' });
  expect(JSON.parse(configuration![1])).not.toHaveProperty('soundtrack');
  await expect(source.getByText(/select Local file, choose your HTML file/)).toBeVisible();
  expect(html).toContain("type: 'mymio:overlay-design'");
  const sourcePath=new URL(page.url()).pathname.startsWith('/live/')?'/live/overlay/':'/overlay/';
  const heartSource=new URL(sourcePath,HEART).href;
  expect(html).toContain(heartSource);
  const wrapperPage = await context.newPage();
  const sourceHeart = await mockHeart(wrapperPage);
  await wrapperPage.setViewportSize({ width: 1920, height: 1080 });
  await wrapperPage.setContent(html.replace(heartSource,new URL(sourcePath,baseURL).href));
  expect(await wrapperPage.evaluate(() => location.origin)).toBe('null');
  const frame = wrapperPage.frameLocator('#mymio-overlay');
  await expect(frame.locator('.obs-overlay')).toHaveAttribute('data-wrapper-design', 'true');
  await expect(frame.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  sourceHeart.sockets.at(-1)!.send(JSON.stringify({ type: 'donation', donation }));
  await expect(frame.locator('.overlay-stage')).toHaveClass(/text-matrix/);
  await expect(frame.getByRole('img', { name: 'Holographic Owl, idle', exact: true })).toBeVisible();
  expect(sourceHeart.requests).toHaveLength(0);
  await wrapperPage.close();
});

test('the browser source accepts only framed parent designs with safe appearance fields', async ({ page, baseURL }) => {
  const heart = await mockHeart(page);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const sourceURL=new URL('/overlay/',baseURL);
  await page.setContent(`<iframe id="source" style="position:fixed;inset:0;border:0;width:100%;height:100%" src="${sourceURL.href}" title="Test overlay"></iframe>`);
  const frame = page.frameLocator('#source');
  await expect(frame.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  const send = (value: unknown) => page.evaluate(({value,origin}) => {
    (document.querySelector('#source') as HTMLIFrameElement).contentWindow!.postMessage({ type: 'mymio:overlay-design', appearance: value }, origin);
  }, {value,origin:sourceURL.origin});
  await send(design);
  await expect(frame.locator('.obs-overlay')).toHaveAttribute('data-wrapper-design', 'true');
  heart.sockets.at(-1)!.send(JSON.stringify({ type: 'donation', donation }));
  await expect(frame.getByRole('img', { name: 'Holographic Owl, idle', exact: true })).toBeVisible();
  for (const invalid of [{ ...design, width: -1, avatar: 'dragon' }, { ...design, font_family: 'url(https://example.invalid/font)', avatar: 'dragon' }, { ...design, custom_assets: ['data:image/svg+xml;base64,PHN2Zy8+'], avatar: 'dragon' }]) {
    await send(invalid);
    await frame.locator('body').evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(frame.getByRole('img', { name: 'Holographic Owl, idle', exact: true })).toBeVisible();
  }
  await frame.locator('body').evaluate(async (_, candidate) => {
    window.dispatchEvent(new MessageEvent('message', { origin: 'https://untrusted.example', source: window.parent, data: { type: 'mymio:overlay-design', appearance: candidate } }));
    window.dispatchEvent(new MessageEvent('message', { origin: location.origin, source: window, data: { type: 'mymio:overlay-design', appearance: candidate } }));
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, { ...design, avatar: 'dragon' });
  await expect(frame.getByRole('img', { name: 'Holographic Owl, idle', exact: true })).toBeVisible();
  expect(heart.requests).toHaveLength(0);
  // A direct OBS URL remains controlled by Heart, even if the page posts to itself.
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  await page.evaluate(candidate => window.postMessage({ type: 'mymio:overlay-design', appearance: candidate }, location.origin), design);
  await page.locator('body').evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-wrapper-design', 'false');
});

test('a fixed design arriving after OBS reconnects uses its own exit within the existing alert deadline',async({page,baseURL})=>{
  const heart=await mockHeart(page);
  const url=new URL(process.env.MYMIO_OVERLAY_ROUTE??'/overlay/',baseURL);
  await page.setContent(`<iframe title="Local overlay" src="${url.href}"></iframe>`);
  const frame=page.frameLocator('iframe');
  await expect(frame.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  await page.clock.install({time:new Date('2026-11-01T18:00:00Z')});
  await page.clock.pauseAt(new Date('2026-11-01T18:00:01Z'));
  const now=await page.evaluate(()=>Date.now());
  const item={...donation,id:'reconnected',delivered_at:new Date(now-1000).toISOString(),expires_at:new Date(now+4000).toISOString(),appearance:{...appearance,exit_animation:'none',exit_ms:0}};
  heart.sockets.at(-1)!.send(JSON.stringify({type:'connected',version:2,queue_paused:false,active_delivery:{type:'live_delivery',donation:item,outcome:{type:'donation_error',id:item.id,message:'Visual alert'}}}));
  await expect(frame.locator('.overlay-stage')).toBeVisible();
  const fixed={...design,avatar:'retired-portrait',visualizer:'bars',motion:'full',exit_animation:'fade',exit_ms:2000};
  await page.evaluate(({origin,fixed})=>{
    document.querySelector('iframe')!.contentWindow!.postMessage({type:'mymio:overlay-design',appearance:fixed},origin);
  },{origin:url.origin,fixed});
  const stage=frame.locator('.overlay-stage');
  await expect(frame.locator('.obs-overlay')).toHaveAttribute('data-wrapper-design','true');
  await expect(stage).toHaveClass(/exit-fade/);
  await page.clock.fastForward(1950);
  await expect(stage).not.toHaveClass(/is-exiting/);
  await page.clock.fastForward(100);
  await expect(stage).toHaveClass(/is-exiting/);
  await page.clock.fastForward(2000);
  await expect(stage).toHaveCount(0);
  expect(heart.requests).toEqual([]);
});

test('OBS restores a silent visual alert after a scene reload only until its saved expiry',async({page})=>{
  const heart=await mockHeart(page);
  const source=page.locator('.obs-overlay'),stage=page.locator('.overlay-stage');
  await page.goto(process.env.MYMIO_OVERLAY_ROUTE??'/overlay/');
  await expect(source).toHaveAttribute('data-connected','true');
  const now=Date.now(),id='silent-reload',expiry=now+60000;
  const active={type:'live_delivery',donation:{...donation,id,appearance,delivered_at:new Date(now).toISOString(),expires_at:new Date(expiry).toISOString()},outcome:{type:'donation_error',id,message:'Visual alert delivered'}};
  const send=(event:unknown)=>heart.sockets.at(-1)!.send(JSON.stringify(event));
  send(active);
  await expect(stage).toBeVisible();
  await page.reload();
  await expect(source).toHaveAttribute('data-connected','true');
  await page.clock.install({time:new Date(expiry-3500)});
  await page.clock.pauseAt(new Date(expiry-3000));
  send({type:'connected',version:2,queue_paused:false,active_delivery:active});
  await expect(stage).toBeVisible();
  send(active);
  await expect(page.locator('.overlay-donor')).toContainText(donation.user);
  await page.clock.fastForward(3100);
  await expect(stage).toHaveCount(0);
  expect(heart.requests).toEqual([]);
});

test('a fixed wrapper can finish its visual exit over a playing voice without stopping the audio',async({page,baseURL})=>{
  const heart=await mockHeart(page);
  await page.route(HEART+'/api/audio/long.wav',route=>route.fulfill({contentType:'audio/wav',headers:{'Access-Control-Allow-Origin':'*'},body:silentWav(8)}));
  const url=new URL(process.env.MYMIO_OVERLAY_ROUTE??'/overlay/',baseURL);
  await page.setContent(`<iframe title="Alert" allow="autoplay" src="${url.href}"></iframe>`);
  const frame=page.frameLocator('iframe'),source=frame.locator('.obs-overlay'),stage=frame.locator('.overlay-stage');
  await expect(source).toHaveAttribute('data-connected','true');
  await source.click();
  const fixed={...design,motion:'full',exit_animation:'iris',exit_ms:2200};
  await page.evaluate(({origin,fixed})=>document.querySelector('iframe')!.contentWindow!.postMessage({type:'mymio:overlay-design',appearance:fixed},origin),{origin:url.origin,fixed});
  await expect(source).toHaveAttribute('data-wrapper-design','true');
  await page.clock.install({time:new Date('2026-11-01T18:00:10Z')});
  await page.clock.pauseAt(new Date('2026-11-01T18:00:11Z'));
  const now=await page.evaluate(()=>Date.now()),id='last-words';
  const item={...donation,id,delivered_at:new Date(now).toISOString(),expires_at:new Date(now+8000).toISOString(),appearance:{...appearance,exit_animation:'none',exit_ms:0}};
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:item,outcome:{type:'donation_audio',id,audio_url:'/api/audio/long.wav',duration:8}}));
  await expect(stage).toHaveClass(/is-speaking/);
  await page.clock.fastForward(6000);
  await expect(stage).toHaveClass(/is-exiting/);
  await expect(stage).toHaveClass(/is-speaking/);
});
