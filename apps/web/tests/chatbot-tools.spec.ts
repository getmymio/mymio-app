import {expect,test} from '@playwright/test';
import {mockLanguageChat} from './live-language-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('opens Cloudbot-style tools from Live and configures a YouTube chat poll',async({page})=>{
  await mockLanguageChat(page);
  const provider={connected:false,capabilities:{}};
  await page.route('**/api/chatbot/live',route=>route.fulfill({json:{
    settings:{revision:0,enabled:false,platforms:[],persona_replies:false,command:'!ask',mentions:false,
      review_replies:true,cooldown_seconds:30,flag_links:false,flag_caps:false,flag_repeats:false,banned_phrases:[],
      delete_flagged:false,twitch_reward_id:'',kick_reward_id:''},providers:{twitch:provider,kick:provider,youtube:provider},pending:0,items:[],
  }}));
  let settings={revision:0,enabled:false,quotes_enabled:true,commands:[],timers:[]};
  let poll:{id:string;platform:string;title:string;choices:{name:string;votes:number}[];open:boolean;ends_at:string;total_votes:number}|null=null;
  const submissions:unknown[]=[];
  await page.route('**/api/chatbot/tools**',route=>{
    const request=route.request();
    let message:string|undefined;
    if(request.method()==='PUT')settings={...request.postDataJSON(),revision:settings.revision+1};
    const action=new URL(request.url()).pathname.split('/').at(-1);
    if(action==='poll_start'){
      const input=request.postDataJSON();submissions.push(input);
      poll={id:'poll',platform:input.platform,title:input.title,choices:input.choices.map((name:string)=>({name,votes:0})),
        open:true,ends_at:'2026-11-26T20:00:00Z',total_votes:0};
      message='Chat poll started.';
    }
    if(action==='poll_end'&&poll){poll={...poll,open:false};message='Chat poll closed.';}
    return route.fulfill({json:{settings,quotes:[],queue:{open:false,platform:null,title:'',capacity:25,entries:[]},poll,giveaway:null,message}});
  });

  await page.goto(prefix+'/streamer/?tab=chat');
  await page.getByRole('button',{name:'Chat bot',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Chat bot',exact:true});
  await dialog.getByRole('tab',{name:'Chat tools',exact:true}).click();
  const tools=dialog.getByRole('region',{name:'Chat tools',exact:true});
  const switcher=tools.getByRole('switch',{name:'Chat tools',exact:true});
  await expect(switcher).toHaveAttribute('aria-checked','false');
  const panel=(name:string)=>tools.locator('.chatbot-panel').filter({has:page.getByText(name,{exact:true})});
  const polls=panel('Chat polls');
  await polls.locator('summary').click();
  await expect(polls.getByRole('button',{name:'Start chat poll'})).toBeDisabled();
  await switcher.click();
  await expect(switcher).toHaveAttribute('aria-checked','true');

  const commands=panel('Chat commands');
  await commands.locator(':scope > summary').click();
  await commands.locator('.chatbot-record > summary').filter({hasText:/^Add command$/}).click();
  await commands.getByRole('textbox',{name:'Command name'}).fill('schedule');
  await commands.getByRole('textbox',{name:'Chat reply'}).fill('Friday, {user}!');
  await commands.getByRole('button',{name:'Add command',exact:true}).click();
  await expect(commands.getByRole('status')).toHaveText('Chat command saved.');
  expect(settings.commands).toEqual([{name:'schedule',response:'Friday, {user}!',permission:'everyone',cooldown_seconds:15,enabled:true}]);
  await polls.locator('summary').click();
  await expect(commands.getByRole('textbox',{name:'Command name'})).toBeHidden();
  await polls.getByRole('textbox',{name:'Poll question'}).fill('Which game next?');
  await polls.getByRole('textbox',{name:/Choices/}).fill('Puzzle\nRacing');
  await polls.getByRole('combobox',{name:'Chat platform'}).selectOption('youtube');
  await polls.getByRole('spinbutton',{name:'Duration in seconds'}).fill('90');
  await polls.getByRole('button',{name:'Start chat poll'}).click();
  await expect(polls.getByRole('status')).toHaveText('Chat poll started.');
  expect(submissions).toEqual([{title:'Which game next?',platform:'youtube',duration:90,choices:['Puzzle','Racing']}]);
  await polls.getByRole('button',{name:'End poll',exact:true}).click();
  await expect(polls.getByRole('status')).toHaveText('Chat poll closed.');
  await expect(polls.getByText(/YouTube · Ended/)).toBeVisible();
});
