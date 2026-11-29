import {expect,test,type Page,type WebSocketRoute} from '@playwright/test';
import type {PadChatMessage,PadState} from '../src/components/launchpad-types';
import {mockHeart} from './heart-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const sections=(page:Page)=>page.getByRole('navigation',{name:'Launchpad sections'});

type Command={id:string;op:string;data:Record<string,unknown>};
type Reply=(command:Command)=>Record<string,unknown>;

async function launchpadFixture(page:Page,options:{remote?:boolean;moderator?:boolean;reply?:Reply;popup?:boolean}={}){
  const moderator=options.moderator??false;
  const remote=options.remote??moderator;
  const donation={
    id:'tip-1',user:'Finch',amount:12,currency:'GBP',text:'Have a good stream!',status:'delivered',is_test:false,
  };
  const state:PadState={
    board:{revision:1,tiles:moderator?[
      {id:'prediction',label:'Match prediction',color:'blue',icon:'star',steps:[{action:'twitch_create_prediction',settings:{title:'Who wins?',outcomes:['Us','Them'],duration:60}}]},
      {id:'unavailable',label:'Scene change',color:'blue',icon:'scene',steps:[{action:'obs_scene',scene:'Break'}]},
    ]:[]},profiles:[],personas:[],sounds:[],
    quick:{profile_id:null,persona_id:null,persona_enabled:false,sound_id:null},
    queue:{paused:false,counts:{},active:null,items:[donation]},
    obs:{status:'connected',scene:'Main stream'},
    dashboard:{recent:[donation],totals:[{currency:'GBP',amount:12,count:1}],goals:[]},
    feed:{
      activity:[
        {id:'event-raid',kind:'raid',provider:'streamelements',platform:'twitch',channel:'greenroom',
          user:'Nightingale',created_at:'2026-11-26T19:41:00.000Z'},
        {id:'event-follow',kind:'follow',provider:'streamelements',platform:'youtube',channel:'highlights',
          user:'Robin',created_at:'2026-11-26T19:40:00.000Z'},
        {id:'event-tip',kind:'tip',provider:'streamlabs',platform:'streamlabs',
          user:donation.user,text:donation.text,amount:12,currency:'GBP',first_seen:true,
          created_at:'2026-11-26T19:39:00.000Z',alert_id:donation.id},
      ],
      chat:[
        {id:'chat-twitch',platform:'twitch',channel:'greenroom',user:'Wren',text:'Good evening from Twitch!',created_at:'2026-11-26T19:42:00.000Z'},
        {id:'chat-youtube',platform:'youtube',channel:'highlights',user:'Jay',text:'Hello from YouTube!',created_at:'2026-11-26T19:41:00.000Z'},
        {id:'chat-kick',platform:'kick',channel:'greenroom',user:'Avery',text:'Checking in from Kick!',created_at:'2026-11-26T19:40:00.000Z'},
      ],
      providers:[{provider:'streamelements',status:'connected',activity_status:'connected',chat_status:'connected'}],
    },
    twitch:{connected:true,channel:{id:'channel1',login:'greenroom'},
      capabilities:{channel_settings:true,chat_send:true,polls_read:true,polls_manage:true}},
  };
  const commands:Omit<Command,'id'>[]=[];
  const sockets=new Set<WebSocketRoute>();
  const snapshot=()=>JSON.stringify({type:'state',state});
  if(!remote)await mockHeart(page,{interfaceMode:'simple'});
  await page.emulateMedia({reducedMotion:'reduce'});
  const target=options.popup?page.context():page;
  await target.route('**/api/launchpad/access',route=>route.fulfill({
    json:{remote,paired:true,role:moderator?'moderator':'operator'},
  }));
  await target.routeWebSocket('**/ws/launchpad',socket=>{
    sockets.add(socket);
    socket.onClose(()=>{sockets.delete(socket);});
    socket.onMessage(message=>{
      const command:Command=JSON.parse(String(message));
      commands.push({op:command.op,data:command.data});
      socket.send(JSON.stringify({type:'reply',id:command.id,ok:true,result:options.reply?.(command)??{message:'Done'}}));
    });
    socket.send(snapshot());
  });
  return {commands,addChat(row:PadChatMessage){
    state.feed?.chat.unshift(row);
    const packet=snapshot();
    for(const socket of sockets)socket.send(packet);
  }};
}

test('desktop filters activity and chat independently and remembers a second feed layout',async({page})=>{
  const {commands}=await launchpadFixture(page);
  await page.goto(app+'/launchpad/board/');
  const showDashboard=()=>sections(page).getByRole('button',{name:'Dashboard',exact:true}).click();
  await showDashboard();
  const dashboard=page.getByRole('region',{name:'Stream dashboard'});
  const activity=dashboard.locator('section').filter({has:page.getByRole('heading',{name:'Activity feed',exact:true})});
  const list=activity.getByRole('list',{name:'Activity feed',exact:true});
  const chat=dashboard.locator('section').filter({has:page.getByRole('heading',{name:'Multi-chat',exact:true})});
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await expect(list.getByText('First recorded tip')).toBeVisible();
  await list.getByRole('button',{name:'Replay alert from Finch'}).click();
  await expect.poll(()=>commands).toEqual([{op:'queue_replay',data:{alert_id:'tip-1'}}]);

  await activity.getByRole('combobox',{name:'Platform'}).selectOption('twitch');
  await activity.getByRole('combobox',{name:'Event'}).selectOption('follow');
  await expect(activity.getByText('No events match these filters.')).toBeVisible();
  await activity.getByRole('combobox',{name:'Event'}).selectOption('raid');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.getByText('Nightingale')).toBeVisible();
  await activity.getByRole('button',{name:'Mark visible events read'}).click();
  await expect(activity.getByRole('button',{name:'Mark visible events read'})).toBeDisabled();

  await chat.getByRole('combobox',{name:'Platform'}).selectOption('youtube');
  const chatList=chat.getByRole('list',{name:'Chat messages'});
  await expect(chatList.getByRole('listitem')).toHaveCount(1);
  await expect(chatList.getByText('Hello from YouTube!')).toBeVisible();
  await chat.getByLabel('Text size').selectOption('large');
  await expect(chatList).toHaveAttribute('data-size','large');
  await dashboard.getByText('Feed connections',{exact:true}).click();
  await expect(dashboard.getByText(/Activity: Connected.+Chat: Connected/)).toBeVisible();

  await dashboard.getByRole('button',{name:'Layout',exact:true}).click();
  const layout=page.getByRole('dialog',{name:'Dashboard layout'});
  await layout.getByRole('checkbox',{name:'Second activity feed'}).check();
  await layout.getByRole('button',{name:'Second activity feed width'}).click();
  await layout.getByRole('button',{name:'Move Second activity feed up'}).click();
  await layout.getByRole('button',{name:'Move Second activity feed up'}).click();
  await layout.getByRole('button',{name:'Close dialog'}).click();
  const second=dashboard.locator('section').filter({has:page.getByRole('heading',{name:'Second activity feed',exact:true})});
  await expect(second).toHaveAttribute('data-width','full');
  await second.getByRole('combobox',{name:'Platform'}).selectOption('youtube');
  await expect(second.getByRole('list').getByText('Robin')).toBeVisible();

  await page.reload();
  await showDashboard();
  await expect(second).toHaveAttribute('data-width','full');
  await expect(second.getByRole('combobox',{name:'Platform'})).toHaveValue('youtube');
  await expect(activity.getByRole('combobox',{name:'Platform'})).toHaveValue('twitch');
  await expect(activity.getByRole('button',{name:'Mark visible events read'})).toBeDisabled();
  await expect(dashboard.locator('.lp-ground-panel > header h3')).toHaveText(['Activity feed','Multi-chat','Second activity feed','Overview']);
  await expect(chat.getByLabel('Text size')).toHaveValue('large');
});

test('the Launchpad popup shows all three chats and receives live updates',async({page})=>{
  const {addChat,commands}=await launchpadFixture(page,{popup:true});
  await page.goto(app+'/launchpad/board/');
  const [popup]=await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button',{name:'Pop out Launchpad',exact:true}).click(),
  ]);
  await popup.setViewportSize({width:860,height:690});
  await popup.emulateMedia({reducedMotion:'reduce'});
  await expect(popup).toHaveURL(/\/launchpad\/\?window=1$/);
  const show=(name:string)=>sections(popup).getByRole('button',{name:'Show '+name,exact:true});
  await expect(popup.getByRole('region',{name:'Action board'})).toBeVisible();
  await popup.getByRole('button',{name:'Open Multi-chat',exact:true}).click();
  await expect(show('Multi-chat')).toHaveAttribute('aria-current','page');
  const messages=popup.getByRole('list',{name:'Chat messages'});
  await expect(messages.getByRole('listitem')).toHaveCount(3);
  await expect(messages.getByText('Good evening from Twitch!')).toBeVisible();
  await expect(messages.getByText('Checking in from Kick!')).toBeVisible();
  await expect(messages.getByText('Hello from YouTube!')).toBeVisible();
  await expect(popup.getByRole('textbox',{name:'Twitch message'})).toHaveCount(0);

  const platform=popup.getByRole('combobox',{name:'Platform',exact:true});
  await platform.selectOption('kick');
  await expect(messages.getByRole('listitem')).toHaveCount(1);
  addChat({id:'chat-kick-next',platform:'kick',channel:'greenroom',user:'Avery',text:'This just arrived.',created_at:'2026-11-26T19:43:00.000Z'});
  await expect(messages.getByRole('listitem')).toHaveCount(2);
  await expect(messages.getByText('This just arrived.')).toBeVisible();

  await show('Board').click();
  await expect(popup.getByRole('region',{name:'Action board'})).toBeVisible();
  await show('Multi-chat').click();
  await expect(platform).toHaveValue('kick');
  await page.getByRole('button',{name:'Pop out Launchpad',exact:true}).click();
  await expect(show('Multi-chat')).toHaveAttribute('aria-current','page');
  await expect(platform).toHaveValue('kick');
  expect(commands).toEqual([]);

  await popup.getByText('Send to Twitch',{exact:true}).click();
  const compose=popup.getByRole('textbox',{name:'Twitch message'});
  await expect(compose).toBeVisible();
  await compose.fill('Welcome, everyone!');
  await popup.getByRole('button',{name:'Send',exact:true}).click();
  await expect.poll(()=>commands).toEqual([{op:'twitch_send_chat',data:{message:'Welcome, everyone!'}}]);
  await expect(compose).toHaveValue('');
});

test('desktop Twitch tools update a channel and create a poll through Launchpad',async({page})=>{
  const channel={title:'Evening show',category_id:'123',category_name:'Just Chatting',display_name:'Greenroom',login:'greenroom'};
  const {commands}=await launchpadFixture(page,{reply:({op,data})=>{
    if(op==='twitch_channel')return {channel};
    if(op==='twitch_update_channel'){
      channel.title=String(data.title);
      return {message:'Channel updated.'};
    }
    if(op==='twitch_polls')return {polls:[]};
    if(op==='twitch_create_poll')return {message:'Poll started.'};
    return {};
  }});
  await page.goto(app+'/launchpad/board/');
  await sections(page).getByRole('button',{name:'Quick Controls',exact:true}).click();
  await page.getByText('Platform tools',{exact:true}).click();
  await page.getByRole('button',{name:'Twitch tools',exact:true}).click();
  const twitch=page.getByRole('region',{name:'Twitch tools'});
  await twitch.getByRole('button',{name:'Load channel settings'}).click();
  const title=twitch.getByLabel('Stream title');
  await expect(title).toHaveValue('Evening show');
  await title.fill('Late-night show');
  await twitch.getByRole('button',{name:'Save channel settings'}).click();
  await expect(twitch.getByRole('status')).toHaveText('Channel updated.');
  await expect(title).toHaveValue('Late-night show');
  await twitch.getByRole('button',{name:'Polls',exact:true}).click();
  await twitch.getByRole('button',{name:'Refresh polls'}).click();
  await expect(twitch.getByText('No polls found.')).toBeVisible();
  await twitch.getByText('New poll',{exact:true}).click();
  await twitch.getByLabel('Question').fill('Choose the next topic');
  await twitch.getByLabel(/Choices/).fill('News\nGames');
  await twitch.getByLabel('Duration in seconds').fill('90');
  await twitch.getByRole('button',{name:'Start poll'}).click();
  await expect(twitch.getByRole('status')).toHaveText('Poll started.');
  await twitch.getByRole('button',{name:'StreamElements',exact:true}).click();
  await twitch.getByRole('button',{name:'Skip',exact:true}).click();
  await twitch.getByText('Manage bot commands',{exact:true}).click();
  await twitch.getByLabel('Command name').fill('schedule');
  await twitch.getByRole('textbox',{name:'Response',exact:true}).fill('Every Friday');
  await twitch.getByRole('button',{name:'Send command change'}).click();
  await expect.poll(()=>commands).toEqual([
    {op:'twitch_channel',data:{}},
    {op:'twitch_update_channel',data:{title:'Late-night show'}},
    {op:'twitch_channel',data:{}},
    {op:'twitch_polls',data:{}},
    {op:'twitch_create_poll',data:{title:'Choose the next topic',choices:['News','Games'],duration:90}},
    {op:'se_alert',data:{verb:'skip'}},
    {op:'se_command',data:{verb:'add',name:'schedule',response:'Every Friday'}},
  ]);
});

test('paired moderator sees feeds and polls without operator-only chat, OBS or tools',async({page})=>{
  const {commands}=await launchpadFixture(page,{moderator:true});
  await page.setViewportSize({width:393,height:852});
  await page.goto(app+'/launchpad/');
  const show=(name:string)=>sections(page).getByRole('button',{name:'Show '+name,exact:true}).click();
  await expect(page.getByRole('region',{name:'Action board'}).getByText(/Moderator access/)).toBeVisible();
  await expect(page.getByRole('button',{name:'Manage boards'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:/Scene change/})).toHaveCount(0);
  await page.getByRole('button',{name:/Match prediction/}).click();
  await expect.poll(()=>commands).toEqual([{op:'run_tile',data:{tile_id:'prediction'}}]);
  await show('Dashboard');
  const dashboard=page.getByRole('region',{name:'Stream dashboard'});
  await expect(dashboard.getByRole('list',{name:'Chat messages'})).toBeVisible();
  await expect(dashboard.getByLabel('Twitch message')).toHaveCount(0);
  await dashboard.getByRole('button',{name:'Layout',exact:true}).click();
  const layout=page.getByRole('dialog',{name:'Dashboard layout'});
  await expect(layout.getByRole('checkbox',{name:'OBS program preview'})).toHaveCount(0);
  await layout.getByRole('button',{name:'Close dialog'}).click();
  await show('Quick Controls');
  await page.getByText('Platform tools',{exact:true}).click();
  await page.getByRole('button',{name:'Twitch tools',exact:true}).click();
  const twitch=page.getByRole('region',{name:'Twitch tools'});
  await expect(twitch.getByRole('button',{name:'Polls',exact:true})).toBeVisible();
  await expect(twitch.getByRole('button',{name:'Predictions',exact:true})).toBeVisible();
  await expect(twitch.getByRole('button',{name:'StreamElements',exact:true})).toHaveCount(0);
  await expect(twitch.getByRole('button',{name:'Ads',exact:true})).toHaveCount(0);
  await expect(twitch.getByRole('button',{name:'Disconnect Twitch'})).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Voice & persona'})).toHaveCount(0);
});
