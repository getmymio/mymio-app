import {expect,test,type Page} from '@playwright/test';
import {mockLanguageChat} from './live-language-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const date='2026-11-26T16:00:00Z';
const settings={revision:4,enabled:false,platforms:[] as string[],persona_replies:false,command:'!ask',mentions:false,
  review_replies:true,cooldown_seconds:30,flag_links:false,flag_caps:false,flag_repeats:false,banned_phrases:[],
  delete_flagged:false,twitch_reward_id:'',kick_reward_id:''};
const inactive={connected:false,capabilities:{},channel:null};
const active={connected:true,capabilities:{chat_send:true,chat_delete:true,chat_ban:true,rewards_read:true,rewards_manage:true},
  channel:{id:'42',login:'Green room'},events:{status:'connected',chat:true}};

async function openBot(page:Page){
  await page.getByRole('button',{name:/^Chat bot(?:\s|$)/}).click();
  const dialog=page.getByRole('dialog',{name:'Chat bot',exact:true});
  await expect(dialog.getByRole('tab',{name:'Setup',exact:true})).toBeVisible();
  return dialog;
}

test('describes YouTube live delivery and the polling fallback in connection details',async({page})=>{
  await mockLanguageChat(page);
  let transport:'streaming'|'polling'='streaming';
  await page.route('**/api/chatbot/live',route=>route.fulfill({json:{
    settings,providers:{twitch:inactive,kick:inactive,youtube:{...active,events:{status:'connected',transport}}},
    pending:0,items:[],recent:[],
  }}));
  await page.goto(prefix+'/streamer/?tab=chat');
  let dialog=await openBot(page);
  let card=dialog.locator('.chatbot-connection').filter({has:page.getByRole('heading',{name:'YouTube',exact:true})});
  await card.getByText('Connection and permissions',{exact:true}).click();
  await expect(card.getByText('Receiving chat as it arrives.',{exact:true})).toBeVisible();
  transport='polling';
  await dialog.getByRole('button',{name:'Close Chat bot'}).click();
  dialog=await openBot(page);
  card=dialog.locator('.chatbot-connection').filter({has:page.getByRole('heading',{name:'YouTube',exact:true})});
  await card.getByText('Connection and permissions',{exact:true}).click();
  await expect(card.getByText('Checking periodically for new chat messages.',{exact:true})).toBeVisible();
});

test('Live Chat bot connects YouTube and keeps unsubmitted persona and reward settings across reload',async({page})=>{
  await mockLanguageChat(page);
  let saved={...settings};
  let youtube:typeof inactive|typeof active=inactive;
  const writes:unknown[]=[];
  const connection:unknown[]=[];
  await page.route('**/api/chatbot/live',route=>{
    if(route.request().method()==='PUT'){
      expect(route.request().headers()['x-mymio-launchpad']).toBe('1');
      writes.push(route.request().postDataJSON());
      saved={...route.request().postDataJSON(),revision:saved.revision+1};
    }
    return route.fulfill({json:{settings:saved,providers:{twitch:active,kick:inactive,youtube},pending:0,items:[],recent:[]}});
  });
  await page.route('**/api/launchpad/youtube',route=>{
    expect(route.request().method()).toBe('PUT');
    expect(route.request().headers()['x-mymio-launchpad']).toBe('1');
    connection.push(route.request().postDataJSON());
    youtube={...active,channel:{id:'43',login:'Green room on YouTube'}};
    return route.fulfill({json:youtube});
  });
  await page.route('**/api/chatbot/live/twitch/rewards',route=>route.fulfill({json:{rewards:[
    {id:'ask-reward',title:'Ask the streamer',cost:500,enabled:true,paused:false},
    {id:'disabled-reward',title:'Old reward',cost:100,enabled:false},
  ]}}));

  await page.goto(prefix+'/streamer/?tab=chat');
  let dialog=await openBot(page);
  await dialog.getByRole('checkbox',{name:'Use YouTube'}).check();
  await dialog.getByLabel('YouTube user access token').fill('fixture-youtube-only');
  await dialog.getByLabel(/Live video ID/).fill('testvideo42');
  const youtubeCard=dialog.locator('.chatbot-connection').filter({has:page.getByRole('heading',{name:'YouTube',exact:true})});
  await youtubeCard.getByRole('button',{name:'Connect YouTube',exact:true}).click();
  await expect(youtubeCard).toContainText('Green room on YouTube');
  expect(connection).toEqual([{token:'fixture-youtube-only',video_id:'testvideo42'}]);

  await dialog.getByRole('checkbox',{name:'Enable chat bot'}).check();
  await dialog.getByRole('checkbox',{name:'Use Twitch'}).check();
  await dialog.getByRole('checkbox',{name:'Reply as your active persona'}).check();
  await dialog.getByLabel('Question command').fill('!questions');
  await dialog.getByText('Reply timing and rewards',{exact:true}).click();
  const twitchReward=dialog.locator('.chatbot-connection').filter({has:page.getByRole('heading',{name:'Twitch Channel Points',exact:true})});
  await twitchReward.getByRole('button',{name:'Load rewards'}).click();
  const reward=dialog.getByLabel('Twitch persona reward');
  await expect(reward.locator('option[value="disabled-reward"]')).toHaveAttribute('disabled','');
  await reward.selectOption('ask-reward');
  expect(writes).toHaveLength(0);
  expect(await page.evaluate(()=>Object.values(sessionStorage).some(value=>value.includes('fixture-youtube-only')))).toBe(false);

  await page.reload();
  dialog=await openBot(page);
  await expect(dialog.getByLabel('Question command')).toHaveValue('!questions');
  await dialog.getByText('Reply timing and rewards',{exact:true}).click();
  await expect(dialog.getByLabel('Twitch persona reward')).toHaveValue('ask-reward');
  await dialog.getByRole('button',{name:'Save chat settings'}).click();
  await expect(dialog).toContainText('Chat bot settings saved.');
  expect(writes).toEqual([{...settings,enabled:true,platforms:['youtube','twitch'],persona_replies:true,command:'!questions',twitch_reward_id:'ask-reward'}]);

  await dialog.getByRole('tab',{name:'Setup'}).focus();
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('tab',{name:'Moderation'})).toBeFocused();
  await expect(dialog.getByRole('tab',{name:'Moderation'})).toHaveAttribute('aria-selected','true');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Chat bot',exact:true})).toBeFocused();
});

test('Live Chat bot reviews unflagged chat and requires confirmation before banning or refunding',async({page})=>{
  await mockLanguageChat(page);
  const recent={id:'kick-message',platform:'kick',user:'Fern',original:'Example chat message',created_at:date};
  const reward={id:'redemption',kind:'reward',platform:'twitch',status:'pending',user:'Jay',original:'What is next?',text:'Puzzle challenge.',reason:'Review this reply.',created_at:date};
  const interrupted={...reward,id:'interrupted',user:'Morgan',text:'',original:'What should I try first?',
    reason:'The persona returned no reply. You can fulfill or refund this request.'};
  let items=[reward,interrupted];
  const writes:string[]=[];
  await page.route('**/api/chatbot/live**',route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    if(request.method()==='GET')return route.fulfill({json:{settings:{...settings,enabled:true,platforms:['twitch','kick']},
      providers:{twitch:active,kick:active,youtube:inactive},pending:items.length,items,recent:[recent]}});
    expect(request.headers()['x-mymio-launchpad']).toBe('1');
    if(path.endsWith('/flag/kick-message')){
      writes.push('flag');
      items=[{...recent,id:'flagged',kind:'moderation',status:'pending',text:'',reason:'Flagged for review',event:{user_id:'99'}},...items] as typeof items;
      return route.fulfill({json:{message:'Message added to Review.'}});
    }
    const id=path.split('/').at(-1),{action}=request.postDataJSON();
    writes.push(`${id}:${action}`);
    if(action==='approve')items=items.map(item=>item.id===id?{...item,status:'posted'}:item);
    else items=items.filter(item=>item.id!==id);
    return route.fulfill({json:{message:action==='approve'?'Reward reply posted.':action==='timeout'?'Viewer timed out.':'Reward refunded.'}});
  });

  await page.goto(prefix+'/streamer/?tab=chat');
  const dialog=await openBot(page);
  await dialog.getByRole('tab',{name:/^Review/}).click();
  await dialog.getByText('Recent chat',{exact:true}).click();
  await expect(dialog).toContainText(recent.original);
  await dialog.getByRole('button',{name:'Review message',exact:true}).click();
  await expect(dialog.getByText('Flagged for review',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Ban viewer',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Confirm ban',exact:true})).toBeVisible();
  expect(writes).toEqual(['flag']);
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  await dialog.getByRole('button',{name:'Timeout for 5 minutes',exact:true}).click();
  await expect(dialog.getByText('Viewer timed out.',{exact:true})).toBeVisible();
  await dialog.getByRole('combobox',{name:'Type'}).selectOption('reward');
  const interruptedRow=dialog.getByRole('listitem').filter({hasText:interrupted.reason});
  await expect(interruptedRow.getByRole('button',{name:'Post reply',exact:true})).toHaveCount(0);
  await expect(interruptedRow.getByRole('button',{name:'Mark fulfilled',exact:true})).toBeEnabled();
  await expect(interruptedRow.getByRole('button',{name:'Refund points',exact:true})).toBeEnabled();
  await dialog.getByRole('button',{name:'Post reply',exact:true}).click();
  await expect(dialog.getByText(/Reward reply · Posted to chat/)).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Post reply',exact:true})).toHaveCount(0);
  await dialog.getByRole('listitem').filter({hasText:reward.original}).getByRole('button',{name:'Refund points',exact:true}).click();
  expect(writes).toEqual(['flag','flagged:timeout','redemption:approve']);
  await dialog.getByRole('button',{name:'Confirm refund',exact:true}).click();
  await expect(dialog.getByText('Reward refunded.',{exact:true})).toBeVisible();
  expect(writes).toEqual(['flag','flagged:timeout','redemption:approve','redemption:refund']);
});
