import {expect, test} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '';
const lyv = 'http://mymio.localhost:8780/';

test('legacy production bookmarks offer the matching Lyv controls', async ({page}) => {
  for (const [path, section] of [['launchpad', 'launchpad'], ['cue-cards', 'cues'], ['chat-lens', 'livedesk']]) {
    await page.goto(prefix + '/' + path + '/');
    await expect(page.getByRole('link', {name:/in Lyv!/})).toHaveAttribute('href', lyv + '?mode=live#' + section);
  }
});

test('a saved recap bookmark points to Live desk when this server no longer has recaps',async({page})=>{
  await mockHeart(page);
  await page.route(HEART+'/api/production/show-recap',route=>route.fulfill({
    status:404,headers:{'Access-Control-Allow-Origin':'*'},json:{detail:'Unavailable'},
  }));
  await page.goto(prefix+'/streamer/#show-recap');
  const recap=page.locator('#show-recap');
  await expect(recap.getByRole('link',{name:'Open Live desk in Lyv!'})).toHaveAttribute('href',lyv+'?mode=live#livedesk');
  await page.getByRole('tab',{name:'Review queue'}).click();
  await expect(recap).toHaveCount(0);
});

test('legacy OBS pages open public Lyv outputs without copying the old source key', async ({page}) => {
  await page.route(lyv + '**', route => route.fulfill({body:'Public output', contentType:'text/plain'}));
  for (const [path, widget] of [
    ['chat-overlay/?key=private', 'chat-feed'],
    ['counter-overlay/?id=wins_2', 'counter&counter=wins_2'],
    ['stream-widget/?kind=countdown', 'countdown'],
  ]) {
    await page.goto(prefix + '/' + path);
    await expect(page).toHaveURL(lyv + 'display?source=live&widget=' + widget);
  }
});

test('Yap keeps the activity source and its sample in Streamer', async ({page}) => {
  await mockHeart(page,{interfaceMode:'simple'});
  await page.goto(prefix + '/streamer/');
  await page.getByText('Event list', {exact:true}).click();
  const preview = page.frameLocator('iframe[title="Sample event list"]');
  await expect(preview.getByRole('heading', {name:'Recent activity'})).toBeVisible();
});
