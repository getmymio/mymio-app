import { expect, test, type Page } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';
import { startConfig } from '../src/lib/studio-clip-farm';

const root = HEART + '/api/studio/video';
const source = 'a'.repeat(32);
const job = 'f'.repeat(32);
const url = 'https://www.twitch.tv/someone/clips?filter=clips&range=30d';

async function farm(page: Page) {
  await mockHeart(page);
  await page.route(root+'/sources', r=>r.fulfill({json:{sources:[]}}));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  await page.getByRole('button', {name:'Clip Farm', exact:true}).click();
  return page.getByRole('dialog', {name:'Clip Farm', exact:true});
}

test('clips links switch away from VOD options and finish in the saved clips library', async ({page}) => {
  const panel = await farm(page);
  const requests:unknown[] = [];
  await page.route(root + '/clip-twitch/clips*', r => {
    if (r.request().method()==='POST') {
      requests.push(r.request().postDataJSON());
      return r.fulfill({status:202,json:{id:job}});
    }
    return r.fulfill({json:{total:1,clips:[{id:'Fun',source_id:source,channel:'someone',creator:'Sam',
      title:'Zwycięstwo w finale',duration:18,views:247,created_at:'2026-01-01T12:00:00Z',
      download_url:'/api/studio/video/clip-twitch/clips/'+source+'/mp4',exported:true}]}});
  });
  await page.route(HEART + '/api/jobs/' + job, r=>r.fulfill({json:{id:job,kind:'studio_video_twitch',
    status:'complete',message:'1 downloaded · 3 already saved',result:{channel:'someone',warning:'Only one page available.'}}}));
  await panel.getByRole('button',{name:'YouTube or Twitch link',exact:true}).click();
  await panel.getByLabel('Twitch VOD link').fill(url);
  await expect(panel.getByLabel('Download chat replay')).toHaveCount(0);
  await expect(panel.getByLabel('Prepare Shorts after import')).toHaveCount(0);
  await panel.getByRole('button',{name:'Download all clips'}).click();
  await expect(panel.getByText('Zwycięstwo w finale')).toBeVisible();
  await expect(panel.getByText(/Only one page available/)).toBeVisible();
  await expect(panel.getByRole('link',{name:'Original MP4'})).toHaveAttribute('href',new RegExp(source+'/mp4$'));
  expect(requests).toEqual([{url}]);
  await panel.getByRole('button',{name:'Back',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Upload stream'})).toBeVisible();
});

test('saved exports are searchable without opening a recording', async ({page})=>{
  const panel=await farm(page);
  await page.route(root + '/clip-exports*', r => {
    const q=new URL(r.request().url()).searchParams.get('q');
    return r.fulfill({json:q==='missing'?{total:0,exports:[]}:{total:1,exports:[{id:'render',
      title:'My big comeback',source_name:'last-night.mp4',format:'vertical',duration:32,
      created_at:'2026-01-01T12:00:00Z',mp4_url:'/api/studio/video/clip-exports/render/mp4',
      srt_url:'/api/studio/video/clip-exports/render/srt'}]}});
  });
  await panel.getByRole('button',{name:'Saved clips',exact:true}).click();
  await expect(panel.getByText('My big comeback')).toBeVisible();
  await expect(panel.getByRole('link',{name:'SRT'})).toHaveAttribute('href',/render\/srt$/);
  await panel.getByRole('searchbox').fill('missing');
  await expect(panel.getByText(/No matches/)).toBeVisible();
  await panel.getByRole('button',{name:'Clear search'}).click();
  await expect(panel.getByText('My big comeback')).toBeVisible();
});

test('open a Twitch original as a complete cut, without having to scan it', async ({page})=>{
  const panel=await farm(page);
  const path='/api/studio/video/sources/'+source;
  const title='Do ostatniej sekundy';
  const clip={id:'b'.repeat(32),category:'twitch',title,suggested_title:title,reason:'Selected on Twitch',
    revision:0,start:0,end:18,peak:0,score:0,ai:false,signals:[],warnings:[],scenes:[{start:0,end:18,regions:{}}],
    spec:null,files:null,status:'pending'};
  const batch={id:'c'.repeat(32),clips:[clip],settings:{...startConfig(18,0),layout:'fit',format:'landscape',min_seconds:1,max_seconds:19},
    created_at:new Date().toISOString(),methods:['Twitch clip'],warnings:[],language:'auto',cue_count:0,total_windows:0,ai_windows:0};
  await page.route(root+'/clip-exports*',r=>r.fulfill({json:{total:0,exports:[]}}));
  await page.route(root+'/clip-twitch/clips*',r=>r.fulfill({json:{total:1,clips:[{id:'Winner',title,
    source_id:source,channel:'someone',creator:'Sam',views:100,duration:18,created_at:batch.created_at,
    download_url:'/api/studio/video/clip-twitch/clips/'+source+'/mp4'}]}}));
  await page.route(HEART+path,r=>r.fulfill({json:{id:source,name:title+'.mp4',duration:18,
    height:720,width:1280,has_audio:true,media_url:path+'/media'}}));
  await page.route(HEART+path+'/clip-farm*',r=>r.fulfill({json:{batch,last:null,
    history:[{id:batch.id,created_at:batch.created_at,count:1}]}}));
  await panel.getByRole('button',{name:'Saved clips',exact:true}).click();
  await panel.getByRole('button',{name:'Twitch originals'}).click();
  await panel.getByRole('button',{name:'Review',exact:true}).click();
  await expect(panel.getByRole('heading',{name:title})).toBeVisible();
  await expect(panel.getByText('Twitch clip',{exact:true}).first()).toBeVisible();
  await expect(panel.getByRole('button',{name:'Edit title'})).toBeEnabled();
});
