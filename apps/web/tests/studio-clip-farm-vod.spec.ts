import { expect, test, type Page } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';

const root = HEART + '/api/studio/video';
const id = 'a'.repeat(32), version = 'b'.repeat(32), job = 'd'.repeat(32);
const source = root + '/sources/' + id;
const url = 'https://www.twitch.tv/videos/123456?t=1m30s';

async function open(page: Page, wait = false) {
  await mockHeart(page);
  const requests: unknown[] = [];
  let cancelled = false;
  await page.route(root + '/sources', r => r.fulfill({ json: {sources: []} }));
  await page.route(root + '/clip-twitch', r => {
    requests.push(r.request().postDataJSON());
    return r.fulfill({ status: 202, json: {id: job, status: 'queued'} });
  });
  await page.route(HEART + '/api/jobs/' + job, r => r.fulfill({ json: {
    id: job, kind: 'studio_video_twitch', status: cancelled ? 'cancelled' : wait ? 'running' : 'complete',
    message: cancelled ? 'Twitch import stopped.' : 'Saving 7TV emotes.', progress: 91,
    result: wait ? null : {source_id: id, source_ids: [id]},
  }}));
  await page.route(root + '/jobs/' + job + '/cancel', r => {
    cancelled = true;
    return r.fulfill({ json: {ok: true} });
  });
  await page.route(source, r => r.fulfill({ json: {
    id, name: 'Twitch session.mp4', media_url: '/api/studio/video/sources/' + id + '/media',
    duration: 150, width: 640, height: 360, has_audio: true,
    twitch: {vod_id: '123456', start: 90, end: 240, chat_version: version, message_count: 2, emote_count: 1},
  }}));
  await page.route(source + '/clip-farm', r => r.fulfill({ json: { batch: null, history: [], last: null } }));
  await page.route(source + '/clip-chat*', r => r.fulfill({ json: {
    version, entries: [0, 2].map(time => ({author:'viewer', text:'wow', platform:'twitch', time})),
    skipped: 0, notice:'', recent_count:0,
  }}));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  await page.getByRole('button', {name:'Clip Farm', exact:true}).click();
  const panel = page.getByRole('dialog', {name:'Clip Farm', exact:true});
  await panel.getByRole('button', {name:'YouTube or Twitch link', exact:true}).click({timeout:5000});
  return {panel, requests};
}

test('a link opens the imported recording with its matching chat enabled for discovery', async ({page}) => {
  const {panel, requests} = await open(page);
  const field = panel.getByLabel('Twitch VOD link');
  const submit = panel.getByRole('button', {name:'Import recording'});
  await field.fill('https://other.example/videos/1');
  await submit.click();
  await expect(panel.getByRole('alert')).toContainText('Twitch');
  await field.fill(url);
  await panel.getByRole('button', {name:'Start at 1:30'}).click();
  await panel.getByLabel('End time').fill('1:00');
  await submit.click();
  await expect(panel.getByRole('alert')).toContainText('after');
  await panel.getByLabel('End time').fill('4:00');
  await panel.getByLabel('Quality').selectOption('720p60');
  await submit.click();
  await expect(panel.getByText('2 Twitch messages', {exact:true})).toBeVisible();
  expect(requests).toEqual([{url, quality:'720p60', start:90, end:240, chat:true, seven_tv:true}]);
  await expect(panel.getByRole('button', {name:'Recording + Twitch'})).toHaveAttribute('aria-pressed','true');
  await expect(panel.getByLabel('Show Twitch chat in clips')).not.toBeChecked();
  await panel.getByRole('button', {name:'YouTube or Twitch link', exact:true}).click();
  await panel.getByRole('button', {name:'Back', exact:true}).click();
  await expect(panel.getByText('2 Twitch messages', {exact:true})).toBeVisible();
});

test('imports survive closing Clip Farm and allow cancellation without another download', async ({page}) => {
  const {panel, requests} = await open(page,true);
  await panel.getByLabel('Twitch VOD link').fill(url);
  await panel.getByLabel('Download chat replay').uncheck();
  await panel.getByLabel('Prepare Shorts after import').check();
  await panel.getByRole('button', {name:'Import and prepare'}).click();
  await expect(panel.getByText('Saving 7TV emotes.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await page.getByRole('button', {name:'Clip Farm', exact:true}).click();
  await panel.getByRole('button',{name:'Cancel import'}).click();
  await expect(panel.getByText('Twitch import stopped.')).toBeVisible();
  expect(requests).toEqual([{url, quality:'source', start:0, end:null, chat:false, seven_tv:false, prepare:true}]);
});

test('YouTube recordings use only the selected video and range, with optional Shorts preparation', async ({page}) => {
  const {panel, requests} = await open(page);
  const field = panel.getByLabel('YouTube video');
  await field.fill('https://youtube.com/playlist?list=ignored');
  await panel.getByRole('button', {name:'Import recording'}).click();
  await expect(panel.getByRole('alert')).toContainText('YouTube');
  await field.fill('https://youtube.com/live/aBc123-_456?start=90&list=ignored');
  await expect(panel.getByLabel('Download chat replay')).toHaveCount(0);
  await panel.getByRole('button', {name:'Start at 1:30'}).click();
  await panel.getByLabel('End time').fill('5:00:00');
  await panel.getByRole('button', {name:'Import recording'}).click();
  await expect(panel.getByRole('alert')).toContainText('four hours');
  await panel.getByLabel('End time').fill('4:00');
  await panel.getByLabel('Quality').selectOption('720p');
  await panel.getByLabel('Prepare Shorts after import').check();
  await page.route(root + '/clip-youtube', r => {
    requests.push(r.request().postDataJSON());
    return r.fulfill({status:202,json:{id:job,status:'queued'}});
  });
  await page.route(HEART + '/api/jobs/' + job, r => r.fulfill({json:{
    id:job, kind:'studio_video_youtube', status:'complete', message:'YouTube recording ready.',
    result:{source_id:id,source_ids:[id]},
  }}));
  await page.route(source, r => r.fulfill({json:{
    id,name:'Uploaded demo.mp4',media_url:'/api/studio/video/sources/'+id+'/media',
    duration:150,width:1280,height:720,has_audio:true,
    youtube:{video_id:'aBc123-_456',start:90,end:240,quality:'720p'},
  }}));
  await panel.getByRole('button', {name:'Import and prepare'}).click();
  await expect(panel.getByText('Uploaded demo.mp4').first()).toBeVisible();
  expect(requests).toEqual([{url:'https://www.youtube.com/watch?v=aBc123-_456', quality:'720p', start:90, end:240, prepare:true}]);
});
