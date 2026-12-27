import { expect, test } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';

test('weekly review uses edited titles, explicit approval and two slots a day',async ({page})=>{
  await mockHeart(page);
  const base = HEART + '/api/studio/video';
  await page.route(base+'/sources',r=>r.fulfill({json:{sources:[]}}));
  await page.route(base+'/clip-watch',r=>r.fulfill({json:{enabled:false}}));
  await page.route(base+'/youtube/status',r=>r.fulfill({json:{configured:true,connected:true,channel_title:'My highlights',channel_id:'UC1'}}));
  const items = [1,2,3,4].map(n=>({id:String(n).repeat(32),title:'Highlight '+n,duration:25,revision:0,
    description:'#Shorts',notes:[],mp4_url:'/api/test.mp4',source_name:'Stream',status:'draft'}));
  const sent: {items:{id:string;publish_at:string}[];made_for_kids:boolean;channel_id:string}[] = [];
  await page.route(base+'/clip-week**',async r=>{
    const url = r.request().url();
    if (url.endsWith('/active')) return r.fulfill({json:null});
    if (url.endsWith('/review')) {
      const body=r.request().postDataJSON();
      const item=items.find(i=>i.id===body.id)!;
      Object.assign(item,body,{revision:item.revision+1});
      return r.fulfill({json:item});
    }
    if (url.endsWith('/send')) {
      sent.push(r.request().postDataJSON());
      return r.fulfill({json:{queued:3}});
    }
    return r.fulfill({json:{items:[{...items[0],kind:'local',id:'9'.repeat(32),title:'Unrelated finished video',status:'approved'},...items]}});
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/')+'?tool=video');
  await page.getByRole('button',{name:'Clip Farm',exact:true}).click();
  const panel=page.getByRole('dialog',{name:'Clip Farm'});
  await panel.getByRole('button',{name:'Prepare my week',exact:true}).click();
  await panel.getByLabel('Video title').fill('The comeback');
  const approve=panel.getByRole('button',{name:'Approve & next',exact:true});
  await approve.click();
  await expect(panel.getByLabel('Video title')).toHaveValue('Highlight 2');
  await panel.getByRole('button',{name:'Reject',exact:true}).click();
  await expect(panel.getByLabel('Video title')).toHaveValue('Highlight 3');
  await approve.click();
  await expect(panel.getByLabel('Video title')).toHaveValue('Highlight 4');
  await approve.click();
  await expect(panel.getByRole('button',{name:'Review upload'})).toBeVisible();
  expect(items[0].title).toBe('The comeback');
  await panel.getByLabel('Visibility').selectOption('scheduled');
  await panel.getByLabel('Audience',{exact:true}).selectOption('general');
  await panel.getByRole('button',{name:'Review upload'}).click();
  expect(sent.length).toBe(0);
  await panel.getByRole('button',{name:'Schedule 3 videos'}).click();
  await expect.poll(()=>sent.length).toBe(1);
  expect(sent[0]).toMatchObject({made_for_kids:false,channel_id:'UC1'});
  const slots=sent[0].items;
  expect(slots.map(s=>s.id)).toEqual([items[0].id,items[2].id,items[3].id]);
  const day=Date.parse(slots[2].publish_at)-Date.parse(slots[0].publish_at);
  expect([23,24,25]).toContain(day/3600000);
});

test('a finished YouTube import goes directly to local review, with no upload',async ({page})=>{
  await mockHeart(page);
  const base=HEART+'/api/studio/video', id='c'.repeat(32), job='d'.repeat(32);
  const source={id,name:'Demo.mp4',duration:80,width:1280,height:720,has_audio:true,
    media_url:'/api/studio/video/sources/'+id+'/media'};
  const posts:string[]=[];
  await page.route(base+'/sources',r=>r.fulfill({json:{sources:[]}}));
  await page.route(base+'/sources/'+id,r=>r.fulfill({json:source}));
  await page.route(base+'/sources/'+id+'/clip-farm*',r=>r.fulfill({json:{history:[],batch:null,last:null}}));
  await page.route(base+'/clip-youtube',r=>{
    expect(r.request().postDataJSON()).toMatchObject({prepare:true});
    return r.fulfill({status:202,json:{id:job,status:'queued'}});
  });
  await page.route(HEART+'/api/jobs/'+job,r=>r.fulfill({json:{
    id:job,kind:'studio_video_youtube',status:'complete',message:'1 new clip ready for review.',
    result:{source_id:id,source_ids:[id],prepared:1},
  }}));
  await page.route(base+'/clip-week**',r=>{
    if(r.request().method()==='POST') posts.push(r.request().url());
    return r.fulfill({json:r.request().url().endsWith('/active')?null:{items:[
      {id:'e'.repeat(32),title:'Best moment',description:'#Shorts',format:'vertical',duration:24,
        revision:0,mp4_url:'/api/test.mp4',source_name:'Demo.mp4',status:'draft'}]}});
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/')+'?tool=video');
  await page.getByRole('button',{name:'Clip Farm',exact:true}).click();
  const panel=page.getByRole('dialog',{name:'Clip Farm'});
  await panel.getByRole('button',{name:'Prepare my week',exact:true}).click();
  await panel.getByRole('button',{name:'YouTube or Twitch link'}).click();
  await panel.getByLabel('YouTube video').fill('https://youtu.be/aBc123-_456');
  await expect(panel.getByLabel('Prepare Shorts after import')).toBeChecked();
  await panel.getByRole('button',{name:'Import and prepare'}).click();
  await expect(panel.getByLabel('Video title')).toHaveValue('Best moment');
  await expect(panel.getByLabel('Studio recording')).toHaveValue(id);
  expect(posts).toHaveLength(0);
});
