import {expect,test} from '@playwright/test';
import {mockLanguageChat} from './live-language-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('configures a local reward and refunds a viewer from Live chat tools',async({page})=>{
  await mockLanguageChat(page);
  const connected={connected:true,capabilities:{chat_send:true}};
  await page.route('**/api/chatbot/live',route=>route.fulfill({json:{
    settings:{revision:0,enabled:true,platforms:['twitch'],persona_replies:false,command:'!ask',mentions:false,
      review_replies:true,cooldown_seconds:30,flag_links:false,flag_caps:false,flag_repeats:false,banned_phrases:[],
      delete_flagged:false,twitch_reward_id:'',kick_reward_id:''},
    providers:{twitch:connected,kick:{connected:false},youtube:{connected:false}},pending:0,items:[],recent:[],
  }}));
  await page.route('**/api/chatbot/tools',route=>route.fulfill({json:{
    settings:{revision:0,enabled:true,quotes_enabled:true,commands:[],timers:[]},
    quotes:[],queue:{open:false,platform:null,title:'',capacity:25,entries:[]},poll:null,giveaway:null,
  }}));
  let settings:{revision:number;enabled:boolean;points_name:string;command:string;points_per_award:number;interval_seconds:number;
    rewards:{code:string;name:string;cost:number;enabled:boolean}[]}={
    revision:0,enabled:false,points_name:'points',command:'loyalty',points_per_award:1,interval_seconds:60,rewards:[],
  };
  let redemptions:{id:string;platform:string;name:string;reward:string;cost:number;status:string}[]=[];
  let balance=15, requests=0;
  await page.route('**/api/chatbot/loyalty**',route=>{
    const request=route.request();
    requests+=1;
    if(request.method()==='PUT')settings={...request.postDataJSON(),revision:settings.revision+1};
    if(request.method()==='POST'){
      expect(request.headers()['x-mymio-launchpad']).toBe('1');
      expect(request.postDataJSON()).toEqual({decision:'refunded'});
      redemptions=redemptions.map(item=>({...item,status:'refunded'}));
      balance+=10;
    }
    return route.fulfill({json:{settings,redemptions,leaderboard:{twitch:[{name:'Ada',balance}]}}});
  });

  await page.goto(prefix+'/streamer/?tab=chat');
  await page.getByRole('button',{name:'Chat bot',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Chat bot',exact:true});
  await dialog.getByRole('tab',{name:'Chat tools',exact:true}).click();
  const panel=dialog.locator('.chatbot-panel').filter({has:page.getByText('Loyalty points',{exact:true})});
  expect(requests).toBe(0);
  await panel.locator(':scope > summary').click();
  await panel.getByRole('switch',{name:'Loyalty points',exact:true}).click();
  await expect(panel.getByRole('switch',{name:'Loyalty points',exact:true})).toHaveAttribute('aria-checked','true');
  await panel.getByText('Add a loyalty reward',{exact:true}).click();
  await panel.getByLabel('Chat code').fill('next-game');
  await panel.getByLabel('Reward name').fill('Choose the next game');
  await panel.getByRole('button',{name:'Add reward',exact:true}).click();
  await expect(panel.getByRole('status')).toHaveText('Loyalty reward saved.');
  expect(settings.rewards).toEqual([{code:'next-game',name:'Choose the next game',cost:10,enabled:true}]);
  redemptions=[{id:'redemption-1',platform:'twitch',name:'Ada',reward:'Choose the next game',cost:10,status:'pending'}];
  await panel.getByRole('button',{name:'Refresh balances'}).click();
  await expect(panel.getByRole('list',{name:'Pending loyalty requests'})).toContainText('Ada · Twitch · 10 points');
  await panel.getByRole('button',{name:'Refund points'}).click();
  await expect(panel.getByRole('status')).toHaveText('Points refunded.');
  await expect(panel.getByRole('list',{name:'Pending loyalty requests'})).toHaveCount(0);
  await panel.getByText('Leaderboard and reward history',{exact:true}).click();
  await expect(panel.getByText('25 points',{exact:true})).toBeVisible();
  await expect(panel.getByRole('list',{name:'Recent loyalty rewards'})).toContainText('Refunded');
});
