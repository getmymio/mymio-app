import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { startConfig, type Batch, type Candidate } from '../src/lib/studio-clip-farm';
import { HEART, mockHeart, silentWav } from './heart-fixture';

const sources = '/api/studio/video/sources';
const id = 'd'.repeat(32),
  path = sources + '/' + id;
const source = {
  id,
  name: 'Stream.webm',
  duration: 70,
  height: 180,
  width: 320,
  has_audio: true,
  media_url: path + '/media',
};
const farm = HEART + path + '/clip-farm';
const batchId = 'b'.repeat(32),
  scan = farm + '/' + batchId;

function candidate(key: string, title: string, start: number): Candidate {
  const end = start + 20;
  return {
    id: key.repeat(32),
    start,
    end,
    peak: start + 8,
    title,
    category: 'trigger',
    ai: false,
    score: 95,
    reason: 'Matched the requested phrase',
    signals: ['hey chat'],
    warnings: [],
    scenes: [{ start, end, regions: {} }],
    spec: null,
    status: 'pending',
    revision: 0,
    files: null,
  };
}

type ReviewMedia = { body: Buffer; track: number; type: string };
function streamMedia(page: Page, url: string, { body, type }: ReviewMedia) {
  return page.route(HEART + url, route => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
    const start = range ? +range[1] : 0;
    const end = range?.[2] ? Math.min(+range[2], body.length - 1) : body.length - 1;
    const headers: Record<string, string> = { 'Accept-Ranges': 'bytes' };
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + body.length;
    return route.fulfill({ status: range ? 206 : 200, headers, contentType: type, body: body.subarray(start, end + 1) });
  });
}

async function openScan(page: Page, resume = false, media?: ReviewMedia) {
  await mockHeart(page);
  await page.route(HEART + '/api/voice-import/config', route => route.fulfill({
    json: { runtime: { ready: true, models: ['whisper-base', 'silero-vad', 'distilhubert-ser', 'yamnet']
      .map(id => ({ id, ready: true })) } },
  }));
  const recording = media ? {
    ...source,
    timing_warning: 'Recording timestamps jump. Check sync before export.',
    video_codec: 'h264',
    audio_tracks: [
      { index: 0, title: 'Stream', language: '', codec: 'aac', sample_rate: 44100 },
      { index: 1, title: 'Mic', language: '', codec: 'opus', sample_rate: 48000 },
    ],
  } : source;
  if (media) await streamMedia(page, source.media_url, media);
  const batch: Batch = {
    id: batchId,
    created_at: new Date().toISOString(),
    settings: startConfig(source.duration, media?.track ?? 0),
    language: 'en',
    methods: [],
    total_windows: 1,
    ai_windows: 0,
    warnings: [],
    cue_count: 2,
    cues: [
      { start: 7, end: 9, text: 'Hey chat!' },
      { start: 37, end: 40, text: 'Hey chat, listen!' },
    ],
    clips: [candidate('a', 'Opening joke', 5), candidate('c', 'Late reaction', 35)],
  };
  const history = [{ id: batch.id, count: batch.clips.length, created_at: batch.created_at }];
  await page.route(HEART + sources, (route) => route.fulfill({ json: { sources: [recording] } }));
  await page.route(HEART + path, (route) => route.fulfill({ json: recording }));
  await page.route(farm + '*', (route) => route.fulfill({ json: { batch, history, last: null } }));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  if (!resume) await page.getByLabel('Recent recordings', { exact: true }).selectOption(id);
  await page.locator('.sve-library').getByRole('button', { name: 'Clip Farm', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Clip Farm', exact: true });
  await expect(dialog.getByRole('button', { name: 'Review · 2 left' })).toBeEnabled();
  return { batch, dialog };
}

function footage(info: TestInfo, track = 0) {
  const exe = process.env.MYMIO_FFMPEG || resolve('../../.runtime/bin/ffmpeg.exe');
  test.skip(!existsSync(exe), 'Set MYMIO_FFMPEG to run the playback tests.');
  const sample = info.outputPath('stream.webm');
  execFileSync(exe, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x36:r=5:d=70',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=70', '-map', '0:v', '-map', '1:a', '-map', '1:a',
    '-c:v', 'libvpx', '-g', '5', '-c:a', 'libopus', '-disposition:a:0', '0', '-disposition:a:1', 'default', sample,
  ]);
  return { body: readFileSync(sample), track, type: 'video/webm' };
}

const preview = path + '/clip-preview';

async function openScreens(page: Page, info: TestInfo) {
  const {dialog} = await openScan(page, false, footage(info));
  const png = await page.screenshot({ clip: {x: 0, y: 0, width: 40, height: 40} });
  await page.route(farm + '/screen-preview', route => route.fulfill({contentType: 'image/png', body: png}));
  await page.route(scan + '/clips/*', route => {
    const item = route.request().url().endsWith('c'.repeat(32))
      ? candidate('c', 'Late reaction', 35) : candidate('a', 'Opening joke', 5);
    return route.fulfill({json: {...item, ...route.request().postDataJSON(), revision: 1}});
  });
  await dialog.getByRole('button', {name: 'Screens', exact: true}).click({timeout: 4000});
  return {dialog, png};
}

test('clip screens preview the full sequence, keep source times and save each side independently', async ({page}, info) => {
  await page.setViewportSize({width:1280,height:760});
  const {dialog} = await openScreens(page, info);
  await dialog.getByLabel('Show intro screen').check();
  await dialog.getByLabel('Screen title', {exact: true}).fill('Świetny początek');
  await dialog.getByLabel('Screen duration').fill('0.5');
  await dialog.getByLabel('Screen transition').selectOption('cut');
  await expect(dialog.getByAltText('Intro screen preview')).toBeVisible();
  await dialog.getByRole('button', {name:'Edit outro'}).click();
  await dialog.getByLabel('Show outro screen').check();
  await dialog.getByLabel('Screen title', {exact: true}).fill('Do zobaczenia');
  await dialog.getByLabel('Screen duration').fill('1.5');
  await expect(dialog.getByAltText('Outro screen preview')).toBeVisible();
  const position = dialog.getByLabel('Sequence position');
  await expect(position).toHaveAttribute('max','22');
  await dialog.getByRole('button', {name:'Play sequence'}).click();
  await expect.poll(() => dialog.locator('video').evaluate((v:HTMLVideoElement) => !v.paused)).toBe(true);
  await dialog.getByRole('button', {name:'Pause sequence'}).click();
  await position.fill('20.2');
  await dialog.getByRole('button', {name:'Resume sequence'}).click();
  await expect(dialog.getByAltText('Outro screen preview')).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Play sequence'})).toBeVisible();
  expect(await dialog.locator('.cf-detail').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await dialog.getByRole('button',{name:'Cut',exact:true}).click();
  await dialog.getByRole('button',{name:'Reset cut & layout'}).click();
  const saved=page.waitForRequest(scan+'/clips/'+'a'.repeat(32));
  await dialog.getByRole('button',{name:/Accept A/}).click();
  expect((await saved).postDataJSON().spec).toMatchObject({
    start:5, end:25, intro:{title:'Świetny początek',duration:0.5,transition:'cut'},
    outro:{title:'Do zobaczenia',duration:1.5,transition:'fade'},
  });
  await dialog.getByRole('button',{name:'Screens',exact:true}).click();
  await expect(dialog.getByLabel('Show intro screen')).not.toBeChecked();
});

test('clip screens can upload art, recover from failures and copy just the outro', async ({page}, info) => {
  const {dialog,png}=await openScreens(page,info);
  await dialog.getByLabel('Show intro screen').check();
  await dialog.getByRole('button',{name:'Edit outro'}).click();
  await dialog.getByLabel('Show outro screen').check();
  const image='f'.repeat(64);
  let tries=0;
  await page.route(farm+'/screen-image',route=>++tries===1
    ? route.fulfill({status:400,json:{detail:'Unsupported picture'}})
    : route.fulfill({json:{image}}));
  const file={name:'art.png',mimeType:'image/png',buffer:png};
  await dialog.getByLabel('Screen image',{exact:true}).setInputFiles(file);
  await expect(dialog.getByText('Unsupported picture')).toBeVisible();
  await dialog.getByLabel('Screen image',{exact:true}).setInputFiles(file);
  await dialog.getByLabel('Image fit').selectOption('contain');
  await dialog.getByLabel('Show outro screen').uncheck();
  await dialog.getByLabel('Show outro screen').check();
  await expect(dialog.getByLabel('Image fit')).toHaveValue('contain');
  const saved=page.waitForRequest(scan+'/clips/'+'c'.repeat(32));
  await dialog.getByRole('button',{name:'Copy outro to unreviewed clips'}).click();
  const spec=(await saved).postDataJSON().spec;
  expect(spec.outro).toMatchObject({image,fit:'contain',enabled:true});
  expect(spec.intro).toBeUndefined();
  expect(spec.start).toBe(35);
});
test('subtitles use timed words, preserve overrides and export placement and transitions', async ({page},info)=>{
  const {dialog}=await openScan(page,false,footage(info));
  await dialog.getByRole('button',{name:'Subtitles',exact:true}).click();
  await dialog.getByLabel('Show subtitles in video').check();
  await dialog.getByRole('button',{name:'Style & motion'}).click();
  await dialog.getByRole('button',{name:'Top left',exact:true}).click();
  await dialog.getByLabel('Word animation').selectOption('highlight');
  await dialog.getByLabel('Line transition', {exact:true}).selectOption('rise');
  await dialog.getByRole('button',{name:'Words & timing'}).click();
  await dialog.getByRole('button',{name:'Select word Hey',exact:true}).click();
  await dialog.getByLabel('Selected word effect').selectOption('underline');
  await dialog.getByLabel('Selection start',{exact:true}).fill('0:07.25');
  await dialog.getByLabel('Selection start',{exact:true}).press('Enter');
  await dialog.getByLabel('This line transition').selectOption('zoom');
  await dialog.getByRole('button',{name:'Style & motion'}).click();
  await dialog.getByRole('button',{name:'Play line',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Pause clip'})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Play clip'})).toBeVisible();
  await expect.poll(()=>dialog.getByLabel('Clip position').evaluate((input:HTMLInputElement)=>+input.value)).toBeCloseTo(9,1);
  await dialog.getByRole('button',{name:'Words & timing'}).click();
  await dialog.getByRole('button',{name:'Select word Hey',exact:true}).click();
  await dialog.getByRole('button',{name:'Style & motion'}).click();
  await expect.poll(async () => {
    const frame=await dialog.getByLabel('Clip preview').screenshot();
    return page.evaluate(async (png) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + png;
      await image.decode();
      const ctx = new OffscreenCanvas(image.width,image.height).getContext('2d')!;
      ctx.drawImage(image,0,0);
      const pixels=ctx.getImageData(0,0,image.width/2,image.height/3).data;
      for (let i=0;i<pixels.length;i+=4) if(pixels[i]>170 && pixels[i+1]>150 && pixels[i+2]<120) return true;
      return false;
    },frame.toString('base64'));
  }).toBe(true);
  const target=scan+'/clips/'+'a'.repeat(32);
  await page.route(target,route=>route.fulfill({json:{...candidate('a','Opening joke',5),...route.request().postDataJSON(),revision:1}}));
  const saved=page.waitForRequest(target);
  await dialog.getByRole('button',{name:/Accept A/}).click();
  const sub=(await saved).postDataJSON().spec.subtitles;
  expect(sub).toMatchObject({enabled:true,position:'top-left',transition:'rise',effect:'highlight'});
  expect(sub.lines).toHaveLength(1);
  expect(sub.lines[0]).toMatchObject({transition:'zoom',words:[{text:'Hey',effect:'underline',start:7.25},{text:'chat!',end:9}]});
});

test('manual subtitles, clip-relative file import and multiword edits stay on this cut',async({page})=>{
  const {dialog}=await openScan(page);
  await dialog.getByRole('button',{name:'Subtitles',exact:true}).click();
  await dialog.getByLabel('Show subtitles in video').check();
  await dialog.getByText('Add or import lines',{exact:true}).click();
  await dialog.getByLabel('Subtitle file for this clip').setInputFiles({
    name:'test.srt',mimeType:'text/plain',buffer:Buffer.from('1\n00:00:01,000 --> 00:00:03,000\nŚwietny start gry!\n'),
  });
  await dialog.getByRole('button',{name:'Replace lines from file'}).click();
  await dialog.getByRole('button',{name:'Select word Świetny',exact:true}).click();
  await dialog.getByRole('button',{name:'Select word start',exact:true}).click({modifiers:['Shift']});
  await dialog.getByLabel('Selected word effect').selectOption('pop');
  await dialog.getByText('Add or import lines',{exact:true}).click();
  await dialog.getByLabel('New subtitle text').fill('Koniec meczu');
  await dialog.getByRole('button',{name:'Add line',exact:true}).click();
  const target=scan+'/clips/'+'a'.repeat(32);
  await page.route(target,route=>route.fulfill({json:{...candidate('a','Opening joke',5),...route.request().postDataJSON(),revision:1}}));
  const saved=page.waitForRequest(target);
  await dialog.getByRole('button',{name:'Save draft',exact:true}).click();
  const sub=(await saved).postDataJSON().spec.subtitles;
  expect(sub.lines).toHaveLength(2);
  expect(sub.lines[0].words).toMatchObject([{text:'Świetny',start:6,effect:'pop'},{text:'start',effect:'pop'},{text:'gry!',end:8}]);
  expect(sub.lines[1].words.map((w:{text:string})=>w.text)).toEqual(['Koniec','meczu']);
});

test('drag across the subtitle lane to style a range, undo and reuse this look on another cut',async({page})=>{
  await page.setViewportSize({width:1280,height:760});
  const {dialog}=await openScan(page);
  await dialog.getByRole('button',{name:'Subtitles',exact:true}).click();
  await dialog.getByLabel('Show subtitles in video').check();
  const lane=dialog.getByLabel('Subtitle timeline',{exact:true});
  const rect=(await lane.boundingBox())!;
  await page.mouse.move(rect.x+rect.width*.11,rect.y+8);
  await page.mouse.down();
  await page.mouse.move(rect.x+rect.width*.18,rect.y+8,{steps:5});
  await page.mouse.up();
  await expect(dialog.getByText(/2 words ·/)).toBeVisible();
  await dialog.getByLabel('Selected word effect').selectOption('hide');
  await dialog.getByRole('button',{name:'Undo subtitle edit'}).click();
  await expect(dialog.getByLabel('Selected word effect')).toHaveValue('');
  await dialog.getByRole('button',{name:'Redo subtitle edit'}).click();
  await expect(dialog.getByLabel('Selected word effect')).toHaveValue('hide');
  await dialog.getByRole('button',{name:'Style & motion'}).click();
  await dialog.getByRole('button',{name:'Punch',exact:true}).click();
  const applied=scan+'/clips/'+'c'.repeat(32);
  await page.route(scan+'/clips/*', route=>{
    const second=route.request().url()===applied;
    const item=second?candidate('c','Late reaction',35):candidate('a','Opening joke',5);
    return route.fulfill({json:{...item,...route.request().postDataJSON(),revision:1}});
  });
  const saved=page.waitForRequest(applied);
  await dialog.getByRole('button',{name:'Copy style to unreviewed clips'}).click();
  const sub=(await saved).postDataJSON().spec.subtitles;
  expect(sub.effect).toBe('pop');
  expect(sub.lines[0].words[0]).toMatchObject({start:37,text:'Hey'});
  expect(sub.lines[0].words[0].effect).toBeUndefined();
  expect(sub.lines[0].words.map((w:{text:string})=>w.text)).toEqual(['Hey','chat,','listen!']);
  expect(await dialog.locator('.cf-detail').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
});
test('replay imported chat in a clean recording, then save the chosen look and timing', async ({page}, info) => {
  const {dialog} = await openScan(page, false, footage(info));
  const version = '3'.repeat(32);
  await page.route(HEART + path + '/clip-chat*', route => {
    const attached = route.request().method() === 'POST' || route.request().url().includes('version=');
    return route.fulfill({ json: {
      version: attached ? version : '', recent_count: 0, skipped: 0, origin: 'file', notice: '',
      entries: attached ? [{ time: 11, author: 'Kasia', text: 'Cześć, świetna runda!', platform: 'kick' }] : [],
    } });
  });
  await dialog.getByRole('button', { name: 'Chat', exact: true }).click();
  await dialog.getByLabel('Chat export file', { exact: true }).setInputFiles({
    name: 'chat.txt', mimeType:'text/plain', buffer:Buffer.from('[00:00:11] Kasia: Cześć, świetna runda!'),
  });
  await dialog.getByRole('button', { name: 'Import chat', exact: true }).click();
  await expect(dialog.getByText('Cześć, świetna runda!', {exact:true})).toBeVisible();
  await dialog.getByRole('button', { name: 'Go to highlight' }).click();
  for (const style of ['Twitch','YouTube','Kick','X','Instagram','TikTok']) {
    await dialog.getByRole('button',{name:style,exact:true}).click();
    await expect(dialog.getByRole('button',{name:style,exact:true})).toHaveAttribute('aria-pressed','true');
  }
  await dialog.getByLabel('Hide usernames').check();
  await dialog.getByLabel('Chat offset in seconds').fill('1.5');
  // The preview draws a cross-origin video. Inspect the displayed pixels instead of reading its canvas.
  await expect.poll(async () => {
    const frame = await dialog.getByLabel('Clip preview').screenshot();
    return page.evaluate(async (png) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + png;
      await image.decode();
      const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      const data = ctx.getImageData(0, 0, image.width, image.height).data;
      for (let i=0; i<data.length; i+=4) if(data[i]>240 && data[i+1]<85 && data[i+2]<150) return true;
      return false;
    }, frame.toString('base64'));
  }).toBe(true);
  const decision = scan+'/clips/'+'a'.repeat(32);
  await page.route(decision, route => route.fulfill({json:{...candidate('a','Opening joke',5), ...route.request().postDataJSON(),revision:1}}));
  const submitted=page.waitForRequest(decision);
  await dialog.getByRole('button',{name:/Accept A/}).click();
  expect((await submitted).postDataJSON().spec.chat).toMatchObject({version,style:'tiktok',offset:1.5,anonymous:true});
});

test('removing all saved chat requires confirmation and switches off the overlay', async ({ page }) => {
  const { dialog } = await openScan(page);
  let deleted = false;
  await page.route(HEART + path + '/clip-chat*', route => {
    if (route.request().method() === 'DELETE') deleted = true;
    return route.fulfill({ json: {
      version: deleted ? '' : '4'.repeat(32), recent_count: 0, skipped: 0, notice: '',
      entries: deleted ? [] : [{ time: 11, author: 'Ola', text: 'Cudownie!', platform: 'twitch' }],
    } });
  });
  await dialog.getByRole('button', { name:'Chat', exact:true }).click();
  await dialog.getByRole('button', { name:/Use saved chat/ }).click();
  await dialog.getByText('Change chat source').click();
  await dialog.getByRole('button', { name:'Clear saved chats' }).click();
  expect(deleted).toBe(false);
  await dialog.getByRole('button', { name:'Delete all saved chats' }).click();
  await expect(dialog.getByLabel('Show chat in export')).toHaveCount(0);
  await expect(dialog.getByLabel('Chat export file', { exact: true })).toBeVisible();
  expect(deleted).toBe(true);
});

test('switching to Polish starts fresh speech analysis and offers higher accuracy tools', async ({page})=>{
  const {dialog}=await openScan(page);
  const models=['whisper-base','whisper-large-v3','whisper-large-v3-turbo','silero-vad','distilhubert-ser','yamnet'];
  await page.route(HEART+'/api/voice-import/config',route=>route.fulfill({json:{runtime:{ready:true,
    models:models.map(id=>({id,ready:id==='whisper-base'||id==='silero-vad',name:id,size_bytes:1000000}))}}}));
  await dialog.getByRole('button',{name:'Scan',exact:true}).click();
  await dialog.getByLabel('Speech language').selectOption('pl');
  await expect(dialog.getByLabel('Captions',{exact:true})).toHaveValue('auto');
  await expect(dialog.getByRole('button',{name:'Happiness',exact:true})).toBeVisible();
  await dialog.getByText('Speech and emotion models',{exact:true}).click();
  await expect(dialog.getByText(/Whisper Large v3/, {exact:false}).first()).toBeVisible();
  await page.route(HEART+'/api/voice-import/runtime/install',route=>route.fulfill({json:{id:'c'.repeat(32),status:'queued'}}));
  const submitted=page.waitForRequest(HEART+'/api/voice-import/runtime/install');
  await dialog.getByRole('button',{name:/Install voice emotions/}).click();
  expect((await submitted).postDataJSON()).toEqual({model_ids:['distilhubert-ser']});
});
async function previewJob(page: Page, result: { offset: number; end: number; audio_track: number }) {
  const job = { id: 'e'.repeat(32), kind: 'studio_video_farm', status: 'queued' };
  await page.route(HEART + preview, route => route.fulfill({ json: job }));
  await page.route(HEART + '/api/jobs/' + job.id, route => route.fulfill({
    json: { ...job, status: 'complete', result: { ...result, preview_url: preview + '/ready' } },
  }));
}

test('track 1 preview keeps the playhead in source seconds when browser audio defaults to another track', async ({ page }, info) => {
  const media = footage(info);
  const { dialog } = await openScan(page, false, media);
  const video = dialog.locator('video');
  await dialog.getByRole('button', { name: 'Go to highlight' }).click();
  await expect(video).toHaveJSProperty('currentTime', 13);
  await previewJob(page, { offset: 5, end: 25, audio_track: 0 });
  await streamMedia(page, preview + '/ready', media);
  const action = dialog.getByRole('button', { name: /preview.*track 1/i });
  await expect(action).toBeVisible();
  const submitted = page.waitForRequest(HEART + preview);
  await action.click();
  expect((await submitted).postDataJSON()).toEqual({ start: 5, end: 25, audio_track: 0 });
  await expect(video).toHaveAttribute('src', HEART + preview + '/ready');
  await expect(video).toHaveJSProperty('currentTime', 8);
  await expect(dialog.getByLabel('Clip position')).toHaveValue('13');
  await page.keyboard.press('ArrowRight');
  await expect(video).toHaveJSProperty('currentTime', 9);
});

for (const stale of [{ audio_track: 0, end: 25 }, { audio_track: 1, end: 20 }]) {
  test('review rejects a completed preview for ' + (stale.audio_track ? 'a shorter cut' : 'the wrong audio track'), async ({ page }, info) => {
    const { dialog } = await openScan(page, false, footage(info, 1));
    await previewJob(page, { offset: 5, ...stale });
    await dialog.getByRole('button', { name: /preview.*track 2/i }).click();
    await expect(dialog.getByRole('alert')).toContainText(/preview/i);
    await expect(dialog.locator('video')).toHaveAttribute('src', HEART + source.media_url);
    await expect(dialog.getByRole('button', { name: /preview.*track 2/i })).toBeEnabled();
  });
}

test('audio-only decode offers a compatible preview and lets the user recover from preview failure', async ({ page }, info) => {
  const media = footage(info);
  const { dialog } = await openScan(page, false, { body: silentWav(30), type: 'audio/wav', track: 0 });
  await expect(dialog.locator('video')).toHaveJSProperty('videoWidth', 0);
  await expect(dialog.getByRole('button', { name: 'Play clip' })).toBeDisabled();
  await previewJob(page, { offset: 5, end: 25, audio_track: 0 });
  await page.route(HEART + preview + '/ready', route => route.fulfill({ status: 404 }));
  await dialog.getByRole('button', { name: /prepare compatible preview/i }).click();
  const retry = dialog.getByRole('button', { name: /retry.*preview/i });
  await expect(retry).toBeEnabled();
  await streamMedia(page, preview + '/ready', media);
  await retry.click();
  await expect(dialog.locator('video')).toHaveJSProperty('videoWidth', 64);
  await dialog.getByRole('button', { name: 'Go to highlight' }).click();
  await expect(dialog.locator('video')).toHaveJSProperty('currentTime', 8);
  await dialog.getByRole('button', { name: 'Play clip' }).click();
  await expect(dialog.getByRole('button', { name: 'Pause clip' })).toBeVisible();
});

test('hiding the review pauses playback before the animation loop can be suspended', async ({ page }, info) => {
  const { dialog } = await openScan(page, false, footage(info));
  await dialog.getByRole('button', { name: 'Play clip' }).click();
  await expect(dialog.getByRole('button', { name: 'Pause clip' })).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(dialog.locator('video')).toHaveJSProperty('paused', true);
  await expect(dialog.getByRole('button', { name: 'Play clip' })).toBeVisible();
});

test('the outro transition previews at the seam, without replaying the whole clip',async({page},info)=>{
  const {dialog}=await openScreens(page,info);
  const button=(name:string)=>dialog.getByRole('button',{name,exact:true});
  await button('Edit outro').click();
  await dialog.getByLabel('Show outro screen').check();
  await dialog.getByLabel('Screen transition').selectOption('slideleft');
  await dialog.getByLabel('Transition duration (seconds)').fill('0.5');
  await button('Preview transition').click();
  await expect.poll(async()=>Number(await dialog.getByLabel('Sequence position').inputValue())).toBeGreaterThan(19);
  await expect(button('Resume sequence')).toBeVisible();
  const position = Number(await dialog.getByLabel('Sequence position').inputValue());
  expect(position).toBeGreaterThan(20);
  expect(position).toBeLessThan(21);
  const save=page.waitForRequest(r=>r.url().startsWith(scan+'/clips/'));
  await button('Save draft').click();
  expect((await save).postDataJSON().spec.outro).toMatchObject({transition:'slideleft',transition_seconds:.5});
});

test('clip looks, motion, transition and audio can be auditioned and saved together',async({page},info)=>{
  const {dialog}=await openScan(page,false,footage(info));
  const button=(name:string)=>dialog.getByRole('button',{name,exact:true});
  await button('Effects').click();
  await button('Noir').click();
  await dialog.getByLabel('Look strength').fill('0.65');
  await button('Punch in').click();
  await dialog.getByLabel('Clip position').fill('9');
  await button('Set at playhead').click();
  await button('Split here').click();
  await button('Iris').click();
  await dialog.getByLabel('Scene transition duration').fill('0.6');
  await button('Before').click();
  await button('After').click();
  await button('Audio').click();
  await dialog.getByLabel('Clip volume').fill('65');
  await dialog.getByLabel('Fade in',{exact:true}).fill('0.4');
  await reopen(page);
  await expect(dialog.getByLabel('Clip volume')).toHaveValue('65');
  await button('Effects').click();
  await expect(button('Noir')).toHaveAttribute('aria-pressed','true');
  await expect(button('Iris')).toHaveAttribute('aria-pressed','true');
  await page.route(scan+'/clips/*',route=>route.fulfill({json:{...candidate('a','Opening joke',5),...route.request().postDataJSON(),revision:1}}));
  const saved=page.waitForRequest(r=>r.url().startsWith(scan+'/clips/'));
  await button('Save draft').click();
  const {audio,effects,scenes}=(await saved).postDataJSON().spec;
  expect(audio).toMatchObject({volume:.65,fade_in:.4});
  expect(effects).toMatchObject({look:'noir',strength:.65,motion:'punch',cue:9,transition:'iris',transition_seconds:.6});
  expect(scenes).toHaveLength(2);
});

test('camera layout can add a tracked inset, adjust its placement and save it for another scan',async({page})=>{
  const {dialog}=await openScan(page);
  const button=(name:string)=>dialog.getByRole('button',{name,exact:true});
  await button('Layout').click();
  await button('Two cameras').click();
  await button('Add layer').click();
  await button('Add Camera 2').click();
  await expect(dialog.getByLabel('Follow motion')).toBeChecked();
  await button('Place bottom left').click();
  await dialog.getByLabel('Layer zoom').fill('1.6');
  await dialog.getByText('Position and size',{exact:true}).click();
  await dialog.getByLabel('Layer width (%)',{exact:true}).fill('33');
  await dialog.getByLabel('Layer width (%)',{exact:true}).press('Enter');
  await button('Duplicate layer').click();
  await dialog.getByLabel('Follow motion').uncheck();
  await button('Move layer back').click();
  await dialog.getByText('Save as preset',{exact:true}).click();
  await dialog.getByLabel('Preset name').fill('Commentary');
  await button('Save preset').click();
  await reopen(page);
  await expect(button('3 · Camera 2')).toHaveAttribute('aria-pressed','true');
  await page.route(scan+'/clips/*',route=>route.fulfill({json:{...candidate('a','Opening joke',5),...route.request().postDataJSON(),revision:1}}));
  const saved=page.waitForRequest(r=>r.url().startsWith(scan+'/clips/'));
  await button('Save draft').click();
  const {panels}=(await saved).postDataJSON().spec;
  expect(panels).toHaveLength(4);
  expect(panels[2]).toMatchObject({source:'camera2',follow:false,zoom:1.6,w:.33});
  expect(panels[3]).toMatchObject({source:'camera2',zoom:1.6,x:.04,w:.33});
  await button('Scan').click();
  await button('Commentary').click();
  const request=page.waitForRequest(r=>r.method()==='POST'&&r.url()===farm);
  await button('Find clips').click();
  expect((await request).postDataJSON().custom_panels).toEqual(panels);
});

test('camera keyframes can be placed without dragging and survive a split, merge and reload',async({page},info)=>{
  const {dialog}=await openScan(page,false,footage(info));
  const button=(name:string)=>dialog.getByRole('button',{name,exact:true});
  await button('Layout').click();
  await button('Camera only').click();
  await button('Set up Camera 1').click();
  await dialog.getByText('Source box · position and size').click();
  await button('Insert centered box').click();
  await button('Add keyframe').click();
  await dialog.getByLabel('Clip position').fill('12');
  const x=dialog.getByLabel('Source left (%)',{exact:true});
  await x.fill('40');
  await x.press('Enter');
  await expect(dialog.getByText('2 points',{exact:true})).toBeVisible();
  await button('Split scene here').click();
  await button('Merge into previous').click();
  await reopen(page);
  await expect(button('Freeze here')).toBeVisible();
  await page.route(scan+'/clips/*',route=>route.fulfill({json:{...candidate('a','Opening joke',5),...route.request().postDataJSON(),revision:1}}));
  const saved=page.waitForRequest(r=>r.url().startsWith(scan+'/clips/'));
  await button('Save draft').click();
  const {scenes}=(await saved).postDataJSON().spec;
  expect(scenes).toHaveLength(1);
  expect(scenes[0].camera_tracks.camera).toEqual(expect.arrayContaining([
    expect.objectContaining({time:5,x:.25}),expect.objectContaining({time:12,x:.4})]));
});

test('camera placement can be dragged and corner resized on the scan diagram before finding clips',async({page})=>{
  const {dialog}=await openScan(page);
  const button=(name:string)=>dialog.getByRole('button',{name,exact:true});
  await button('Scan').click();
  await button('Floating cam').click();
  await dialog.getByText(/Customize layout ·/).click();
  const layer=button('Select layer 2');
  await dialog.locator('.cf-wire').scrollIntoViewIfNeeded();
  const original=(await layer.boundingBox())!;
  await page.mouse.move(original.x+original.width/2,original.y+original.height/2);
  await page.mouse.down();
  await page.mouse.move(original.x,original.y+original.height*1.5,{steps:4});
  await page.mouse.up();
  const moved=(await layer.boundingBox())!;
  expect(moved.x).toBeLessThan(original.x-8);
  expect(moved.y).toBeGreaterThan(original.y+8);
  const grip=(await layer.locator('[data-corner="se"]').boundingBox())!;
  await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2);
  await page.mouse.down();
  await page.keyboard.down('Shift');
  await page.mouse.move(grip.x+grip.width/2+11,grip.y+grip.height/2,{steps:3});
  await page.mouse.up();
  await page.keyboard.up('Shift');
  const resized=(await layer.boundingBox())!;
  expect(resized.width).toBeGreaterThan(moved.width+8);
  expect(resized.height/resized.width).toBeCloseTo(moved.height/moved.width,2);
  const request=page.waitForRequest(r=>r.method()==='POST'&&r.url()===farm);
  await button('Find clips').click();
  const panels=(await request).postDataJSON().custom_panels;
  expect(panels[1].source).toEqual('camera');
  expect(panels[1].x).toBeCloseTo(.42,1);
  expect(panels[1].w).toBeGreaterThan(.36);
});

test('camera tracking uses the selected source scene and keeps the existing layout',async({page},info)=>{
  const {dialog}=await openScan(page,false,footage(info));
  const button=(name:string)=>dialog.getByRole('button',{name,exact:true});
  await button('Layout').click();
  await button('Two cameras').click();
  await button('2 · Camera 2').click();
  await button('Set up Camera 2').click();
  await expect(button('Camera 2')).toHaveAttribute('aria-pressed','true');
  const canvas=dialog.getByLabel('Source picture');
  const b=(await canvas.boundingBox())!;
  await page.mouse.move(b.x+b.width*.6,b.y+b.height*.1);
  await page.mouse.down();
  await page.mouse.move(b.x+b.width*.9,b.y+b.height*.4);
  await page.mouse.up();
  await dialog.getByLabel('Tracking smoothing').fill('0.7');
  await page.route(scan+'/clips/*',route=>route.fulfill({json:{...candidate('a','Opening joke',5),...route.request().postDataJSON(),revision:1}}));
  await page.route(scan+'/clips/*/frame',route=>route.fulfill({status:400,json:{detail:'Received'}}));
  const path=page.waitForRequest(r=>r.url().endsWith('/frame'));
  await button('Track Camera 2').click();
  const payload=(await path).postDataJSON();
  expect(payload).toMatchObject({revision:1,channel:'camera2',scene_index:0,smoothing:0.7});
  expect(payload.target.x).toBeCloseTo(.6,2);
  expect(payload.target.w).toBeCloseTo(.3,2);
});

test('the recording warning stays visible and codecs follow the active scan or review track', async ({ page }) => {
  const { dialog } = await openScan(page, false, { body: silentWav(30), type: 'audio/wav', track: 0 });
  await expect(dialog.getByText(/Recording timestamps jump/)).toBeVisible();
  await expect(dialog.getByText(/H264 · AAC 44\.1 kHz/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Scan', exact: true }).click();
  await expect(dialog.getByText(/Recording timestamps jump/)).toBeVisible();
  await dialog.getByLabel('Stream audio').selectOption('1');
  await expect(dialog.getByText(/H264 · OPUS 48 kHz/)).toBeVisible();
  await dialog.getByRole('button', { name: /Review · 2 left/ }).click();
  await expect(dialog.getByText(/H264 · AAC 44\.1 kHz/)).toBeVisible();
});

async function reopen(page: Page) {
  await page.reload();
  await page.locator('.sve-library').getByRole('button', { name: 'Clip Farm' }).click();
}

async function twitchForm(page:Page) {
  const {dialog}=await openScan(page);
  await dialog.getByRole('button',{name:'Scan',exact:true}).click();
  const version='1'.repeat(32);
  await page.route(HEART+path+'/clip-chat*',route=>{
    const active= route.request().method()==='POST'||route.request().url().includes('version=');
    return route.fulfill({json:{version:active ? version:'',recent_twitch_count:2, recent_count:3,notice:'',skipped:0,
      entries:active ? ['Viewer1','Viewer2'].map((author,i)=>({author,platform:'twitch',text:'KEKW',time:12+i})):[]}});
  });
  await page.route(farm,route=>route.request().method()==='POST'
    ? route.fulfill({status:400,json:{detail:'Test received scan'}}) : route.fallback());
  return {dialog,version};
}

test('Twitch scan finds moments without speech setup or putting messages in the video',async({page})=>{
  const {dialog,version}=await twitchForm(page);
  await dialog.getByRole('button',{name:'Twitch chat only',exact:true}).click({timeout:4000});
  const submit=dialog.getByRole('button',{name:'Find clips',exact:true});
  await expect(submit).toBeDisabled();
  await expect(dialog.getByLabel('Captions',{exact:true})).toHaveCount(0);
  await dialog.getByLabel('Twitch chat file').setInputFiles({name:'chat.txt',mimeType:'text/plain',buffer:Buffer.from('[00:00:12] Viewer1: KEKW')});
  const uploaded=page.waitForRequest(r=>r.url().endsWith('/clip-chat')&&r.method()==='POST');
  await dialog.getByRole('button',{name:'Import Twitch chat'}).click();
  expect((await uploaded).postDataJSON()).toMatchObject({kind:'file',twitch_only:true});
  await expect(dialog.getByText(/2 Twitch messages/)).toBeVisible();
  await dialog.getByLabel('Minimum viewers').fill('1');
  await dialog.getByLabel('Reaction delay').fill('4');
  await dialog.getByRole('button',{name:'Custom words',exact:true}).click();
  await dialog.getByLabel('Chat keywords').fill('ale akcja, PogU');
  await reopen(page);
  await expect(dialog.getByLabel('Chat keywords')).toHaveValue('ale akcja, PogU');
  const received=page.waitForRequest(r=>r.url()===farm&&r.method()==='POST');
  await submit.click();
  const payload=(await received).postDataJSON();
  expect(payload).toMatchObject({categories:[],transcribe:false,use_ai:false,reactions:false,
    chat_scan:{version,mode:'only',min_viewers:1,delay:4,phrases:['ale akcja','PogU']}});
  expect(payload.chat_scan.signals).toContain('custom');
  expect(payload.chat).toBeFalsy();
  expect(JSON.stringify(payload)).not.toContain('Viewer1');
});

test('Twitch scan combines recent chat with recording evidence and keeps overlay opt-in',async({page})=>{
  const {dialog,version}=await twitchForm(page);
  await dialog.getByRole('button',{name:'Recording + Twitch',exact:true}).click({timeout:4000});
  await dialog.getByLabel('Twitch chat source').selectOption('recent');
  await dialog.getByRole('button',{name:'Pull Twitch chat'}).click();
  await expect(dialog.getByText(/2 Twitch messages/)).toBeVisible();
  await dialog.getByLabel('Show Twitch chat in clips').check();
  await dialog.getByLabel('Chat sync (s)').fill('1.5');
  const received=page.waitForRequest(r=>r.url()===farm&&r.method()==='POST');
  await dialog.getByRole('button',{name:'Find clips',exact:true}).click();
  const payload=(await received).postDataJSON();
  expect(payload.chat_scan).toMatchObject({version,mode:'combined',offset:1.5});
  expect(payload.chat).toMatchObject({version,style:'twitch',offset:1.5});
  expect(payload.categories).toContain('joke');
  await dialog.getByText('Test received scan').waitFor();
  await dialog.getByRole('button',{name:'Recording only',exact:true}).click();
  const previous=page.waitForRequest(r=>r.url()===farm&&r.method()==='POST');
  await dialog.getByRole('button',{name:'Find clips',exact:true}).click();
  expect((await previous).postDataJSON().chat_scan).toBeFalsy();
});

test('Twitch scan reuses saved chat, validates custom searches and forgets cleared versions',async({page})=>{
  const {dialog,version}=await twitchForm(page);
  let deleted=false;
  await page.route(HEART+path+'/clip-chat*',route=>{
    if(route.request().method()==='DELETE')deleted=true;
    return route.fulfill({json:{version:deleted?'':version,notice:'',recent_twitch_count:0,recent_count:0,skipped:0,
      entries:deleted?[]:['a','b'].map((author,i)=>({author,platform:'twitch',text:'!clip',time:i+3}))}});
  });
  await dialog.getByRole('button',{name:'Twitch chat only',exact:true}).click();
  await dialog.getByRole('button',{name:/Use saved Twitch chat/}).click();
  const submit=dialog.getByRole('button',{name:'Find clips',exact:true});
  await expect(submit).toBeEnabled();
  await dialog.getByRole('button',{name:'Custom words'}).click();
  await expect(submit).toBeDisabled();
  await dialog.getByLabel('Chat keywords').fill('wow');
  await expect(submit).toBeEnabled();
  await dialog.getByLabel('Show Twitch chat in clips').check();
  await dialog.getByText('Change chat source',{exact:true}).click();
  await dialog.getByRole('button',{name:'Clear saved chats'}).click();
  await dialog.getByRole('button',{name:'Delete all saved chats'}).click();
  await expect(submit).toBeDisabled();
  await expect(dialog.getByText('Chat replay · Optional',{exact:true})).toBeVisible();
  await expect(dialog.getByLabel('Twitch chat file')).toBeVisible();
});

function subtitle(name: string) {
  return {
    name,
    mimeType: 'text/plain',
    buffer: Buffer.from('1\n00:00:06,000 --> 00:00:08,000\nSpójrzcie tutaj!\n'),
  };
}

test('Clip Farm accepts a TS stream from the recording picker even without a video MIME type', async ({ page }) => {
  await mockHeart(page);
  const recording = { ...source, name: 'Stream.TS' };
  await page.route(HEART + sources, route => route.fulfill({ json: { sources: [] } }));
  await page.route(HEART + '/api/studio/video/clip-recordings?name=Stream.TS', route =>
    route.fulfill({ status: 201, json: recording }));
  await page.route(farm + '*', route => route.fulfill({ json: { batch: null, history: [], last: null } }));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  await page.getByRole('button', { name: 'Clip Farm', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Clip Farm', exact: true });
  const picker = dialog.getByLabel('Upload stream recording');
  expect((await picker.getAttribute('accept'))?.split(',')).toContain('.ts');
  await picker.setInputFiles({ name: recording.name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(188, 0x47) });
  await expect(dialog.getByTitle(recording.name)).toBeVisible();
  await expect(dialog.getByLabel('Min seconds')).toBeVisible();
});

test('a scan in progress reopens with the original criteria and subtitle file', async ({ page }) => {
  const { dialog } = await openScan(page);
  await dialog.getByRole('button', { name: 'Scan', exact: true }).click();
  await dialog.getByLabel('Min seconds').fill('9');
  await dialog.getByLabel('Trigger phrases', { exact: true }).fill('spójrzcie tutaj');
  await dialog.locator('select').filter({ hasText: 'Upload SRT' }).selectOption('file');
  await dialog.getByLabel('Timed subtitle file').setInputFiles(subtitle('mecz.srt'));
  await expect(dialog.getByText(/mecz.srt/)).toBeVisible();
  await reopen(page);
  await expect(dialog.getByLabel('Min seconds')).toHaveValue('9');
  await expect(dialog.getByLabel('Trigger phrases', { exact: true })).toHaveValue('spójrzcie tutaj');
  await expect(dialog.getByText(/mecz.srt/)).toBeVisible();

  await dialog.getByRole('button', { name: 'Review · 2 left' }).click();
  await reopen(page);
  await expect(dialog.getByRole('heading', { name: 'Opening joke' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Scan', exact: true }).click();
  await expect(dialog.getByLabel('Min seconds')).toHaveValue('9');
  await expect(dialog.getByLabel('Trigger phrases', { exact: true })).toHaveValue('spójrzcie tutaj');
  await expect(dialog.getByText(/mecz.srt/)).toBeVisible();
});

test('a rejected subtitle replacement cannot bring back the previous file', async ({ page }) => {
  const { dialog } = await openScan(page);
  await dialog.getByRole('button', { name: 'Scan', exact: true }).click();
  await dialog.locator('select').filter({ hasText: 'Upload SRT' }).selectOption('file');
  const picker = dialog.getByLabel('Timed subtitle file');
  await picker.setInputFiles(subtitle('first.srt'));
  await expect(dialog.getByText(/first.srt/)).toBeVisible();
  await picker.setInputFiles({ ...subtitle('incomplete.srt'), buffer: Buffer.from('unfinished') });
  await expect(dialog.getByRole('alert')).toContainText('No timed lines found');
  await reopen(page);
  await expect(dialog.getByRole('button', { name: 'Choose subtitle file' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Find clips' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Choose an SRT or WebVTT file');
});

test('two tabs recover their own subtitles for the same recording', async ({ page, context }) => {
  const { dialog } = await openScan(page);
  const other = await context.newPage();
  const { dialog: second } = await openScan(other, true);
  for (const [tab, panel, name] of [
    [page, dialog, 'first.srt'],
    [other, second, 'second.srt'],
  ] as const) {
    await panel.getByRole('button', { name: 'Scan', exact: true }).click();
    await panel.locator('select').filter({ hasText: 'Upload SRT' }).selectOption('file');
    await panel.getByLabel('Timed subtitle file').setInputFiles(subtitle(name));
    await expect(panel.getByText(name, { exact: false })).toBeVisible();
    await reopen(tab);
    await expect(panel.getByText(name, { exact: false })).toBeVisible();
  }
  await reopen(page);
  await expect(dialog.getByText(/first.srt/)).toBeVisible();
});

test('an uncommitted clip layout survives refresh but never overrides a new revision', async ({ page }) => {
  const { dialog, batch } = await openScan(page);
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  await dialog.locator('.cf-list button').last().click();
  await button('Layout').click();
  await button('Two cameras').click();
  await reopen(page);
  await expect(button('Two cameras')).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.locator('.cf-list button[aria-current=true]')).toContainText('Late reaction');
  batch.clips[1].revision++;
  await reopen(page);
  await expect(dialog.locator('.cf-list button[aria-current=true]')).toContainText('Opening joke');
  await dialog.locator('.cf-list button').last().click();
  await button('Layout').click();
  await expect(button('Two cameras')).toHaveAttribute('aria-pressed', 'false');
});

test('A and R advance the review and only the accepted revision reaches export', async ({ page }) => {
  const { batch, dialog } = await openScan(page);
  const [first, second] = batch.clips;
  for (const clip of batch.clips) {
    await page.route(scan + '/clips/' + clip.id, (route) => {
      const { status, revision, spec } = route.request().postDataJSON();
      Object.assign(clip, { status, revision: revision + 1, spec });
      return route.fulfill({ json: clip });
    });
  }
  await expect(dialog.getByRole('heading', { name: first.title })).toBeVisible();
  await page.keyboard.press('a');
  await expect(dialog.getByRole('heading', { name: second.title })).toBeVisible();
  await page.keyboard.press('r');
  await expect(dialog.getByRole('heading', { name: '1 accepted · 1 rejected' })).toBeVisible();
  expect(first).toMatchObject({
    status: 'accepted',
    revision: 1,
    spec: { start: first.start, end: first.end },
  });
  expect(second.status).toBe('rejected');
  await expect(dialog.getByText(second.title)).toHaveCount(0);

  const job = { id: 'e'.repeat(32), kind: 'studio_video_farm', status: 'queued' };
  await page.route(scan + '/export', (route) => route.fulfill({ json: job }));
  await page.route(HEART + '/api/jobs/' + job.id, (route) => {
    first.files = { job: job.id, srt: true };
    return route.fulfill({ json: { ...job, status: 'complete', result: { batch_id: batch.id, count: 1 } } });
  });
  const exported = page.waitForRequest(scan + '/export');
  await dialog.getByRole('button', { name: 'Export 1 clip' }).click();
  expect((await exported).postDataJSON()).toEqual({ revisions: { [first.id]: 1 } });
  for (const name of ['MP4', 'SRT']) {
    await expect(dialog.getByRole('link', { name })).toHaveAttribute(
      'href',
      scan + '/files/' + first.id + '/' + name.toLowerCase()
    );
  }
});

test('Find by phrase searches saved captions without starting another transcription', async ({ page }) => {
  const { dialog } = await openScan(page);
  await dialog.getByRole('button', { name: 'Scan', exact: true }).click();
  await dialog.getByRole('button', { name: 'Find by phrase' }).click();
  const phrases = dialog.getByLabel('Trigger phrases', { exact: true });
  await expect(phrases).toBeFocused();
  await phrases.fill('   ');
  await dialog.getByRole('button', { name: 'Find clips' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Enter at least one phrase');
  await phrases.fill('hey chat, listen');
  await page.route(farm, (route) => route.fulfill({ json: { id: 'f'.repeat(32), status: 'queued' } }));
  const rescan = page.waitForRequest(farm);
  await dialog.getByRole('button', { name: 'Find clips' }).click();
  expect((await rescan).postDataJSON()).toMatchObject({
    categories: ['trigger'],
    triggers: ['hey chat', 'listen'],
    transcribe: false,
    reuse_captions: batchId,
    captions: [],
  });
});
