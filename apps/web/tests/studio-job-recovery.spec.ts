import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {newVideoDraft} from '../src/lib/studio-video';

const sourceId='1'.repeat(32);
const jobId='2'.repeat(32);
const base='/api/studio/video/sources/'+sourceId;
const entry=(process.env.MYMIO_STUDIO_TEST_ENTRY??((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/studio/'))+'?tool=video';
const job={id:jobId,kind:'studio_video_export',status:'complete',result:{
  video_url:'/api/studio/video/exports/'+jobId+'/video',srt_url:null,duration:3,
}};

async function seed(page:Page){
  const source={id:sourceId,name:'Final round.mp4',duration:4,width:320,height:180,has_audio:true,media_url:base+'/media'};
  const draft={...newVideoDraft(sourceId),cuts:[{key:'first',start:0,end:3,title:'Opening'}]};
  await mockHeart(page);
  await page.route(HEART+'/api/studio/video/sources',r=>r.fulfill({json:{sources:[source]}}));
  await page.route(HEART+base,r=>r.fulfill({json:source}));
  await page.route(HEART+source.media_url,r=>r.fulfill({contentType:'audio/wav',body:silentWav(4)}));
  await page.route(HEART+'/api/jobs/'+jobId,r=>r.fulfill({json:job}));
  await page.addInitScript(({origin,source,draft})=>{
    const key='mymio:studio-video:v1:'+origin+':';
    if(localStorage.getItem(key+source.id)!==null)return;
    localStorage.setItem(key+'library',JSON.stringify({active:source.id,items:[source]}));
    localStorage.setItem(key+source.id,JSON.stringify(draft));
  },{origin:HEART,source,draft});
}

test('lost export acknowledgement survives reload and opens the original download',async({page})=>{
  await seed(page);
  const posts:string[]=[];
  let accepted=false;
  await page.route(HEART+base+'/export',r=>{
    posts.push(r.request().headers()['x-mymio-request-id']);
    return r.abort('connectionreset');
  });
  await page.route(HEART+'/api/studio/video/requests/*',r=>{
    const id=r.request().url().split('/').at(-1);
    return r.fulfill({json:accepted?{request_id:id,state:'accepted',job_id:jobId,kind:job.kind,source_id:sourceId}:{request_id:id,state:'pending'}});
  });
  await page.goto(entry);
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await page.getByRole('button',{name:'Export MP4',exact:true}).click();
  await expect(page.getByText('Studio is accepting your original request…')).toBeVisible();
  await expect(page.getByRole('button',{name:'Stop task',exact:true})).toHaveCount(0);
  accepted=true;
  await page.reload();
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await expect(page.getByRole('link',{name:'Download MP4',exact:true})).toHaveAttribute('href',new RegExp(jobId+'/video$'));
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatch(/^[a-f0-9]{32}$/);
});

test('retry after a confirmed missing request preserves its original id and export settings',async({page})=>{
  await seed(page);
  const posts:{id:string;body:string|null}[]=[];
  await page.route(HEART+base+'/export',r=>{
    posts.push({id:r.request().headers()['x-mymio-request-id'],body:r.request().postData()});
    return posts.length===1?r.abort('connectionreset'):r.fulfill({status:202,json:{id:jobId,status:'queued'}});
  });
  await page.route(HEART+'/api/studio/video/requests/*',r=>r.fulfill({json:{request_id:r.request().url().split('/').at(-1),state:'not_found'}}));
  await page.goto(entry);
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await page.getByRole('button',{name:'Export MP4',exact:true}).click();
  const retry=page.getByRole('button',{name:'Retry original task',exact:true});
  await expect(retry).toBeVisible();
  await page.reload();
  await retry.click();
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await expect(page.getByRole('link',{name:'Download MP4',exact:true})).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[0].id).toMatch(/^[a-f0-9]{32}$/);
  expect(posts[1]).toEqual(posts[0]);
});

test('recovers an incomplete status response and keeps Stop pending while the worker winds down',async({page})=>{
  await seed(page);
  let checks=0,stopRequests=0,stopped=false;
  await page.route(HEART+base+'/export',r=>r.fulfill({status:202,json:{id:jobId,status:'queued'}}));
  await page.route(HEART+'/api/jobs/'+jobId,r=>r.fulfill({json:++checks===1?{status:'running'}:{
    ...job,status:stopped?'cancelled':'running',progress:45,message:'Encoding video.',
  }}));
  await page.route(HEART+'/api/studio/video/jobs/'+jobId+'/cancel',r=>{
    stopRequests++;return r.fulfill({json:{id:jobId,status:'running'}});
  });
  await page.goto(entry);
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  const start=page.getByRole('button',{name:'Export MP4',exact:true});
  await start.click();
  await expect(page.getByText(/waiting to reconnect to Heart/i)).toBeVisible();
  await expect(start).toBeDisabled();
  await expect(page.getByRole('progressbar',{name:'Task progress'})).toHaveAttribute('value','45');
  await page.getByRole('button',{name:'Stop task',exact:true}).click();
  await expect.poll(()=>stopRequests).toBe(1);
  await expect(page.getByRole('button',{name:'Stopping…',exact:true})).toBeDisabled();
  stopped=true;
  await expect(start).toBeEnabled();
  await page.getByRole('tab',{name:'Cut',exact:true}).click();
  await expect(page.getByRole('list',{name:'Cuts in export order'})).toContainText('Opening');
});

test('keeps graphical trimming and delivery usable when the browser cannot play the source',async({page})=>{
  await page.setViewportSize({width:1280,height:720});
  await seed(page);
  await page.route(HEART+base+'/media',r=>r.fulfill({status:415,body:''}));
  await page.route(HEART+base+'/export',r=>r.fulfill({status:202,json:{id:jobId,status:'queued'}}));
  let deliver=false;
  await page.route(HEART+job.result.video_url,r=>deliver?r.fulfill({contentType:'audio/wav',body:silentWav(3)}):r.fulfill({status:404,body:''}));
  await page.goto(entry);
  await expect(page.getByText('Source preview unavailable',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Preview edit',exact:true})).toBeDisabled();
  await page.getByRole('slider',{name:'Source playhead'}).press('ArrowRight');
  await page.getByRole('button',{name:'Set in point to playhead'}).click();
  await expect(page.getByRole('slider',{name:'Range in point'})).toHaveAttribute('aria-valuenow','1');
  await page.getByRole('button',{name:'Add to edit',exact:true}).click();
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  const scroll=page.locator('.sve-export-scroll');
  await scroll.evaluate(element=>{element.scrollTop=element.scrollHeight;});
  const start=page.getByRole('button',{name:'Export MP4',exact:true});
  await expect(start).toBeInViewport({ratio:1});
  await start.click();
  await page.getByRole('button',{name:'View finished files'}).click();
  await expect(page.getByRole('heading',{name:'Ready to download'})).toBeFocused();
  await page.getByRole('button',{name:'Preview export',exact:true}).click();
  await expect(page.getByText(/the preview could not load/i)).toBeVisible();
  deliver=true;
  await page.getByRole('button',{name:'Retry preview'}).click();
  const preview=page.getByRole('dialog',{name:'Export preview',exact:true}).locator('video');
  await expect.poll(()=>preview.evaluate((video:HTMLVideoElement)=>video.readyState)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await page.getByRole('radio',{name:'Square',exact:true}).check();
  await expect(page.getByRole('region',{name:'Previous export'}).getByRole('link',{name:'Download MP4',exact:true})).toBeVisible();
});
