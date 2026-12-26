import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { startConfig } from '../src/lib/studio-clip-farm';
import { HEART, mockHeart } from './heart-fixture';

const id = 'd'.repeat(32), version = 'a'.repeat(32);
const sources = '/api/studio/video/sources', path = sources + '/' + id;
const sample = { id, name:'VOD.webm', duration:20, height:90, width:160, has_audio:false, media_url:path+'/media' };

async function open(page: Page, info: TestInfo, replay: boolean) {
  await mockHeart(page);
  const exe = process.env.MYMIO_FFMPEG || resolve('../../.runtime/bin/ffmpeg.exe');
  test.skip(!existsSync(exe), 'Set MYMIO_FFMPEG to run video preview tests.');
  const file = info.outputPath('vod.webm');
  execFileSync(exe, ['-v','error','-f','lavfi','-i','color=blue:s=160x90:r=5:d=20','-c:v','libvpx','-g','5',file]);
  const video = readFileSync(file);
  const png = await page.evaluate(() => {
    const swatch = document.createElement('canvas');
    swatch.width = swatch.height = 24;
    const ctx = swatch.getContext('2d')!;
    ctx.fillStyle = '#00ff00';
    ctx.fillRect(0,0,24,24);
    return swatch.toDataURL();
  });
  const entries = [
    {time:1,author:'Ola',platform:'twitch',text:'Witaj Pog Pog! pog broken remote'},
    {time:2,author:'Ala',platform:'kick',text:'Pog'},
  ];
  const settings = startConfig(sample.duration, 0);
  if (replay) settings.chat = {version,style:'twitch',offset:0,count:4,hold:15,position:'bottom-left',anonymous:false};
  const batch = {
    id:'c'.repeat(32),created_at:new Date().toISOString(),settings,language:'pl',total_windows:1,ai_windows:0,
    warnings:[],methods:[],cue_count:0,cues:[],clips:[{
      id:'b'.repeat(32),start:1,end:16,peak:4,title:'A moment',category:'trigger',score:90,ai:false,
      reason:'Test',signals:[],warnings:[],scenes:[{start:1,end:16,regions:{}}],spec:null,
      revision:0,files:null,status:'pending',
    }],
  };
  await page.route(HEART + sources, route => route.fulfill({json:{sources:[sample]}}));
  await page.route(HEART + path, route => route.fulfill({json:sample}));
  await page.route(HEART + path + '/media', route => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
    const start = range ? +range[1] : 0;
    const end = range?.[2] ? Math.min(+range[2], video.length - 1) : video.length - 1;
    const headers: Record<string, string> = { 'Accept-Ranges': 'bytes' };
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + video.length;
    return route.fulfill({status:range?206:200,headers,contentType:'video/webm',body:video.subarray(start,end+1)});
  });
  await page.route(HEART + path + '/clip-farm*', route => route.fulfill({json:{batch,history:[],last:null}}));
  let attached = replay;
  const external: string[] = [];
  await page.route('https://example.com/**', route => { external.push(route.request().url()); return route.abort(); });
  await page.route(HEART + path + '/clip-chat*', route => {
    if (route.request().method()==='POST') attached=true;
    return route.fulfill({json:{
      version:attached?version:'',recent_count:0,skipped:0,notice:'',
      entries:attached?entries:[],
      emotes:attached?{Pog:png,broken:'data:image/png;base64,AAAA',remote:'https://example.com/image.png'}:{},
    }});
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  await page.getByLabel('Recent recordings', {exact:true}).selectOption(id);
  await page.locator('.sve-library').getByRole('button',{name:'Clip Farm',exact:true}).click();
  const dialog = page.getByRole('dialog',{name:'Clip Farm',exact:true});
  await dialog.getByRole('button',{name:'Chat',exact:true}).click();
  return {dialog, external};
}

test('paused preview and chat list paint only exact Twitch emotes from the saved snapshot', async ({page},info) => {
  const {dialog,external} = await open(page,info,true);
  const rows=dialog.locator('.cf-message');
  await expect(rows).toHaveCount(2);
  await expect(rows.getByRole('img',{name:'Pog',exact:true})).toHaveCount(1,{timeout:3000});
  await expect(rows.first()).toContainText('Pog! pog broken remote');
  await expect(rows.last()).toContainText('Pog');
  await expect(dialog.getByText(/1 7TV emote/)).toBeVisible();
  await expect(dialog.locator('.cf-stage video')).toHaveJSProperty('paused',true);
  await expect.poll(async () => {
    const frame=await dialog.getByLabel('Clip preview').screenshot();
    return page.evaluate(async png => {
      const image=new Image();
      image.src='data:image/png;base64,'+png;
      await image.decode();
      const ctx=new OffscreenCanvas(image.width,image.height).getContext('2d')!;
      ctx.drawImage(image,0,0);
      const data=ctx.getImageData(0,0,image.width,image.height).data;
      for (let i=0;i<data.length;i+=4) if (data[i+1]>240 && data[i]<15 && data[i+2]<15) return true;
      return false;
    },frame.toString('base64'));
  }).toBe(true);
  expect(external).toEqual([]);
});

test('loading 7TV from a local chat export requires explicit opt-in', async ({page},info) => {
  const {dialog} = await open(page,info,false);
  const toggle=dialog.getByLabel('Load 7TV emotes');
  await expect(toggle).not.toBeChecked({timeout:3000});
  await toggle.check();
  await dialog.getByLabel('Chat export file',{exact:true}).setInputFiles({
    name:'stream.chat.json',mimeType:'application/json',buffer:Buffer.from('{"comments":[]}'),
  });
  const request=page.waitForRequest(r=>r.url().endsWith('/clip-chat') && r.method()==='POST');
  await dialog.getByRole('button',{name:'Import chat',exact:true}).click();
  expect((await request).postDataJSON().seven_tv).toBe(true);
  await expect(dialog.locator('.cf-message img')).toHaveCount(1);
});
