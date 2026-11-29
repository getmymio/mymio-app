import {expect,test,type Page} from '@playwright/test';
import {HEART} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const path='/api/chat/channel-knowledge';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,PUT,OPTIONS'};
type Card={id:string|null;title:string;answer:string;language:string;aliases:string[]};
type Save={expected_revision:number;enabled:boolean;cards:Card[]};
const original:Card={id:'a'.repeat(32),title:'Community server',answer:'The public invite is in the channel panels.',language:'all',aliases:['join the server']};

async function setup(page:Page,cards:Card[]=[]){
  const live=await mockLiveExtras(page);
  const state={enabled:true,revision:0,cards,limit:40};
  const saves:Save[]=[];
  const calls={reads:0,readFailure:false};
  await page.route(HEART+path,async route=>{
    const request=route.request();
    if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(request.method()==='GET'){
      calls.reads++;
      if(calls.readFailure){await route.fulfill({headers,status:503,json:{detail:'The local library is temporarily unavailable.'}});return;}
      await route.fulfill({headers,json:state});return;
    }
    const body=request.postDataJSON() as Save;
    saves.push(body);
    if(body.expected_revision!==state.revision){await route.fulfill({headers,status:409,json:{detail:'Channel knowledge changed elsewhere.'}});return;}
    state.revision++;
    state.enabled=body.enabled;
    state.cards=body.cards.map((card,index)=>({...card,id:card.id??String(index+1).padStart(32,'0')}));
    await route.fulfill({headers,json:state});
  });
  await page.goto(`${prefix}/streamer/?tab=chat`);
  return {live,state,saves,calls};
}

async function openLibrary(page:Page){
  await page.getByRole('button',{name:'Stream context & viewer memory',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Stream context & viewer memory',exact:true});
  const tab=dialog.getByRole('tab',{name:'Channel knowledge',exact:true});
  if(await tab.getAttribute('aria-selected')!=='true')await tab.click();
  return dialog.getByRole('tabpanel',{name:'Channel knowledge',exact:true});
}

test('loads on demand, preserves a draft, and explicitly saves, pauses and removes facts',async({page})=>{
  const {live,state,saves,calls}=await setup(page);
  expect(calls.reads).toBe(0);
  await page.getByRole('button',{name:'Stream context & viewer memory',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Stream context & viewer memory',exact:true});
  const context=dialog.getByRole('tab',{name:'Stream context',exact:true});
  await expect(dialog.getByLabel('Current game')).toBeVisible();
  expect(calls.reads).toBe(0);
  await context.press('End');
  const tab=dialog.getByRole('tab',{name:'Channel knowledge',exact:true});
  await expect(tab).toBeFocused();
  await expect(tab).toHaveAttribute('aria-selected','true');
  const panel=dialog.getByRole('tabpanel',{name:'Channel knowledge',exact:true});
  await panel.getByRole('button',{name:'Add a fact',exact:true}).click();
  await expect(panel.getByLabel('Fact title')).toBeFocused();
  await expect(panel.getByRole('button',{name:'Save channel knowledge',exact:true})).toBeDisabled();
  await panel.getByLabel('Fact title').fill('Plan transmisji');
  await panel.getByLabel('Public answer').fill('W piątek o dwudziestej.');
  await panel.getByLabel('Match phrases').fill('kiedy gramy\nplan transmisji');
  await panel.getByLabel('Reply language').selectOption('pl');
  await context.click();
  await tab.click();
  await expect(panel.getByLabel('Public answer')).toHaveValue('W piątek o dwudziestej.');
  expect(calls.reads).toBe(1);
  expect(saves).toHaveLength(0);
  await panel.getByRole('button',{name:'Save channel knowledge',exact:true}).click();
  await expect(panel.getByRole('status')).toContainText('Channel knowledge saved.');
  expect(saves[0]).toEqual({expected_revision:0,enabled:true,cards:[{
    id:null,title:'Plan transmisji',answer:'W piątek o dwudziestej.',language:'pl',aliases:['kiedy gramy','plan transmisji'],
  }]});

  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();
  const reopened=await openLibrary(page);
  await reopened.getByRole('button',{name:'Edit Plan transmisji',exact:true}).click();
  await expect(reopened.getByLabel('Public answer')).toHaveValue('W piątek o dwudziestej.');
  await reopened.getByLabel('Use channel knowledge in persona replies').uncheck();
  await reopened.getByRole('button',{name:'Save channel knowledge',exact:true}).click();
  await expect(reopened.getByRole('status')).toContainText('Channel knowledge is paused.');
  expect(state.enabled).toBe(false);
  expect(state.cards).toHaveLength(1);

  await reopened.getByRole('button',{name:'Edit Plan transmisji',exact:true}).click();
  await reopened.getByRole('button',{name:'Remove fact',exact:true}).click();
  expect(state.cards).toHaveLength(1);
  await reopened.getByRole('button',{name:'Save channel knowledge',exact:true}).click();
  await expect(reopened.getByRole('status')).toContainText('Channel knowledge saved.');
  expect(state.cards).toEqual([]);
  expect(live.requests.filter(request=>request.path.includes('reply'))).toHaveLength(0);
});

test('offers retry and an explicit resolution of a version conflict',async({page})=>{
  const {state,saves,calls}=await setup(page,[{...original}]);
  calls.readFailure=true;
  const panel=await openLibrary(page);
  await expect(panel.getByRole('alert')).toContainText('temporarily unavailable');
  calls.readFailure=false;
  await panel.getByRole('button',{name:'Retry loading channel knowledge',exact:true}).click();
  await panel.getByRole('button',{name:'Edit Community server',exact:true}).click();
  await panel.getByLabel('Public answer').fill('My new community invite instructions.');
  state.cards=[];
  state.revision++;
  await panel.getByRole('button',{name:'Save channel knowledge',exact:true}).click();
  await expect(panel.getByRole('alert')).toContainText('Your draft is kept.');
  await expect(panel.getByLabel('Public answer')).toHaveValue('My new community invite instructions.');
  await expect(panel.getByRole('button',{name:'Save channel knowledge',exact:true})).toBeDisabled();
  await panel.getByRole('button',{name:'Check saved library',exact:true}).click();
  await expect(panel.getByText('See the saved library (0 facts)')).toBeVisible();
  await panel.getByRole('button',{name:'Keep my draft',exact:true}).click();
  await expect(panel.getByLabel('Public answer')).toHaveValue('My new community invite instructions.');
  expect(saves).toHaveLength(1);
  await panel.getByRole('button',{name:'Save channel knowledge',exact:true}).click();
  await expect(panel.getByRole('status')).toContainText('Channel knowledge saved.');
  expect(saves[1]).toMatchObject({expected_revision:1,cards:[{id:null,answer:'My new community invite instructions.'}]});
});
