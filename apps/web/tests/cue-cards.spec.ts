import {expect, test, type Page, type Route} from '@playwright/test';
import {HEART, mockHeart} from './heart-fixture';
import type {ChatQuestion, CuePlan, CueSnapshot} from '../src/components/cue-cards-model';

const endpoint='/api/cue-cards';
const view=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/cue-cards/';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Mymio-Cue-Cards','Access-Control-Allow-Methods':'GET, POST, DELETE, OPTIONS'};
const chat:ChatQuestion={id:'message-1',user:'Ada',text:'What was the best round?',platform:'twitch',created_at:'2026-12-11T12:00:00Z'};

async function cueFixture(page:Page) {
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  const calls:{path:string;body:Record<string,unknown>;header:string|undefined}[]=[];
  const state:CueSnapshot={
    revision:0,plans:[],run:null,questions:[],obs:{connected:true,scenes:['Game','Break']},moderator_pins:false,server_time:'',
  };
  const match=(url:URL)=>url.origin===HEART&&(url.pathname===endpoint||url.pathname.startsWith(endpoint+'/'));
  async function handle(route:Route) {
    const req=route.request();
    const path=new URL(req.url()).pathname;
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers});
    const send=(data:unknown,status=200)=>route.fulfill({status,headers,json:data});
    const current=()=>({...state,server_time:new Date().toISOString()});
    if(req.method()==='GET'){
      if(path===endpoint+'/chat')return send({messages:[chat]});
      if(path===endpoint+'/show-options')return send({boards:[{id:'recap',name:'Recap board'}],items:['Welcome video'],media:['Welcome video']});
      if(path.endsWith('/readiness'))return send({messages:[],checklist:[],connected:true});
      return send(current());
    }
    const body=(req.postDataJSON()??{}) as Record<string,unknown>;
    calls.push({path,body,header:req.headers()['x-mymio-cue-cards']});
    if(body.revision!==state.revision)return send({detail:'Cue Cards changed in another window.'},409);
    state.revision++;
    if(path===endpoint+'/plans'){
      const draft=body as unknown as CuePlan;
      const plan:CuePlan={id:draft.id??'local-show',title:draft.title,setup:draft.setup,cues:draft.cues.map((cue,index)=>({...cue,id:cue.id??`cue-${index}`}))};
      state.plans=[plan];
      return send({...current(),saved_plan_id:plan.id});
    }
    if(path===endpoint+'/run'){
      if(body.action==='start')state.run={plan_id:state.plans[0].id!,cue_id:state.plans[0].cues[0].id!,started_at:new Date().toISOString(),scene_switching:body.scene_switching===true,scene_result:null};
      if(body.action==='next'&&state.run)state.run={...state.run,cue_id:state.plans[0].cues[1].id!,started_at:new Date().toISOString()};
    }
    if(path===endpoint+'/questions'){
      if(body.action==='pin')state.questions.push({...chat,id:'pin-1',origin_id:chat.id,answered:false});
      if(body.action==='add')state.questions.push({id:'manual-1',text:String(body.text),user:'',platform:null,answered:false,created_at:chat.created_at});
      if(body.action==='answer'||body.action==='reopen')state.questions=state.questions.map(question=>question.id===body.id?{...question,answered:body.action==='answer'}:question);
    }
    if(path===endpoint+'/preferences')state.moderator_pins=body.moderator_pins===true;
    if(path===endpoint+'/show-action')return send({...current(),show_message:'OBS confirmed the source.'});
    return send(current());
  }
  await page.context().route(match,handle);
  await page.route(match,handle);
  return {heart,calls,state};
}

test('checks a private OBS preview before taking it live and restores the holding scene',async({page})=>{
  await cueFixture(page);
  const production='/api/obs-production';
  const routeHeaders={...headers,'Access-Control-Allow-Headers':'Content-Type, X-Mymio-Obs-Production','Access-Control-Allow-Methods':'GET, POST, PUT, OPTIONS'};
  const calls:string[]=[];
  const desktop={connected:true,studio_mode:true,program:'Game',preview:'Game',scenes:['Game','Interview','Holding'],
    collection:'Studio',holding:null as string|null,return_scene:null as string|null,media_message:'',automation:null};
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith(production),async route=>{
    const request=route.request(), path=new URL(request.url()).pathname.slice(production.length);
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers:routeHeaders});
    if(request.method()==='GET')return route.fulfill({headers:routeHeaders,json:path==='/frames'?
      {program:{name:desktop.program,image:null},preview:{name:desktop.preview,image:null}}:desktop});
    expect(request.headers()['x-mymio-obs-production']).toBe('1');
    calls.push(path);
    const input=request.postDataJSON();
    if(path==='/preview')desktop.preview=input.scene;
    if(path==='/take'){expect(input).toEqual({program:'Game',scene:'Interview'});desktop.program=desktop.preview;}
    if(path==='/holding'){expect(input.collection).toBe('Studio');desktop.holding=input.scene;}
    if(path==='/hold'){desktop.return_scene=desktop.program;desktop.program=desktop.holding!;}
    if(path==='/restore'){desktop.program=desktop.return_scene!;desktop.return_scene=null;}
    return route.fulfill({headers:routeHeaders,json:desktop});
  });
  await page.goto(view);
  await page.getByText('OBS production',{exact:true}).click();
  const take=page.getByRole('button',{name:'Take live'});
  await expect(take).toBeDisabled();
  await page.getByLabel('Next scene',{exact:true}).selectOption('Interview');
  await page.getByRole('button',{name:'Set preview'}).click();
  await expect(take).toBeEnabled();
  expect(calls).toEqual(['/preview']);
  await take.click();
  await page.getByRole('button',{name:'Choose holding scene'}).click();
  await page.getByRole('combobox',{name:'Holding scene',exact:true}).selectOption('Holding');
  await page.getByRole('button',{name:'Save holding scene'}).click();
  await page.getByRole('button',{name:'Go to Holding'}).click();
  await page.getByRole('button',{name:'Return to Interview'}).click();
  await expect(take).toBeDisabled();
  expect(calls).toEqual(['/preview','/take','/holding','/hold','/restore']);
});

test('previewing a pinned question is private until the operator shows it',async({page})=>{
  await cueFixture(page);
  const featuredEndpoint='/api/streamer/chat-overlay/featured';
  const stageHeaders={...headers,'Access-Control-Allow-Headers':'Content-Type, X-Mymio-Launchpad'};
  const calls:Record<string,unknown>[]=[];
  let card:(ChatQuestion&{id:string})|null=null;
  await page.route(HEART+featuredEndpoint,async route=>{
    const method=route.request().method();
    if(method==='OPTIONS')return route.fulfill({status:204,headers:stageHeaders});
    if(method==='POST'){
      const payload=route.request().postDataJSON();calls.push(payload);
      card=payload.action==='show'?{...chat,id:'pin-1'}:null;
    }
    return route.fulfill({headers:stageHeaders,json:{key:'a'.repeat(32),card,paired_moderators:false}});
  });
  await page.goto(view);
  const list=page.getByRole('region',{name:'Pinned questions'});
  await list.getByRole('button',{name:'Pin from chat'}).click();
  const recent=page.getByRole('dialog',{name:'Pin from chat'});
  await recent.getByRole('button',{name:'Pin question'}).click();
  await recent.getByRole('button',{name:'Close dialog'}).click();
  await list.getByRole('button',{name:'Preview for stream'}).click();
  const preview=page.getByRole('dialog',{name:'Preview a question'});
  await expect(preview.getByText(chat.text)).toBeVisible();
  expect(calls).toEqual([]);
  await preview.getByRole('button',{name:'Show on stream'}).click();
  await expect(preview.getByText('This question is on the live source.')).toBeVisible();
  await preview.getByRole('button',{name:'Clear from stream'}).click();
  await expect(preview.getByText('The featured question is cleared.')).toBeVisible();
  expect(calls).toEqual([{action:'show',source:'pin',id:'pin-1'},{action:'clear'}]);
  await preview.getByText('OBS source and appearance').click();
  await expect(preview.getByLabel('Featured question Browser Source URL')).toHaveValue(/mode=featured/);
});

test('save and reorder a show plan, then advance the main workspace from the detached producer panel',async({page})=>{
  const {calls,heart}=await cueFixture(page);
  await page.goto(view);
  await page.getByRole('button',{name:'Create a show plan'}).click();
  await page.getByRole('button',{name:/Community night/}).click();
  const editor=page.getByRole('dialog',{name:'Set up your show'});
  await editor.getByLabel('Plan name').fill('Friday game night');
  await editor.getByRole('button',{name:/Round one/}).click();
  await editor.getByLabel('Segment name').fill('Opening round');
  await editor.getByLabel('Talking points').fill('Say hello to the first team.');
  await editor.getByLabel('Set a time target').check();
  await editor.getByLabel('Minutes',{exact:true}).fill('5');
  await editor.getByRole('combobox',{name:'OBS scene',exact:true}).selectOption('Game');
  await editor.getByRole('button',{name:'Move up'}).click();
  await editor.getByRole('button',{name:'Save plan'}).click();
  await expect(page.getByRole('combobox',{name:'Choose a plan'})).toHaveValue('local-show');
  await expect(page.getByLabel('Switch OBS scenes as cues change')).not.toBeChecked();
  await page.getByRole('button',{name:'Start show'}).click();
  await expect(page.getByRole('heading',{name:'Opening round'})).toBeVisible();
  await expect(page.getByRole('timer')).toBeVisible();
  await expect(page.getByText('Say hello to the first team.')).toBeVisible();
  const popupPromise=page.waitForEvent('popup');
  await page.getByRole('link',{name:'Open producer panel'}).click();
  const popup=await popupPromise;
  await expect(popup.getByRole('heading',{name:'Opening round'})).toBeVisible();
  await expect(popup.getByRole('navigation',{name:'Main navigation'})).toHaveCount(0);
  await popup.getByRole('button',{name:'Next cue'}).click();
  await expect(popup.getByRole('heading',{name:'Welcome and rules'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Welcome and rules'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Opening round'})).toHaveCount(0);
  expect(calls[0].body).toMatchObject({title:'Friday game night',cues:[{title:'Opening round',notes:'Say hello to the first team.',seconds:300,scene:'Game'},...Array(4).fill(expect.any(Object))]});
  expect(calls[1].body).toMatchObject({action:'start',scene_switching:false});
  expect(calls[2].body).toMatchObject({action:'next'});
  expect(calls.map(call=>call.header)).toEqual(['1','1','1']);
  expect(heart.requests.filter(request=>request.path.startsWith('/api/live/'))).toEqual([]);
  await popup.close();
});

test('pin a chat question, add a private note, and mark a question as answered',async({page})=>{
  const {calls}=await cueFixture(page);
  await page.goto(view);
  const list=page.getByRole('region',{name:'Pinned questions'});
  await list.getByRole('button',{name:'Pin from chat'}).click();
  const recent=page.getByRole('dialog',{name:'Pin from chat'});
  await expect(recent.getByText(chat.text)).toBeVisible();
  await recent.getByRole('button',{name:'Pin question'}).click();
  await expect(recent.getByRole('button',{name:'Pinned',exact:true})).toBeDisabled();
  await recent.getByRole('button',{name:'Close dialog'}).click();
  await expect(list.getByText(chat.text)).toBeVisible();
  await list.getByRole('button',{name:'Add question'}).click();
  await list.getByLabel('Question',{exact:true}).fill('Thank the guest after this question.');
  await list.getByRole('button',{name:'Save question'}).click();
  await list.getByRole('button',{name:'Mark question from Ada answered'}).click();
  await list.getByText('Answered questions (1)').click();
  await expect(list.getByRole('button',{name:'Reopen question from Ada'})).toBeVisible();
  await list.getByText('Let moderators pin questions').click();
  await expect(list.getByText('!cue Question text')).toBeVisible();
  await list.getByLabel('Allow pins from channel moderators').check();
  await expect(list.getByLabel('Allow pins from channel moderators')).toBeChecked();
  await expect(list.getByLabel('Allow pins from channel moderators')).toBeEnabled();
  expect(calls.map(call=>call.body.action??call.body.moderator_pins)).toEqual(['pin','add','answer',true]);
});

test('reuse a show setup and follow the speaker script in a private teleprompter',async({page})=>{
  const {calls}=await cueFixture(page);
  await page.goto(view);
  await page.getByRole('button',{name:'Create a show plan'}).click();
  await page.getByRole('button',{name:/Interview/}).click();
  const editor=page.getByRole('dialog',{name:'Set up your show'});
  await editor.getByText('Teleprompter script',{exact:true}).click();
  await editor.getByLabel('Script for this segment').fill('Welcome to this week’s show.');
  await editor.getByLabel('OBS scene',{exact:true}).selectOption('Game');
  await editor.getByText('Show setup',{exact:true}).click();
  const intro=editor.getByRole('group',{name:'Intro video'});
  await intro.getByLabel('Scene',{exact:true}).selectOption('Game');
  await intro.getByLabel('Source',{exact:true}).selectOption('Welcome video');
  await editor.getByLabel('Launchpad board').selectOption('recap');
  await editor.getByLabel(/Recording checklist/).fill('Listen to both microphones\nCheck the guest name');
  await editor.getByLabel('Preselect automatic scene changes for new shows').check();
  await editor.getByRole('button',{name:'Save plan'}).click();
  await expect(page.getByLabel('Switch OBS scenes as cues change')).toBeChecked();
  await page.getByRole('button',{name:'Check setup'}).click();
  await expect(page.getByText('Saved scenes and sources are available in OBS.')).toBeVisible();
  await page.getByLabel('Listen to both microphones').check();
  await expect(page.getByRole('link',{name:'Open saved Launchpad board'})).toHaveAttribute('href',/board=recap$/);
  await page.getByRole('button',{name:'Start show'}).click();
  await page.getByText('Saved show controls',{exact:true}).click();
  await page.getByRole('button',{name:'Play intro'}).click();
  await expect(page.getByText('OBS confirmed the source.')).toBeVisible();
  const popupPromise=page.waitForEvent('popup');
  await page.getByRole('link',{name:'Open teleprompter'}).click();
  const popup=await popupPromise;
  await expect(popup.getByRole('region',{name:'Current script'})).toHaveText('Welcome to this week’s show.');
  await expect(popup.getByRole('navigation',{name:'Main navigation'})).toHaveCount(0);
  await popup.getByRole('button',{name:'Next cue'}).click();
  await expect(page.getByRole('heading',{name:'Main conversation'})).toBeVisible();
  await expect(popup.getByRole('region',{name:'Current script'})).toHaveText(/Start with how the guest/);
  expect(calls[0].body).toMatchObject({setup:{board_id:'recap',intro:{scene:'Game',source:'Welcome video'}}});
  await popup.close();
});
