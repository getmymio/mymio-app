import {expect, test, type Page} from '@playwright/test';
import {HEART, mockHeart} from './heart-fixture';

const entry = (process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=publish';
const base = HEART + '/api/studio/video';
function video(n:number, title:string, status:string, fields:Record<string,unknown>={}) {
  return {id:String(n).repeat(32), title, status, kind:'clip', description:'', source_name:'Session '+n+'.mp4',
    created_at:'2026-10-0'+n+'T11:00:00Z', duration:24, format:'vertical', revision:0, notes:[],
    mp4_url:'/api/test-'+n+'.mp4', ...fields};
}
async function setup(page:Page, items:ReturnType<typeof video>[], connected=true,manage=false) {
  await mockHeart(page);
  const sent:unknown[]=[];
  const posts:string[]=[];
  await page.route(base+'/youtube/status',r=>r.fulfill({json:{
    configured:true,connected,persistent:true,channel_title:'Test channel',channel_id:'UC1',can_schedule_private:manage
  }}));
  await page.route(base+'/clip-week**',async r=>{
    const req=r.request();
    const action=req.url().split('/').pop()!;
    if (req.method()==='GET') return r.fulfill({json:{items}});
    posts.push(action);
    expect(req.headers()['x-mymio-youtube']).toBe('1');
    if(action==='import'){
      expect(req.postDataBuffer()?.toString()).toContain('filename="take.mp4"');
      const item=video(8,'Local video','draft',{kind:'local',source_name:'take.mp4'});
      items.unshift(item);
      return r.fulfill({json:{item,added:true}});
    }
    const body=req.postDataJSON();
    if(action==='send'||action==='schedule-private'){
      sent.push(body);
      for(const slot of body.items) Object.assign(items.find(item=>item.id===slot.id)!,{status:'queued'});
      return r.fulfill({status:202,json:{queued:body.items.length}});
    }
    if(action==='edit'){
      expect(body).toEqual({id:'e'.repeat(32),variant:'vertical'});
      items[0].status='draft';
      return r.fulfill({json:{item:items[0],added:true}});
    }
    const item=items.find(row=>row.id===body.id)!;
    if(action==='add') {
      items.splice(items.indexOf(item),1);
      return r.fulfill({json:{item:items[0],added:false}});
    }
    if(action==='cancel') item.status='approved';
    else Object.assign(item,body,{revision:item.revision+1});
    return r.fulfill({json:item});
  });
  await page.goto(entry);
  const room=page.locator('#studio-room-publish');
  await expect(room).toBeVisible();
  return {room,sent,posts};
}

test('older Yap hosts block unsupported batch actions but keep approved uploads available',async({page})=>{
  const {room,sent}=await setup(page,[
    video(1,'A draft','draft'),video(2,'An approved video','approved'),
    video(3,'Private receipt','private',{channel_id:'UC1',video_id:'ddddbbbeeee'}),
  ]);
  await page.route(base+'/youtube/status',r=>r.fulfill({json:{
    configured:true,connected:true,persistent:true,channel_title:'Test channel',channel_id:'UC1'
  }}));
  await page.reload();
  await room.getByRole('button',{name:'Plan 2 releases'}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('Update Yap! to 0.2.4');
  await dialog.getByLabel('Audience',{exact:true}).selectOption('general');
  await expect(dialog.getByRole('button',{name:'Review upload'})).toBeDisabled();
  await dialog.getByRole('checkbox',{name:/A draft/}).uncheck();
  await expect(dialog.getByRole('button',{name:'Review upload'})).toBeEnabled();
  await page.keyboard.press('Escape');
  await room.getByRole('button',{name:/^History/}).click();
  await room.getByRole('button',{name:/Plan private uploads/}).click();
  await expect(dialog.getByRole('alert')).toContainText('Update Yap! to 0.2.4');
  await expect(dialog.getByRole('button',{name:'Allow scheduling'})).not.toBeVisible();
  expect(sent).toHaveLength(0);
});

test('plan 474 drafts, remember the cadence and send one confirmed schedule',async({page})=>{
  const videos=Array.from({length:474},(_,n)=>video(1,'Episode '+(n+1),'draft',{
    id:n.toString(16).padStart(32,'0'),kind:'local',format:n%8===0?'landscape':'vertical',
    created_at:new Date(1850000000000-n*1000).toISOString(),
  }));
  const {room,sent,posts}=await setup(page,videos);
  const plan=room.getByRole('button',{name:'Plan 474 releases'});
  await plan.click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByLabel('Visibility')).toHaveValue('scheduled');
  await dialog.getByLabel('First date').fill('2035-04-01');
  await dialog.getByLabel('Release every').selectOption('2');
  await dialog.getByLabel('Videos per day').selectOption('1');
  await dialog.getByLabel('Time 1').fill('15:20');
  await dialog.getByRole('button',{name:'Next page'}).click();
  await expect(dialog.getByText('13–24 of 474')).toBeVisible();
  await page.keyboard.press('Escape');await page.reload();await plan.click();
  await expect(dialog.getByLabel('Release every')).toHaveValue('2');
  await expect(dialog.getByLabel('Time 1')).toHaveValue('15:20');
  await dialog.getByLabel('Audience',{exact:true}).selectOption('general');
  await dialog.getByRole('button',{name:'Review upload'}).click();
  await expect(dialog.getByText(/474 drafts/)).toBeVisible();
  expect(posts).toEqual([]);
  await dialog.getByRole('button',{name:'Schedule 474 videos'}).click();
  await expect.poll(()=>sent.length).toBe(1);
  const batch=sent[0] as {items:{id:string;publish_at:string}[]};
  expect(batch).toMatchObject({confirmed:true,approve_drafts:true,privacy:'private',channel_id:'UC1',made_for_kids:false});
  expect(batch.items.map(x=>x.id)).toEqual(videos.map(x=>x.id));
  expect(batch.items[1].publish_at).toEqual(await page.evaluate(()=>new Date('2035-04-03T15:20').toISOString()));
  expect(new Set(batch.items.map(x=>x.publish_at)).size).toBe(474);
});

test('independent weekday guides and daily Shorts stay at local wall time across daylight saving',async({page})=>{
  const {room,sent,posts}=await setup(page,[
    video(1,'Short A','draft'), video(2,'Guide A','draft',{format:'landscape'}),
    video(3,'Guide B','draft',{duration:181}), video(4,'Short B','draft',{format:'square'}),
  ]);
  const plan=room.getByRole('button',{name:'Plan 4 releases'});
  await room.getByRole('button',{name:/Newest first/}).click();
  await plan.click();
  const dialog=page.getByRole('dialog');
  const long=dialog.getByRole('group',{name:'Long videos'});
  const shorts=dialog.getByRole('group',{name:'Shorts'});
  await dialog.getByLabel('Separate schedule for Shorts').check();
  for(const group of [long,shorts]){
    await group.getByLabel('First date').fill('2035-03-24');
    await group.getByLabel('Videos per day').selectOption('1');
  }
  await long.getByLabel('Release every').selectOption({label:'Selected weekdays'});
  await long.getByRole('button',{name:'Wed',exact:true}).click();
  await long.getByLabel('Time 1').fill('18:00');
  await shorts.getByLabel('Time 1').fill('12:00');
  await page.keyboard.press('Escape');await page.reload();
  await room.getByRole('button',{name:/Newest first/}).click();
  await plan.click();
  await expect(long.getByRole('button',{name:'Wed',exact:true})).toHaveAttribute('aria-pressed','true');
  const time=(title:string)=>dialog.getByLabel('Release '+title);
  await expect(time('Guide A')).toHaveValue('2035-03-28T18:00');
  await expect(time('Guide B')).toHaveValue('2035-04-04T18:00');
  await expect(time('Short A')).toHaveValue('2035-03-24T12:00');
  await expect(time('Short B')).toHaveValue('2035-03-25T12:00');
  await time('Short B').fill('2035-03-28T18:00');
  await expect(dialog.getByRole('alert')).toContainText('share a slot');
  await shorts.getByLabel('Time 1').fill('12:30');
  await dialog.getByLabel('Audience',{exact:true}).selectOption('general');
  await dialog.getByRole('button',{name:'Review upload'}).click();
  await expect(dialog.locator('time')).toHaveCount(4);
  expect(await dialog.locator('time').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('datetime'))))
    .toEqual(['2035-03-24T12:30','2035-03-25T12:30','2035-03-28T18:00','2035-04-04T18:00']);
  expect(posts).toEqual([]);
  await dialog.getByRole('button',{name:'Schedule 4 videos'}).click();
  await expect.poll(()=>sent.length).toBe(1);
  const times=await page.evaluate(()=>['2035-03-24T12:30','2035-03-28T18:00','2035-04-04T18:00','2035-03-25T12:30'].map(t=>new Date(t).toISOString()));
  expect((sent[0] as {items:{publish_at:string}[]}).items.map(v=>v.publish_at)).toEqual(times);
});

test('extra Google permission for private uploads is requested only after an explicit click',async({page})=>{
  const {room,sent}=await setup(page,[video(1,'Saved privately','private',{channel_id:'UC1'})]);
  let attempts=0;
  await page.evaluate(()=>{window.open=()=>null;});
  await page.route(base+'/youtube/connect?manage=true',r=>{
    attempts++;
    return r.fulfill({json:{configured:true,connected:true,channel_id:'UC1',channel_title:'Test channel',
      can_schedule_private:true,auth_url:'https://accounts.google.com/o/oauth2/v2/auth?state=mock'}});
  });
  await room.getByRole('button',{name:'Schedule release'}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'Allow scheduling',exact:true}).click();
  await expect(dialog.getByText(/includes editing and deleting/)).toBeVisible();
  expect(attempts).toBe(0);
  await dialog.getByRole('button',{name:'Allow scheduling on Google'}).click();
  await expect(dialog.getByText(/Permission granted/)).toBeVisible();
  await dialog.getByRole('button',{name:'Back to schedule'}).click();
  await expect(dialog.getByRole('button',{name:'Review schedule'})).toBeEnabled();
  expect(attempts).toBe(1);
  expect(sent).toEqual([]);
});

test('previous private uploads are scheduled by ID without sending any files',async({page})=>{
  const {room,sent,posts}=await setup(page,[
    video(1,'Private short','private',{channel_id:'UC1',video_id:'aaaabbbcccc',missing:true}),
    video(2,'Private guide','private',{channel_id:'UC1',video_id:'ddddbbbeeee',format:'landscape'}),
    video(3,'Different channel','private',{channel_id:'UC2',video_id:'ffffbbbgggg'}),
    video(4,'Live already','public',{channel_id:'UC1',video_id:'hhhhbbbiiii'}),
  ],true,true);
  await room.getByRole('button',{name:/^History/}).click();
  await room.getByRole('button',{name:/Plan private uploads/}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByText('2 selected')).toBeVisible();
  await expect(dialog.getByLabel('Audience')).toHaveCount(0);
  await dialog.getByRole('button',{name:'Review schedule'}).click();
  expect(posts).toEqual([]);
  await dialog.getByRole('button',{name:'Schedule 2 videos'}).click();
  await expect.poll(()=>posts).toEqual(['schedule-private']);
  expect(sent).toEqual([{channel_id:'UC1',confirmed:true,items:expect.arrayContaining([
    {id:'1'.repeat(32),revision:0,publish_at:expect.stringMatching(/Z$/)},
    {id:'2'.repeat(32),revision:0,publish_at:expect.stringMatching(/Z$/)}])}]);
});

test('a finished vertical edit stays local through review and channel confirmation',async({page})=>{
  const {room,posts,sent}=await setup(page,[video(1,'Studio edit','available',{
    edit_id:'e'.repeat(32),kind:'edit',variant:'vertical'
  })]);
  await room.getByLabel('Video title').fill('Our closing play');
  await room.getByLabel('Description',{exact:true}).fill('Final round');
  await room.getByRole('button',{name:'Approve',exact:true}).click();
  const upload=room.getByRole('button',{name:'Upload or schedule',exact:true});
  await expect(upload).toBeVisible();
  expect(posts).toEqual(['edit','review']);
  await upload.click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByLabel('Visibility')).toHaveValue('private');
  await dialog.getByLabel('Audience').selectOption('general');
  await dialog.getByRole('button',{name:'Review upload'}).click();
  expect(sent).toHaveLength(0);
  await dialog.getByRole('button',{name:'Upload 1 video'}).click();
  await expect.poll(()=>sent.length).toBe(1);
  expect(sent[0]).toMatchObject({channel_id:'UC1',confirmed:true,privacy:'private',made_for_kids:false,
    items:[{id:'1'.repeat(32),revision:1,publish_at:null}]});
  await room.getByRole('button',{name:'Remove from queue'}).click();
  await expect(upload).toBeVisible();
});

test('local imports, draft edits and approval history share a single library',async({page})=>{
  const {room,posts}=await setup(page,[
    video(1,'Earlier upload','unlisted',{url:'https://youtu.be/abcdefghijk'}),
    video(2,'Next episode','scheduled',{publish_at:'2099-03-15T12:00:00Z'}),
    video(3,'Old schedule','scheduled',{publish_at:'2020-03-15T12:00:00Z'}),
    video(4,'Broken transfer','failed',{message:'Interrupted'}),
  ]);
  await room.getByRole('button',{name:/^Upcoming/}).click();
  await expect(room.getByRole('button',{name:/Next episode/})).toBeVisible();
  await expect(room.getByRole('button',{name:/Old schedule/})).toHaveCount(0);
  await room.getByRole('button',{name:/^History/}).click();
  await expect(room.getByRole('button',{name:/Old schedule/})).toBeVisible();
  await room.getByRole('button',{name:/Earlier upload/}).click();
  await expect(room.getByRole('link',{name:/Watch on YouTube/})).toHaveAttribute('href','https://youtu.be/abcdefghijk');
  await room.getByRole('button',{name:/^Needs attention/}).click();
  await expect(room.getByText('Interrupted',{exact:true})).toBeVisible();
  await room.locator('input[type=file][accept*="mp4"]').setInputFiles({name:'take.mp4',mimeType:'video/mp4',buffer:Buffer.from('fake')});
  await expect(room.getByLabel('Video title')).toHaveValue('Local video');
  await room.getByLabel('Video title').fill('Saved project');
  await room.getByRole('button',{name:'Save draft'}).click();
  await expect.poll(()=>posts.join(',')).toBe('import,review');
  await page.reload();
  await room.getByRole('searchbox').fill('project');
  await expect(room.getByLabel('Video title')).toHaveValue('Saved project');
  await expect(room.getByRole('button',{name:/Earlier upload/})).toHaveCount(0);
});

test('a duplicate export opens the prior upload without overwriting or sending it',async({page})=>{
  const {room,posts}=await setup(page,[video(1,'Already uploaded','public',{url:'https://youtu.be/abcdefghijk'}),
    video(2,'Second copy','available')]);
  await room.getByRole('button',{name:/Second copy/}).click();
  await room.getByLabel('Video title').fill('Keep this suggestion');
  await room.getByRole('button',{name:'Approve',exact:true}).click();
  await expect(room.getByRole('link',{name:/Watch on YouTube/})).toBeVisible();
  await room.getByText('Unsaved details from another copy').click();
  await expect(room.getByLabel('Unsaved text')).toHaveValue(/Keep this suggestion/);
  await room.getByRole('button',{name:'Discard unsaved text'}).click();
  await expect(room.getByLabel('Unsaved text')).toHaveCount(0);
  expect(posts).toEqual(['add']);
});

test('the release plan identifies similar files and follows only the confirmed selection',async({page})=>{
  const {room,sent}=await setup(page,[
    video(1,'Local video','approved',{kind:'local'}),
    video(2,'Local video','approved',{kind:'local'}),
  ]);
  await room.getByRole('button',{name:/^Ready/}).click();
  await expect(room.getByRole('button',{name:/Session 1.mp4/})).toBeVisible();
  await room.getByRole('button',{name:'Plan 2 ready videos'}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Visibility').selectOption('scheduled');
  await dialog.getByLabel('Audience').selectOption('general');
  await dialog.getByRole('checkbox',{name:/Session 2.mp4/}).uncheck();
  await dialog.getByRole('button',{name:'Review upload'}).click();
  await dialog.getByRole('button',{name:'Schedule 1 video'}).click();
  await expect(room.getByRole('button',{name:'Remove from queue'})).toBeVisible();
  await expect(room.getByRole('heading',{name:'Session 1.mp4'})).toBeVisible();
  expect(sent).toEqual([expect.objectContaining({privacy:'private',items:[
    {id:'1'.repeat(32),revision:0,publish_at:expect.stringMatching(/Z$/)}
  ]})]);
});

test('a first-time user can review an MP4 offline and recover from invalid input',async({page})=>{
  const {room,sent,posts}=await setup(page,[],false);
  await expect(room.getByRole('heading',{name:'Start with a finished video'})).toBeVisible();
  const add=room.getByLabel('Add a local MP4');
  await add.setInputFiles({name:'take.mp4',mimeType:'video/mp4',buffer:Buffer.alloc(0)});
  await expect(room.getByRole('alert')).toContainText('Choose an MP4');
  expect(posts).toHaveLength(0);
  await add.setInputFiles({name:'take.mp4',mimeType:'video/mp4',buffer:Buffer.from('fake')});
  await room.getByLabel('Video title').fill('A real title');
  const approve=room.getByRole('button',{name:'Approve',exact:true});
  await room.getByLabel('Description',{exact:true}).fill('ż'.repeat(2501));
  await expect(approve).toBeDisabled();
  await room.getByLabel('Description',{exact:true}).fill('Polski opis');
  await room.getByRole('button',{name:'Set aside',exact:true}).click();
  await room.getByRole('button',{name:'Restore draft'}).click();
  await expect(room.getByLabel('Video title')).toHaveValue('A real title');
  await approve.click();
  await room.getByRole('button',{name:'Upload or schedule'}).click();
  await expect(page.getByRole('button',{name:'Set up YouTube'})).toBeVisible();
  await page.getByRole('button',{name:'Review again'}).click();
  await expect(room.getByLabel('Description',{exact:true})).toHaveValue('Polski opis');
  expect(sent).toHaveLength(0);
});
