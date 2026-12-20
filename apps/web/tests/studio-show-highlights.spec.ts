import {expect,test} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {mockSeekableStudioAudio} from './studio-media-fixture';

const entry=process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/';
const base='/api/studio/video/sources';
const id='b'.repeat(32),job='f'.repeat(32);
const source={id,name:'Weekly recap.mkv',duration:60,width:1920,height:1080,has_audio:true,origin:'obs_recording',media_url:base+'/'+id+'/media'};

test('opens an OBS highlight with its exact clock, generates captions and offers a safe portrait crop',async({page})=>{
  await mockHeart(page);
  await page.route(HEART+'/api/studio/show-highlights',route=>route.fulfill({json:{active:null,shows:[],markers:[{
    id:'a'.repeat(32),title:'Last team fight',kind:'launchpad',created_at:'2026-12-16T12:00:00.000Z',show_id:null,
    source_id:id,recording_seconds:24,full_replay:false,
  }]}}));
  await page.route(HEART+base,route=>route.fulfill({json:{sources:[source]}}));
  await page.route(HEART+base+'/'+id,route=>route.fulfill({json:source}));
  await page.route(HEART+source.media_url,route=>route.fulfill({contentType:'audio/wav',body:silentWav()}));
  await page.route(HEART+base+'/'+id+'/analyze',route=>route.fulfill({json:{id:job,status:'queued'}}));
  await page.route(HEART+'/api/jobs/'+job,route=>route.fulfill({json:{id:job,status:'complete',result:{
    start:14,end:44,language:'pl',cues:[{start:16,end:17,text:'Mamy to!'}],suggestions:[],portrait_focus:'right',
  }}}));
  await page.goto(entry+'?tool=sources&source=show');
  await expect(page.getByText('Last team fight',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Open highlight',exact:true}).click();
  await expect(page.getByText(/Weekly recap\.mkv · 0:14–0:44/)).toBeVisible();
  const analyzing=page.waitForRequest(HEART+base+'/'+id+'/analyze');
  await page.getByRole('button',{name:'Make captioned Short draft',exact:true}).click();
  expect((await analyzing).postDataJSON()).toMatchObject({start:14,end:44,suggest_portrait_focus:true});
  await expect(page.getByText(/Short draft ready/)).toBeVisible();
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await expect(page.getByRole('radio',{name:'Vertical Short'})).toBeChecked();
  await page.getByRole('button',{name:'Use suggested crop',exact:true}).click();
  await expect(page.getByRole('radio',{name:'Right side'})).toBeChecked();
});

test('opens a linked recording from another Mymio workspace',async({page})=>{
  await mockHeart(page);
  await page.route(HEART+base,route=>route.fulfill({json:{sources:[source]}}));
  await page.route(HEART+base+'/'+id,route=>route.fulfill({json:source}));
  await page.route(HEART+source.media_url,route=>route.fulfill({contentType:'audio/wav',body:silentWav()}));
  await page.goto(entry+'?tool=video&recording='+id);
  await expect(page.getByRole('combobox',{name:'Recent recordings'})).toHaveValue(id);
  await expect(page).toHaveURL(/\?tool=video$/);
});

test('opens the show recap at its recording time without adding a cut',async({page})=>{
  await mockHeart(page);
  const shortSource={...source,duration:18};
  await page.route(HEART+base,route=>route.fulfill({json:{sources:[shortSource]}}));
  await page.route(HEART+base+'/'+id,route=>route.fulfill({json:shortSource}));
  await mockSeekableStudioAudio(page,source.media_url,18);
  await page.goto(entry+'?tool=video&recording='+id+'&at=6.25');
  await expect(page.getByRole('combobox',{name:'Recent recordings'})).toHaveValue(id);
  await expect(page.getByText('Show recap moment',{exact:true})).toBeVisible();
  await expect.poll(async()=>page.locator('.sve-monitor video').evaluate(node=>(node as HTMLVideoElement).currentTime)).toBeCloseTo(6.25,1);
  await expect(page.getByLabel('Cuts in export order')).toHaveCount(0);
  await expect(page).toHaveURL(url=>url.search==='?tool=video');
});
