import {expect,test} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const endpoint='/api/streamer/automations';

test('Streamer can save an automation, test the trigger without side effects, and confirm a single live action',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await mockLiveExtras(page);
  type Rule={id:string;name:string;tile_id:string;enabled:boolean;cooldown_seconds:number;trigger:Record<string,unknown>};
  let settings:{revision:number;enabled:boolean;rules:Rule[]}={revision:0,enabled:false,rules:[]};
  let history:{id:string;rule_name:string;trigger:string;status:string;message:string;started_at:string}[]=[];
  const actions:{name:string;data?:unknown}[]=[];
  await page.route(/\/api\/streamer\/automations(?:\/[^/]+\/(?:test|run))?$/,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    expect(request.headers()['x-mymio-launchpad']).toBe('1');
    if(path.endsWith('/test')){
      actions.push({name:'test',data:request.postDataJSON()});
      await route.fulfill({json:{matched:true,message:'This input matches the saved rule.'}});
    }else if(path.endsWith('/run')){
      actions.push({name:'run'});
      history=[{id:'receipt',rule_name:'Thank the sponsor',trigger:'manual',status:'complete',message:'Show cue finished.',started_at:'2026-11-26T10:00:00Z'}];
      await route.fulfill({status:202,json:{message:'Launchpad action queued.',run_id:'receipt'}});
    }else{
      if(request.method()==='PUT'){
        const saved=request.postDataJSON();
        expect(saved.revision).toBe(settings.revision);
        settings={...saved,revision:settings.revision+1};
        actions.push({name:'put',data:saved});
      }
      await route.fulfill({json:{...settings,history,pending:0,message:null,buttons:[{id:'thanks',name:'Show sponsor',board:'Main'}]}});
    }
  });
  await page.goto(app+'/streamer/?tab=tools');
  const panel=page.getByRole('region',{name:'Stream automations'});
  await expect(panel.getByRole('switch',{name:'Enable automations'})).not.toBeChecked();
  await panel.getByRole('button',{name:'New automation'}).click();
  const editor=page.getByRole('dialog',{name:'New automation'});
  await editor.getByLabel('Name',{exact:true}).fill('Thank the sponsor');
  await editor.getByLabel('Minimum donation amount').fill('20');
  await editor.getByLabel('Currency').fill('pln');
  await editor.getByLabel('Run this Launchpad button').selectOption('thanks');
  await editor.getByRole('button',{name:'Save automation'}).click();
  await expect(panel.getByText('Thank the sponsor',{exact:true})).toBeVisible();
  expect(settings.rules[0]).toMatchObject({enabled:true,tile_id:'thanks',cooldown_seconds:15,
    trigger:{kind:'donation',minimum_amount:20,currency:'PLN'}});
  await panel.getByRole('button',{name:'Test Thank the sponsor'}).click();
  const demo=page.getByRole('dialog',{name:'Test automation'});
  await demo.getByRole('button',{name:'Check trigger'}).click();
  await expect(demo.getByText('This input matches the saved rule.')).toBeVisible();
  expect(actions).toHaveLength(2);
  expect(actions[1]).toEqual({name:'test',data:{kind:'donation',amount:20,currency:'PLN'}});
  await demo.getByText('Run the action on stream',{exact:true}).click();
  await demo.getByRole('button',{name:'Prepare one run'}).click();
  expect(actions).toHaveLength(2);
  await demo.getByRole('button',{name:'Confirm and run'}).click();
  await expect(demo).not.toBeVisible();
  await expect(panel.getByText('Show cue finished.')).toBeVisible();
  expect(actions[2]).toEqual({name:'run'});
  await panel.getByRole('switch',{name:'Enable automations'}).click();
  await expect(panel.getByRole('switch',{name:'Enable automations'})).toBeChecked();
  expect(settings.enabled).toBe(true);

  await page.route('**/api/chatbot/live/twitch/rewards',route=>route.fulfill({json:{rewards:[{id:'reward-123',title:'Play a cue',cost:250}]}}));
  await panel.getByRole('button',{name:'New automation'}).click();
  await editor.getByLabel('When this happens').selectOption('reward');
  await editor.getByRole('button',{name:'Load channel rewards'}).click();
  await editor.getByRole('combobox',{name:'Channel reward',exact:true}).selectOption('reward-123');
  await expect(editor.getByLabel('Reward ID')).toHaveValue('reward-123');
});
