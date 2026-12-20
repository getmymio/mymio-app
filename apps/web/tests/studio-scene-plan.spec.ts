import {expect, test, type Page} from '@playwright/test';
import {dirname, resolve} from 'node:path';
import {HEART, mockHeart} from './heart-fixture';
import {newVideoDraft} from '../src/lib/studio-video';

const id = 'd'.repeat(32), base = '/api/studio/video/sources', path = base+'/'+id;
const source = {id, name: 'Invite.webm', duration: 7, height: 180, width: 320, has_audio: false, media_url: path+'/media'};
const endpoint = HEART+path+'/scene-plan';
const first = {
  id: 1, start: .2, end: 3, before: .7, at: 1.2, after: 1.7, kind: 'region', selected: true, ai: true,
  title: 'Invite', quote: 'Invite a teammate.', focus: {x: .68, y: .32}, flags: [], hold: 2, fit: true,
};
const second = {
  ...first, id: 2, start: 2.7, end: 6.5, before: 3.2, at: 3.7, after: 4.2, selected: false, ai: false,
  flags: ['privacy'], title: 'Detail changes', quote: '', focus: null,
};

async function open(page: Page) {
  await mockHeart(page);
  await page.route(HEART+base, route => route.fulfill({json: {sources: [source]}}));
  await page.route(HEART+path, route => route.fulfill({json: source}));
  const draft = {...newVideoDraft(id), language: 'en', cues: [{start: .4, end: 2, text: first.quote}]};
  await page.addInitScript(({key, data}) => localStorage.setItem(key, JSON.stringify(data)),
    {key: 'mymio:studio-video:v1:'+HEART+':'+id, data: draft});
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/')+'?tool=video');
  await page.route('**/__scene_encoder.mjs', route => route.fulfill({contentType: 'text/javascript',
    path: resolve(dirname(require.resolve('mediabunny')), 'mediabunny.min.mjs')}));
  // A real, seekable source lets us check the preview timestamps and the hand-off
  // into the video compositor. Only the Heart response is mocked.
  const bytes = Buffer.from(await page.evaluate(async () => {
    const address = '/__scene_encoder.mjs';
    const m: typeof import('mediabunny') = await import(address);
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 180;
    const ctx = canvas.getContext('2d')!;
    const target = new m.BufferTarget();
    const output = new m.Output({format: new m.WebMOutputFormat(), target});
    const video = new m.CanvasSource(canvas, {codec: 'vp8', bitrate: 400000});
    output.addVideoTrack(video);
    await output.start();
    for (let frame=0; frame<70; frame++) {
      ctx.fillStyle = frame < 12 ? '#111' : '#eee';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await video.add(frame / 10, .1);
    }
    await output.finalize();
    return [...new Uint8Array(target.buffer!)];
  }));
  await page.route(HEART+source.media_url, route => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
    const start = Number(range?.[1] || 0), end = Math.min(Number(range?.[2] || bytes.length-1), bytes.length-1);
    const headers: Record<string, string> = {'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes'};
    if (range) headers['Content-Range'] = 'bytes '+start+'-'+end+'/'+bytes.length;
    return route.fulfill({status: range ? 206 : 200, contentType: 'video/webm', headers, body: bytes.subarray(start, end+1)});
  });
  await page.getByLabel('Recent recordings', {exact: true}).selectOption(id);
  await page.getByRole('button', {name: 'Product demo', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Product demo', exact: true});
  await dialog.getByText('Plan a walkthrough').click();
  return dialog;
}

test('review the suggested frames and add an edited, non-overlapping scene to Product demo', async ({page}) => {
  const dialog = await open(page);
  let sent: Record<string, unknown> | undefined;
  await page.route(endpoint, route => {
    sent = route.request().postDataJSON();
    return route.fulfill({json: {items: [first, second], notice: ''}});
  });
  await dialog.getByLabel(/What should the viewer learn/).fill('Invite');
  await dialog.getByLabel('Use local AI to rank matching quotes').check();
  await dialog.getByRole('button', {name: 'Find video scenes'}).click();
  await expect(dialog.getByText('Heard · Invite a teammate.')).toBeVisible();
  expect(sent).toMatchObject({target: 7, brief: 'Invite', use_ai: true, language: 'en', available: 24,
    cues: [{start: .4, end: 2, text: first.quote}]});
  const current = () => dialog.getByLabel(/^Review 0/).evaluate((v: HTMLVideoElement) => v.currentTime);
  await expect.poll(current).toBeCloseTo(1.7);
  await dialog.getByRole('button', {name: 'Before', exact: true}).click();
  await expect.poll(current).toBeCloseTo(.7);
  await dialog.getByLabel('Scene title', {exact: true}).fill('Send your first invite');
  await dialog.getByLabel('Next suggestion').click();
  await expect(dialog.getByText(/Check for private details/)).toBeVisible();
  const include = dialog.getByLabel('Reviewed, include');
  await expect(include).not.toBeChecked();
  await include.check();
  await expect(dialog.getByRole('button', {name: 'Add 2 scenes in order'})).toBeDisabled();
  await include.uncheck();
  await dialog.getByRole('button', {name: 'Add 1 scene in order'}).click();
  await expect(dialog.getByRole('button', {name: 'Step 1', exact: true})).toBeVisible();
  await dialog.getByRole('button', {name: 'Screens', exact: true}).click();
  await expect(dialog.getByLabel('Step caption')).toHaveValue('Send your first invite');
  await expect(dialog.getByLabel('Show ring')).toBeChecked();
});

test('stop a long scan and retry without losing the brief', async ({page}) => {
  const dialog = await open(page);
  let waiting = true;
  await page.route(endpoint+'/*', route => route.fulfill({json: {percent: 64, message: 'Looking for changes'}}));
  await page.route(endpoint, async route => {
    while (waiting && !page.isClosed()) await new Promise(resolve => setTimeout(resolve, 50));
    await route.fulfill({json: {items: [], notice: ''}});
  });
  const brief = dialog.getByLabel(/What should the viewer learn/);
  await brief.fill('Invite');
  await dialog.getByRole('button', {name: 'Find video scenes'}).click();
  await expect(dialog.getByText('Looking for changes')).toBeVisible();
  await dialog.getByRole('button', {name: 'Stop review'}).click();
  waiting = false;
  await expect(brief).toHaveValue('Invite');
  await dialog.getByRole('button', {name: 'Find video scenes'}).click();
  await expect(dialog.getByText('No matches', {exact: true})).toBeVisible();
  await dialog.getByRole('button', {name: 'Edit search'}).click();
  await expect(brief).toHaveValue('Invite');
});

test('a possible private line needs review and carries its cover into Screens', async ({page}) => {
  const dialog = await open(page);
  let readText = false;
  await page.route(endpoint, route => {
    readText = route.request().postDataJSON().read_text;
    return route.fulfill({json: {items: [{...second, covers: [{x: .2, y: .3, w: .4, h: .1}]}], notice: ''}});
  });
  await dialog.getByLabel('Read screen text on Windows').check();
  await dialog.getByRole('button', {name: 'Find video scenes'}).click();
  await expect(dialog.getByLabel('Cover detected lines when adding')).toBeChecked();
  expect(readText).toBe(true);
  await expect(dialog.getByRole('button', {name: 'Add 0 scenes in order'})).toBeDisabled();
  await dialog.getByLabel('Reviewed, include').check();
  await dialog.getByRole('button', {name: 'Add 1 scene in order'}).click();
  await expect(dialog.getByRole('button', {name: 'Step 1', exact: true})).toBeVisible();
  await dialog.getByRole('button', {name: 'Screens', exact: true}).click();
  await expect(dialog.getByText(/Undo last cover/)).toBeVisible();
});

test('picture review checks installation separately from the explicit download and scan', async ({page}) => {
  const dialog = await open(page);
  const vision = HEART+'/api/studio/video/scene-vision';
  let downloads = 0, visual = false;
  await page.route(vision, route => route.fulfill({json: {state: 'projector'}}));
  await page.route(vision+'/install', route => { downloads++; return route.fulfill({json: {state: 'ready'}}); });
  await page.route(endpoint, route => {
    visual = route.request().postDataJSON().visual;
    return route.fulfill({json: {items: [{...first, visual: 'match'}], notice: ''}});
  });
  await dialog.getByLabel(/What should the viewer learn/).fill('Invite');
  await dialog.getByLabel('Compare pictures with local AI').click();
  const install = dialog.getByRole('button', {name: /Install picture pack/});
  await expect(install).toBeVisible();
  expect(downloads).toBe(0);
  await install.click();
  await expect(dialog.getByLabel('Compare pictures with local AI')).toBeChecked();
  expect(downloads).toBe(1);
  await dialog.getByRole('button', {name: 'Find video scenes'}).click();
  await expect(dialog.getByText('The visual model suggests a match.')).toBeVisible();
  expect(visual).toBe(true);
});
