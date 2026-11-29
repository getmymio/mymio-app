import {expect,test,type Page} from '@playwright/test';
import type {PadState,PadTile} from '../src/components/launchpad-types';
import {mockHeart} from './heart-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const nav=(page:Page)=>page.getByRole('navigation',{name:'Launchpad sections'});
type Command={id:string;op:string;data:Record<string,unknown>};

async function launchpad(page:Page,{
  twitchReadOnly=false,compact=false,tiles=[],promptFailure='',role='operator',
}:{twitchReadOnly?:boolean;compact?:boolean;tiles?:PadTile[];promptFailure?:string;role?:'operator'|'moderator'}={}){
  const commands:Omit<Command,'id'>[]=[];
  const board={id:'main',name:'Main',revision:1,tiles};
  const bot:NonNullable<PadState['chatbot']>={enabled:true,platforms:['twitch','kick','youtube'],chat_tools:true,poll:null,
    chat_inputs:{twitch:true,kick:true,youtube:true},youtube:{connected:true,capabilities:{polls_manage:true,chat_send:true}},
    kick:{connected:true,capabilities:{chat_send:true}}};
  const state:PadState={board,boards:[board],profiles:[],personas:[],sounds:[],
    quick:{profile_id:null,persona_id:null,persona_enabled:false,sound_id:null},
    queue:{paused:false,counts:{},active:null,items:[]},obs:{status:'disconnected',scene:null},
    dashboard:{recent:[],totals:[],goals:[]},twitch:{connected:true,channel:{id:'channel',login:'owner'},capabilities:{polls_manage:!twitchReadOnly,polls_read:true}},
    chatbot:bot,input_buttons:true};
  await mockHeart(page,{interfaceMode:'simple'});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.route('**/api/launchpad/access',route=>route.fulfill({json:{remote:compact,paired:true,role}}));
  await page.routeWebSocket('**/ws/launchpad',socket=>{
    const push=()=>socket.send(JSON.stringify({type:'state',state}));
    socket.onMessage(message=>{
      const {op,id,data}:Command=JSON.parse(String(message));
      commands.push({op,data});
      let result:Record<string,unknown>={message:'Done'};
      if(op==='chatbot_poll_start'&&data.target==='youtube'){
        result={message:'YouTube poll started.',polls:[{id:'youtube-poll',title:data.title,status:'ACTIVE',
          choices:(data.choices as string[]).map((title,index)=>({title,votes:index+2}))}]};
      }else if(op==='chatbot_poll_end'&&data.target==='youtube'){
        result={message:'YouTube poll ended.',polls:[]};
      }else if(op==='twitch_polls'){
        result={polls:[{id:'twitch-poll',title:'Pick a lobby',status:'ACTIVE',choices:[{title:'Public',votes:4},{title:'Private',votes:2}]}]};
      }else if(op==='chatbot_poll_start'&&data.target==='chat'){
        bot.poll={id:'local-poll',title:String(data.title),platform:'kick',open:true,
          choices:(data.choices as string[]).map((name,index)=>({name,votes:index})),total_votes:1,ends_at:'2026-11-26T22:00:00Z'};
        result={message:'Chat vote started.',poll:bot.poll};
      }else if(op==='chatbot_poll_end'&&data.target==='chat'&&bot.poll){
        bot.poll.open=false;
        result={message:'Chat vote closed.',poll:bot.poll};
      }else if(op==='chatbot_enabled'){
        bot.enabled=Boolean(data.value);
        result={message:bot.enabled?'Chat bot enabled.':'Chat bot paused.'};
      }else if(op==='save_board'){
        board.tiles=data.tiles as PadTile[];
        board.revision++;
        result={message:'Board saved.',board};
      }else if(op==='run_tile'){
        if(promptFailure){
          socket.send(JSON.stringify({type:'reply',id,ok:false,error:promptFailure}));
          promptFailure='';
          return;
        }
        result={message:'YouTube poll started.'};
      }
      socket.send(JSON.stringify({type:'reply',id,ok:true,result}));
      push();
    });
    push();
  });
  await page.goto(app+(compact?'/launchpad/?window=1':'/launchpad/board/'));
  return commands;
}

test('Launchpad starts and closes a native YouTube poll with vote tallies',async({page})=>{
  const commands=await launchpad(page);
  await nav(page).getByRole('button',{name:'Quick Controls',exact:true}).click();
  await page.getByRole('button',{name:'New poll',exact:true}).click();
  const poll=page.getByRole('dialog',{name:'Quick poll'});
  await poll.getByRole('combobox',{name:'Poll destination'}).selectOption('youtube:youtube');
  await expect(poll.getByLabel('Duration in seconds')).toHaveCount(0);
  await poll.getByRole('textbox',{name:'Poll question'}).fill('Next match?');
  await poll.getByRole('textbox',{name:/Choices/}).fill('Ranked\nPractice');
  await poll.getByRole('button',{name:'Start poll',exact:true}).click();
  await expect(poll.getByRole('status')).toHaveText('YouTube poll started.');
  await expect(poll.getByText('Ranked 2 · Practice 3')).toBeVisible();
  await poll.getByRole('button',{name:'End poll',exact:true}).click();
  await expect(poll.getByRole('status')).toHaveText('YouTube poll ended.');
  await expect(poll.getByRole('button',{name:'End poll',exact:true})).toHaveCount(0);
  expect(commands).toEqual([
    {op:'chatbot_poll_start',data:{target:'youtube',platform:'youtube',title:'Next match?',choices:['Ranked','Practice'],duration:60}},
    {op:'chatbot_poll_end',data:{id:'youtube-poll',target:'youtube'}},
  ]);
});

test('Launchpad manages a Kick chat vote and chat bot availability',async({page})=>{
  const commands=await launchpad(page);
  await nav(page).getByRole('button',{name:'Quick Controls',exact:true}).click();
  await page.getByRole('button',{name:'New poll',exact:true}).click();
  const poll=page.getByRole('dialog',{name:'Quick poll'});
  await poll.getByRole('combobox',{name:'Poll destination'}).selectOption('chat:kick');
  await expect(poll.getByText('!vote',{exact:true})).toBeVisible();
  await poll.getByRole('textbox',{name:'Poll question'}).fill('Choose a map');
  await poll.getByRole('textbox',{name:/Choices/}).fill('Harbor\nSummit');
  await poll.getByLabel('Duration in seconds').fill('90');
  await poll.getByRole('button',{name:'Start poll',exact:true}).click();
  await expect(poll.getByText('Harbor 0 · Summit 1')).toBeVisible();
  await poll.getByRole('combobox',{name:'Poll destination'}).selectOption('youtube:youtube');
  await poll.getByRole('button',{name:'End chat vote',exact:true}).click();
  await expect(poll.getByRole('status')).toHaveText('Chat vote closed.');
  await poll.getByRole('button',{name:'Close dialog'}).click();
  await page.getByRole('button',{name:'Pause chat bot',exact:true}).click();
  await page.getByRole('button',{name:'New poll',exact:true}).click();
  await poll.getByRole('combobox',{name:'Poll destination'}).selectOption('chat:kick');
  await expect(poll.getByRole('button',{name:'Start poll',exact:true})).toHaveCount(0);
  await poll.getByRole('button',{name:'Close dialog'}).click();
  await page.getByRole('button',{name:'Enable chat bot',exact:true}).click();
  await page.getByRole('button',{name:'New poll',exact:true}).click();
  await poll.getByRole('combobox',{name:'Poll destination'}).selectOption('chat:kick');
  await expect(poll.getByRole('button',{name:'Start poll',exact:true})).toBeEnabled();
  expect(commands).toEqual([
    {op:'chatbot_poll_start',data:{target:'chat',platform:'kick',title:'Choose a map',choices:['Harbor','Summit'],duration:90}},
    {op:'chatbot_poll_end',data:{target:'chat'}},
    {op:'chatbot_enabled',data:{value:false}}, {op:'chatbot_enabled',data:{value:true}},
  ]);
});

test('read-only Twitch poll permissions can refresh results without offering writes',async({page})=>{
  const commands=await launchpad(page,{twitchReadOnly:true});
  await nav(page).getByRole('button',{name:'Quick Controls',exact:true}).click();
  await page.getByRole('button',{name:'New poll',exact:true}).click();
  const poll=page.getByRole('dialog',{name:'Quick poll'});
  await poll.getByRole('combobox',{name:'Poll destination'}).selectOption('twitch:twitch');
  await poll.getByRole('button',{name:'Refresh polls'}).click();
  await expect(poll.getByText('Pick a lobby',{exact:true})).toBeVisible();
  await expect(poll.getByRole('button',{name:'Start poll',exact:true})).toHaveCount(0);
  await expect(poll.getByRole('button',{name:'End poll',exact:true})).toHaveCount(0);
  expect(commands).toEqual([{op:'twitch_polls',data:{}}]);
});

test('a saved YouTube poll button runs from the normal Launchpad board',async({page})=>{
  const commands=await launchpad(page);
  await page.getByRole('button',{name:'Edit board',exact:true}).click();
  await page.getByRole('button',{name:'Add button',exact:true}).click();
  await page.getByRole('dialog',{name:'Add button',exact:true}).getByRole('button',{name:'Blank button',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'New button'});
  await editor.getByRole('textbox',{name:'Button name'}).fill('Pick a map');
  await editor.getByRole('combobox',{name:'Action',exact:true}).selectOption('chatbot_poll_start');
  await editor.getByRole('combobox',{name:'Poll destination'}).selectOption('youtube:youtube');
  await editor.getByRole('textbox',{name:'Poll question'}).fill('Which route?');
  await editor.getByRole('textbox',{name:/Choices/}).fill('East\nWest');
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(editor).toHaveCount(0);
  await page.getByRole('button',{name:'Done editing',exact:true}).click();
  await page.getByRole('button',{name:/Pick a map/}).click();
  await expect.poll(()=>commands.length).toBe(2);
  const [tile]=commands[0].data.tiles as PadTile[];
  expect(tile.steps).toEqual([{action:'chatbot_poll_start',settings:{target:'youtube',platform:'youtube',title:'Which route?',choices:['East','West'],duration:60}}]);
  expect(commands[1]).toEqual({op:'run_tile',data:{tile_id:tile.id}});
});

test('a poll preset asks for a fresh question and answers when the operator presses it',async({page})=>{
  const commands=await launchpad(page);
  await page.getByRole('button',{name:'Edit board',exact:true}).click();
  await page.getByRole('button',{name:'Add button',exact:true}).click();
  const library=page.getByRole('dialog',{name:'Add button',exact:true});
  await library.getByRole('searchbox',{name:'Search presets'}).fill('Create a poll');
  await library.getByRole('button',{name:'Set up Create a poll',exact:true}).click();

  const editor=page.getByRole('dialog',{name:'New button'});
  await expect(editor.getByLabel('Button type')).toHaveValue('prompt');
  await editor.getByLabel('Button name').fill('Pick a lobby');
  await editor.getByRole('combobox',{name:'Poll destination'}).selectOption('youtube:youtube');
  await expect(editor.getByLabel('Poll question')).toHaveCount(0);
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(editor).toHaveCount(0);
  await page.getByRole('button',{name:'Done editing',exact:true}).click();

  const [tile]=commands[0].data.tiles as PadTile[];
  expect(tile).toMatchObject({
    behavior:'prompt',
    steps:[{action:'chatbot_poll_prompt',settings:{target:'youtube',platform:'youtube',duration:60}}],
  });
  expect(commands.map(({op})=>op)).toEqual(['save_board']);
  const button=page.getByRole('region',{name:'Action board'}).getByRole('button',{name:'Pick a lobby',exact:true});
  await button.click();

  const poll=page.getByRole('dialog',{name:'Create a poll'});
  const question=poll.getByRole('textbox',{name:'Poll question'});
  const answer=(index:number)=>poll.getByRole('textbox',{name:`Answer ${index}`,exact:true});
  await expect(question).toBeFocused();
  await expect(poll.getByRole('textbox')).toHaveCount(3);
  await expect(question).toHaveValue('');
  await expect(answer(1)).toHaveValue('');
  await expect(answer(2)).toHaveValue('');
  await question.fill('Next match?');
  await answer(1).fill('Ranked');
  await answer(2).fill('Practice');
  await poll.getByRole('button',{name:'Add answer',exact:true}).click();
  await expect(answer(3)).toBeFocused();
  await answer(3).fill('Custom');
  expect(commands.map(({op})=>op)).toEqual(['save_board']);

  await poll.getByRole('button',{name:'Create poll',exact:true}).click();
  await expect(poll).toHaveCount(0);
  await expect(page.getByText('YouTube poll started.',{exact:true})).toBeVisible();
  expect(commands[1]).toEqual({op:'run_tile',data:{
    tile_id:tile.id,prompt:{title:'Next match?',choices:['Ranked','Practice','Custom']},
  }});
});

test('a paired moderator can use a compact poll button and keep answers after an error',async({page})=>{
  await page.setViewportSize({width:650,height:630});
  const commands=await launchpad(page,{compact:true,role:'moderator',promptFailure:'YouTube already has an active poll.',tiles:[{
    id:'poll',label:'Poll',icon:'chat',color:'violet',behavior:'prompt',
    steps:[{action:'chatbot_poll_prompt',settings:{target:'youtube',platform:'youtube',duration:60}}],
  }]});
  const button=page.getByRole('region',{name:'Action board'}).getByRole('button',{name:'Poll',exact:true});
  const poll=page.getByRole('dialog',{name:'Create a poll'});
  const question=poll.getByRole('textbox',{name:'Poll question'});
  const first=poll.getByRole('textbox',{name:'Answer 1',exact:true});
  const second=poll.getByRole('textbox',{name:'Answer 2',exact:true});
  const submit=poll.getByRole('button',{name:'Create poll',exact:true});

  await button.press('Enter');
  await expect(question).toBeFocused();
  await question.fill('Unsaved poll');
  await page.keyboard.press('Escape');
  await expect(poll).toHaveCount(0);
  await expect(button).toBeFocused();
  expect(commands).toEqual([]);

  await button.click();
  await expect(question).toHaveValue('');
  await question.fill('Which route?');
  await first.fill('East');
  await submit.click();
  await expect(poll.getByRole('alert')).toHaveText('Enter text for at least two answers.');
  expect(commands).toEqual([]);

  await second.fill('EAST');
  await submit.click();
  await expect(poll.getByRole('alert')).toHaveText('Enter different text for each answer.');
  expect(commands).toEqual([]);

  await second.fill('West');
  await second.press('Enter');
  await expect(poll.getByRole('alert')).toHaveText('YouTube already has an active poll.');
  await expect(question).toHaveValue('Which route?');
  await expect(first).toHaveValue('East');
  await expect(second).toHaveValue('West');
  await submit.click();
  await expect(poll).toHaveCount(0);
  expect(commands).toEqual(Array.from({length:2},()=>({op:'run_tile',data:{
    tile_id:'poll',prompt:{title:'Which route?',choices:['East','West']},
  }})));
});
