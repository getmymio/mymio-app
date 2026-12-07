import {expect,test,type Page} from '@playwright/test';
import type {PadState} from '../src/components/launchpad-types';
import {mockHeart} from './heart-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';
type Command={op:string;data:Record<string,unknown>};

async function mockLaunchpad(page:Page,{compact=false,moderator=false,fresh=false}={}){
  const main={id:'main',name:'Main',revision:1,tiles:[]};
  const state:PadState={
    board:main,boards:[main],profiles:fresh?[]:[{id:'quiet',name:'Quiet read'},{id:'hype',name:'Hype read'}],
    personas:fresh?[]:[{id:'coach',name:'Friendly coach'},{id:'night',name:'Night host'}],sounds:[],
    quick:{profile_id:fresh?null:'quiet',persona_id:fresh?null:'coach',persona_enabled:!fresh,sound_id:null},
    obs:{status:'disconnected',scene:null},queue:{paused:false,muted:false,counts:{},active:null,items:[]},
    dashboard:{totals:[],goals:[],recent:[]},twitch:{connected:false,channel:null},feed:{activity:[],chat:[],providers:[]},
    chatbot:{enabled:!fresh,platforms:fresh?[]:['youtube'],chat_tools:!fresh,poll:null,chat_inputs:{youtube:!fresh},
      youtube:{connected:!fresh,capabilities:{polls_manage:!fresh,chat_send:!fresh}},kick:{connected:false}},
    stream_tools:{automations_enabled:!fresh,counters:fresh?[]:[{id:'wins',slug:'wins',name:'Wins',value:12},{id:'rounds',slug:'rounds',name:'Rounds',value:6}],
      countdown:{title:'Break timer',finish_text:'Back now',duration_seconds:300,ends_at_ms:null,paused_ms:null,revision:1}},
  };
  const actions:Command[]=[];
  await mockHeart(page,{interfaceMode:'simple'});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.route('**/api/launchpad/access',route=>route.fulfill({json:{remote:compact,paired:true,role:moderator?'moderator':'operator'}}));
  await page.routeWebSocket('**/ws/launchpad',socket=>{
    const push=()=>socket.send(JSON.stringify({type:'state',state}));
    socket.onMessage(wire=>{
      const {id,op,data}:Command&{id:string}=JSON.parse(String(wire));
      actions.push({op,data});
      const tools=state.stream_tools!;
      const countdown=tools.countdown;
      let message='Saved.';
      if(op==='countdown_control'){
        countdown.revision++;
        if(data.operation==='start'){countdown.ends_at_ms=Date.now()+countdown.duration_seconds*1000;countdown.paused_ms=null;message='Countdown started.';}
        if(data.operation==='pause'){countdown.paused_ms=Math.max(0,(countdown.ends_at_ms??Date.now())-Date.now());countdown.ends_at_ms=null;message='Countdown paused.';}
        if(data.operation==='resume'){countdown.ends_at_ms=Date.now()+(countdown.paused_ms??0);countdown.paused_ms=null;message='Countdown resumed.';}
        if(data.operation==='reset'){countdown.ends_at_ms=null;countdown.paused_ms=null;message='Countdown reset.';}
      }else if(op==='counter_adjust'){
        const counter=tools.counters.find(item=>item.id===data.counter_id)!;
        counter.value+=Number(data.amount);
        message='Counter adjusted.';
      }else if(op==='automations_enabled'){
        tools.automations_enabled=Boolean(data.value);
        message=tools.automations_enabled?'Automations enabled.':'Automations paused.';
      }else if(op==='queue_pause'){
        state.queue.paused=Boolean(data.value);
        message=state.queue.paused?'Delivery paused.':'Delivery resumed.';
      }else if(op==='queue_mute'){
        state.queue.muted=Boolean(data.value);
        message=state.queue.muted?'Alerts muted.':'Alerts unmuted.';
      }else if(op==='quick_voice'){
        state.quick.profile_id=data.profile_id===null?null:String(data.profile_id);
        message='Default voice saved.';
      }else if(op==='quick_persona'){
        state.quick.persona_id=data.persona_id===null?null:String(data.persona_id);
        state.quick.persona_enabled=Boolean(data.enabled);
        message='Persona saved.';
      }
      socket.send(JSON.stringify({type:'reply',id,ok:true,result:{message}}));
      push();
    });
    push();
  });
  if(compact)await page.setViewportSize({width:760,height:620});
  await page.goto(app+(compact?'/launchpad/':'/launchpad/board/'));
  return actions;
}

const controlRegion=(page:Page)=>page.getByRole('region',{name:'Quick Controls',exact:true});

test('the Launchpad guide routes to the board without running a live action',async({page})=>{
  const actions=await mockLaunchpad(page,{fresh:true});
  const launch=page.getByRole('button',{name:'Setup & guide',exact:true});
  await launch.click();
  const dialog=page.getByRole('dialog',{name:'Launchpad setup and guide',exact:true});
  await dialog.getByRole('radio',{name:/Control OBS/}).check();
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByRole('heading',{name:'Control OBS',exact:true})).toBeFocused();
  await expect(dialog.getByRole('status')).toHaveText('OBS is disconnected.');
  await expect(dialog.getByRole('link',{name:'Open OBS connections'})).toHaveAttribute('href',app+'/streamer/?tab=connections');
  await dialog.getByRole('button',{name:'Back',exact:true}).click();
  await dialog.getByRole('radio',{name:/Build a button board/}).check();
  await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await dialog.getByRole('button',{name:'Edit board',exact:true}).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button',{name:'Done editing',exact:true})).toBeVisible();
  expect(actions).toEqual([]);
});

async function openControls(page:Page,compact=false){
  const nav=page.getByRole('navigation',{name:'Launchpad sections'});
  await nav.getByRole('button',{name:compact?'Show Quick Controls':'Quick Controls',exact:true}).click();
  const controls=controlRegion(page);
  await expect(controls).toBeVisible();
  return controls;
}

test('desktop Quick Controls puts live alerts, timer and counters within one click',async({page})=>{
  const actions=await mockLaunchpad(page);
  const controls=await openControls(page);
  for(const name of ['Alerts','Countdown','Counters','Voice & persona','Chat & polls','Automations']){
    await expect(controls.getByRole('heading',{name,exact:true})).toBeVisible();
  }
  const countdownSize=await controls.getByRole('timer',{name:'Countdown remaining'}).evaluate(element=>parseFloat(getComputedStyle(element).fontSize));
  expect(countdownSize).toBeGreaterThanOrEqual(26);
  await expect(controls.getByRole('button',{name:'New poll',exact:true})).toBeVisible();
  await controls.getByRole('button',{name:'New poll',exact:true}).click();
  const poll=page.getByRole('dialog',{name:'Quick poll',exact:true});
  await expect(poll.getByRole('combobox',{name:'Poll destination'})).toHaveValue('youtube:youtube');
  await poll.getByRole('button',{name:'Close dialog',exact:true}).click();
  await expect(poll).toBeHidden();
  expect(actions).toEqual([]);
  await expect(controls.getByRole('button',{name:'Twitch tools',exact:true})).toBeHidden();
  await controls.getByRole('button',{name:'Pause delivery',exact:true}).click();
  await expect(controls.getByRole('button',{name:'Resume delivery',exact:true})).toBeEnabled();
  await controls.getByRole('button',{name:'Mute alerts',exact:true}).click();
  await expect(controls.getByRole('button',{name:'Unmute alerts',exact:true})).toBeEnabled();
  await controls.getByRole('button',{name:'Start countdown',exact:true}).click();
  await controls.getByRole('button',{name:'Pause countdown',exact:true}).click();
  await expect(controls.getByRole('button',{name:'Resume countdown',exact:true})).toBeEnabled();
  await controls.getByRole('button',{name:'Reset countdown',exact:true}).click();
  await expect(controls.getByRole('button',{name:'Start countdown',exact:true})).toBeEnabled();
  await controls.getByRole('button',{name:'Add 1',exact:true}).click();
  await expect(controls.getByText('13',{exact:true})).toBeVisible();
  await controls.getByRole('button',{name:'Pause automations',exact:true}).click();
  await expect(controls.getByRole('button',{name:'Enable automations',exact:true})).toBeEnabled();
  await controls.getByText('Platform tools',{exact:true}).click();
  await expect(controls.getByRole('link',{name:'Download Stream Deck plugin'})).toHaveAttribute('href','/api/launchpad/deck/plugin');
  await controls.getByRole('button',{name:'Twitch tools',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Twitch tools',exact:true})).toBeVisible();

  expect(actions).toEqual([
    {op:'queue_pause',data:{value:true}}, {op:'queue_mute',data:{value:true}},
    {op:'countdown_control',data:{operation:'start'}}, {op:'countdown_control',data:{operation:'pause'}},
    {op:'countdown_control',data:{operation:'reset'}}, {op:'counter_adjust',data:{counter_id:'wins',operation:'add',amount:1}},
    {op:'automations_enabled',data:{value:false}},
  ]);
});

test('voice and persona changes apply only after a separate save action',async({page})=>{
  const actions=await mockLaunchpad(page);
  const controls=await openControls(page);
  await expect(controls.getByText('Quiet read',{exact:true})).toBeVisible();
  await expect(controls.getByText('Friendly coach',{exact:true})).toBeVisible();
  const changeVoice=controls.getByRole('button',{name:'Change voice',exact:true});
  await changeVoice.click();
  let voice=page.getByRole('dialog',{name:'Donation voice',exact:true});
  await voice.getByRole('combobox',{name:'Voice',exact:true}).selectOption('hype');
  expect(actions).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(voice).toBeHidden();
  await expect(changeVoice).toBeFocused();
  await expect(controls.getByText('Quiet read',{exact:true})).toBeVisible();
  await changeVoice.click();
  voice=page.getByRole('dialog',{name:'Donation voice',exact:true});
  await expect(voice.getByRole('combobox',{name:'Voice',exact:true})).toHaveValue('quiet');
  await voice.getByRole('combobox',{name:'Voice',exact:true}).selectOption('hype');
  await voice.getByRole('button',{name:'Apply voice',exact:true}).click();
  await expect(controls.getByText('Hype read',{exact:true})).toBeVisible();

  await controls.getByRole('button',{name:'Change persona',exact:true}).click();
  const persona=page.getByRole('dialog',{name:'Chat persona',exact:true});
  await persona.getByRole('combobox',{name:'Persona',exact:true}).selectOption('night');
  await persona.getByRole('switch',{name:'Persona replies',exact:true}).click();
  expect(actions).toEqual([{op:'quick_voice',data:{profile_id:'hype'}}]);
  await persona.getByRole('button',{name:'Apply persona',exact:true}).click();
  await expect(controls.getByText('Night host',{exact:true})).toBeVisible();
  expect(actions).toEqual([
    {op:'quick_voice',data:{profile_id:'hype'}},
    {op:'quick_persona',data:{persona_id:'night',enabled:false,use_current:false}},
  ]);
});

test('compact Quick Controls keeps the live actions readable when locked',async({page})=>{
  const actions=await mockLaunchpad(page,{compact:true});
  const controls=await openControls(page,true);
  const width=await controls.evaluate(el=>({visible:el.clientWidth,content:el.scrollWidth}));
  expect(width.content).toBeLessThanOrEqual(width.visible+1);
  const lock=page.getByRole('button',{name:'Lock controls',exact:true});
  await lock.click();
  for(const name of ['Pause delivery','Start countdown','Add 1','Change voice','Change persona','New poll','Pause automations']){
    await expect(controls.getByRole('button',{name,exact:true})).toBeDisabled();
  }
  expect(actions).toEqual([]);
  await lock.click();
  await controls.getByRole('button',{name:'Add 1',exact:true}).click();
  await expect(controls.getByText('13',{exact:true})).toBeVisible();
  expect(actions).toEqual([{op:'counter_adjust',data:{counter_id:'wins',operation:'add',amount:1}}]);
});

test('paired moderators see alerts and polls without operator controls',async({page})=>{
  await mockLaunchpad(page,{compact:true,moderator:true});
  const controls=await openControls(page,true);
  await expect(controls.getByRole('heading',{name:'Alerts',exact:true})).toBeVisible();
  await expect(controls.getByRole('heading',{name:'Polls',exact:true})).toBeVisible();
  for(const name of ['Countdown','Counters','Voice & persona','Chat & polls','Automations']){
    await expect(controls.getByRole('heading',{name,exact:true})).toHaveCount(0);
  }
});

test('new streamers get setup links where saved counters, voices and personas are empty',async({page})=>{
  const actions=await mockLaunchpad(page,{fresh:true});
  const controls=await openControls(page);
  await expect(controls.getByText('No counters yet.',{exact:true})).toBeVisible();
  await expect(controls.getByRole('link',{name:'Add a counter'})).toHaveAttribute('href',app+'/streamer/?tab=tools');
  await expect(controls.getByRole('link',{name:'Add a voice'})).toHaveAttribute('href',app+'/voices/');
  await expect(controls.getByRole('link',{name:'Set up persona'})).toHaveAttribute('href',app+'/streamer/?tab=chat');
  await expect(controls.getByRole('link',{name:'Set up chat bot'})).toHaveAttribute('href',app+'/streamer/?tab=chat');
  expect(actions).toEqual([]);
});
