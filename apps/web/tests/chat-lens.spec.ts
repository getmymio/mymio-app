import {expect, test, type Page, type Route} from '@playwright/test';
import {HEART, mockHeart} from './heart-fixture';

const endpoint='/api/chat-lens';
const route=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/chat-lens/';
const headers={
  'Access-Control-Allow-Origin':'*',
  'Access-Control-Allow-Headers':'Content-Type, X-Mymio-Chat-Lens',
  'Access-Control-Allow-Methods':'GET, POST, OPTIONS',
};

async function setup(page:Page){
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  const calls:{path:string;body:Record<string,unknown>;header:string|undefined}[]=[];
  const state={status:'stopped' as 'reading'|'waiting'|'stopped',attached:false,sequence:0,rows:[] as {id:string;user:string;text:string;role?:string;sequence:number;platform:string;channel:string}[]};
  const match=(url:URL)=>url.origin===HEART&&url.pathname.startsWith(`${endpoint}/`);
  async function respond(request:Route){
    const req=request.request();
    const url=new URL(req.url());
    const path=url.pathname;
    if(req.method()==='OPTIONS')return request.fulfill({status:204,headers});
    const send=(data:unknown,status=200)=>request.fulfill({status,headers,json:data});
    if(path===`${endpoint}/config`)return send({models:[{id:'local-pl',name:'Bielik Fast',installed:true}],language:'pl',runtime_available:true,recommended_model_id:'local-pl'});
    if(path===`${endpoint}/source`){
      const cursor=Number(url.searchParams.get('after')??0);
      return send({status:state.status,...(state.attached?{platform:'twitch',channel:'community-arena'}:{}),cursor:state.sequence,messages:state.rows.filter(row=>row.sequence>cursor)});
    }
    const body=req.postDataJSON()??{};
    calls.push({path,body,header:req.headers()['x-mymio-chat-lens']});
    if(path===`${endpoint}/session`){
      state.status=body.action==='start'?'waiting':'stopped';
      state.attached=false;
      return send({status:state.status,...(state.status==='waiting'?{code:'chat-lens-local-44',expires_at:new Date(Date.now()+180000).toISOString()}:{})});
    }
    const messages=body.messages as {id:string;text:string;role?:string}[];
    return send({mode:body.model_id==='rules'?'rules':'ai',model_id:'local-pl',highlights:messages.flatMap(row=>{
      if(row.text.includes('@ada'))return [{id:row.id,priority:100,reason:'Direct mention'}];
      if(row.role==='moderator')return [{id:row.id,priority:90,reason:'Moderator announcement'}];
      if(row.text.includes('schedule')||row.text.includes('zaczyna'))return [{id:row.id,priority:65,reason:'Schedule update'}];
      return [];
    })});
  }
  await page.route(match,respond);
  return {heart,calls,state};
}

test('tries a sample then highlights pasted chat using saved personal focus and local rules',async({page})=>{
  const {calls,heart}=await setup(page);
  await page.goto(route);
  await expect(page.getByRole('heading',{name:'Chat Lens',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Try a sample'}).click();
  const top=page.getByRole('region',{name:'Highlights'});
  await expect(top.getByText('Moderator announcement')).toBeVisible();
  await expect(page.getByRole('region',{name:'Recent chat'}).getByText('gg gg gg',{exact:true})).toBeVisible();
  await expect(top.getByText('gg gg gg',{exact:true})).toHaveCount(0);

  await page.locator('.lens-focus summary').click();
  await page.getByLabel('Your chat name',{exact:true}).fill('ada');
  await page.getByLabel('Words or phrases to watch',{exact:false}).fill('schedule, turniej');
  await page.getByLabel('Chat language',{exact:true}).selectOption('pl');
  await page.getByLabel('Ranking model',{exact:true}).selectOption('rules');
  await page.getByRole('button',{name:'Save highlight settings'}).click();
  await page.getByPlaceholder('One message per line. You can use Name: message.').fill('Nika: @ada kolejny mecz zaczyna się za 15 minut\nFinn: tiny update');
  await page.getByRole('button',{name:'Highlight messages'}).click();
  await expect(top.getByText('Direct mention',{exact:true})).toBeVisible();
  expect(calls.find(call=>call.path===`${endpoint}/rank`&&call.body.messages instanceof Array&&call.body.messages.some(row=>row.id==='paste-0'))).toMatchObject({
    header:'1',body:{username:'ada',keywords:['schedule','turniej'],language:'pl',model_id:'rules'},
  });
  expect(heart.requests.filter(request=>request.path.startsWith('/api/live/'))).toEqual([]);
  await page.reload();
  await page.locator('.lens-focus summary').click();
  await expect(page.getByLabel('Your chat name',{exact:true})).toHaveValue('ada');
  await expect(page.getByLabel('Ranking model',{exact:true})).toHaveValue('rules');
});

test('pairs a browser, pauses and resumes live highlights, then stops reading',async({page})=>{
  const {calls,state}=await setup(page);
  await page.goto(route);
  await page.getByRole('button',{name:'Connect a browser tab'}).click();
  const setupDialog=page.getByRole('dialog',{name:'Connect a browser tab'});
  await expect(setupDialog.getByRole('link',{name:'Download browser companion'})).toHaveAttribute('href',/\/api\/chat-lens\/extension$/);
  await setupDialog.getByRole('button',{name:'Get pairing code'}).click();
  await expect(setupDialog.getByLabel('Pairing code')).toHaveValue('chat-lens-local-44');
  state.rows.push({id:'browser-1',user:'Mira',text:'Schedule update: stream starts in one minute.',role:'moderator',sequence:1,platform:'twitch',channel:'community-arena'});
  state.sequence=1;
  state.status='reading';
  state.attached=true;
  await setupDialog.getByRole('button',{name:'Go to highlights'}).click();
  const top=page.getByRole('region',{name:'Highlights'});
  await expect(top.getByText('Moderator announcement')).toBeVisible();
  await top.getByRole('button',{name:'Pause feed'}).click();
  state.rows.push({id:'browser-2',user:'Wren',text:'New schedule for the final round.',sequence:2,platform:'twitch',channel:'community-arena'});
  state.sequence=2;
  await expect(top.getByText('New schedule for the final round.')).toHaveCount(0);
  await top.getByRole('button',{name:'Resume feed'}).click();
  await expect(top.getByText('New schedule for the final round.')).toBeVisible();
  state.status='waiting';
  await expect(page.getByText('Waiting for chat · Twitch · community-arena',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Stop reading'}).click();
  await expect(page.getByRole('button',{name:'Connect a browser tab'})).toBeVisible();
  expect(calls.filter(call=>call.path===`${endpoint}/session`).map(call=>[call.body.action,call.header])).toEqual([['start','1'],['stop','1']]);
});

test('preserves a personal mention while reducing a burst to bounded batches',async({page})=>{
  const {calls,state}=await setup(page);
  await page.goto(route);
  await page.locator('.lens-focus summary').click();
  await page.getByLabel('Your chat name',{exact:true}).fill('ada');
  await page.getByRole('button',{name:'Save highlight settings'}).click();
  const rows=Array.from({length:110},(_,index)=>({id:`burst-${index}`,user:'Chat regular',text:'gg gg',sequence:index+1,platform:'twitch',channel:'community-arena'}));
  rows[4]={...rows[4],user:'Mira',text:'@ada here is the official schedule.'};
  state.rows=rows;
  state.sequence=rows.length;
  state.status='reading';
  state.attached=true;
  await expect(page.getByRole('region',{name:'Highlights'}).getByText('Direct mention',{exact:true})).toBeVisible();
  await expect(page.getByText('38 messages were skipped',{exact:false})).toBeVisible();
  expect(calls.filter(call=>call.path===`${endpoint}/rank`).every(call=>Array.isArray(call.body.messages)&&call.body.messages.length<=24)).toBe(true);
});
