import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const entry=(process.env.MYMIO_STUDIO_TEST_ENTRY??(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/studio/')+'?tool=video';
const base='/api/studio/video/sources',id='b'.repeat(32);
const source={id,name:'Local broadcast.mp4',duration:120,width:320,height:180,has_audio:true,media_url:base+'/'+id+'/media'};

async function recording(page:Page) {
  await mockHeart(page);
  await page.route(HEART+base,r=>r.fulfill({json:{sources:[source]}}));
  await page.route(HEART+base+'/'+id,r=>r.fulfill({json:source}));
  await page.route(HEART+source.media_url,r=>r.fulfill({contentType:'audio/wav',body:silentWav(2)}));
  await page.goto(entry);
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(id);
  await expect(page.getByRole('heading',{name:'Source monitor'})).toBeVisible();
}

test('local notes become named cuts without an account, with early-start alignment, edge feedback and deduplication',async({page})=>{
  await recording(page);
  const tools=page.getByRole('tab',{name:'Tools',exact:true});
  const cut=page.getByRole('tab',{name:'Cut',exact:true});
  await tools.click();
  const header=page.locator('summary').filter({hasText:'Clip from a timestamp'});
  const size=await header.boundingBox();
  expect(size!.height).toBeLessThanOrEqual(40);
  await page.getByText('Clip from a timestamp',{exact:true}).click();
  await page.getByLabel('Marker time',{exact:true}).fill('1:58');
  await expect(page.getByText(/Trimmed to the available footage/)).toBeVisible();
  await page.getByLabel('Marker time',{exact:true}).fill('0:10');
  await page.getByLabel('Cut name (optional)').fill('Walkout');
  await page.getByText('Match broadcast and recording clocks',{exact:true}).click();
  await page.getByLabel('Time in recording').fill('0:20');
  await expect(page.getByText('In Local broadcast.mp4 · 0:20–0:50')).toBeVisible();
  await page.getByRole('button',{name:'Preview marker'}).click();
  await cut.click();
  await page.getByText('Exact times',{exact:true}).click();
  await expect(page.getByLabel('In point',{exact:true})).toHaveValue('0:20');
  await tools.click();
  await page.getByRole('button',{name:'Add marker to edit'}).click();
  await expect(page.getByRole('button',{name:'Already in edit'})).toBeDisabled();
  await cut.click();
  const cuts=page.getByRole('list',{name:'Cuts in export order'});
  await expect(cuts).toContainText('Walkout');
  await page.reload();
  await expect(cuts).toContainText('Walkout');
  await tools.click();
  await page.getByText('Clip from a timestamp',{exact:true}).click();
  await page.getByLabel('Marker time',{exact:true}).fill('2:00');
  await expect(page.getByText(/after the recording ends/)).toBeVisible();
  await expect(page.getByRole('button',{name:'Add marker to edit'})).toBeDisabled();
  await page.getByText('Adjust clock match',{exact:true}).click();
  await expect(page.getByLabel('Time in recording')).toHaveValue('0:20');
});

test('Twitch markers share a clock match only for their own archive and local recording',async({page})=>{
  await recording(page);
  await page.route(HEART+'/api/studio/platforms/twitch/markers',r=>r.fulfill({json:{
    connected:true,can_read_markers:true,channel:'owner',markers:[
      {id:'alpha',title:'First marker',position:330,video_id:'123'},
      {id:'beta',title:'Second marker',position:360,video_id:'123'},
      {id:'gamma',title:'Different archive',position:360,video_id:'456'}]}}));
  async function choose(name:string){
    await page.getByRole('button',{name:'Stream sources',exact:true}).click();
    await page.getByRole('button',{name:'Twitch markers',exact:true}).click();
    await page.getByRole('listitem').filter({hasText:name}).getByRole('button',{name:'Use marker'}).click();
  }
  await choose('First marker');
  await expect(page.locator('summary').filter({hasText:'Broadcast marker'})).toBeFocused();
  await expect(page.getByText(/after the recording ends/)).toBeVisible();
  await page.getByText('Match broadcast and recording clocks',{exact:true}).click();
  await page.getByLabel('Time in broadcast').fill('5:00');
  await page.getByRole('button',{name:'Add marker to edit'}).click();
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  await expect(page.getByRole('list',{name:'Cuts in export order'})).toContainText('0:20 – 0:50');
  await choose('Second marker');
  await expect(page.getByText('In Local broadcast.mp4 · 0:50–1:20')).toBeVisible();
  await choose('Different archive');
  await expect(page.getByText(/after the recording ends/)).toBeVisible();
  await page.getByRole('button',{name:'Dismiss broadcast marker'}).click();
  await expect(page.getByText('Clip from a timestamp',{exact:true})).toBeVisible();
});

test('Kick last 30 seconds uses the stream clock and can end on the last frame of a late recording',async({page})=>{
  await recording(page);
  const started=new Date('2026-07-01T18:00:00Z');
  await page.clock.setFixedTime(new Date(started.getTime()+7*60_000));
  await page.route(HEART+'/api/studio/platforms/kick',r=>r.fulfill({json:{
    connected:true,can_read_channel:true,channel:'owner',
    broadcast:{title:'Late kickoff',category:'Sports',started_at:started.toISOString(),live:true}}}));
  await page.getByRole('button',{name:'Stream sources',exact:true}).click();
  await page.getByRole('button',{name:'Kick broadcast',exact:true}).click();
  await page.getByRole('button',{name:'Mark the last 30 seconds'}).click();
  await page.getByText('Match broadcast and recording clocks',{exact:true}).click();
  await page.getByLabel('Time in broadcast').fill('5:00');
  await page.getByRole('button',{name:'Add marker to edit'}).click();
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  const cuts=page.getByRole('list',{name:'Cuts in export order'});
  await expect(cuts).toContainText('Late kickoff');
  await expect(cuts).toContainText('1:30 – 2:00');
});
