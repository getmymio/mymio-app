import {test,expect} from '@playwright/test';
import {HEART} from './heart-fixture';
import {mockLanguageChat} from './live-language-fixture';
import {mockLiveExtras} from './live-extras-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const personaPath=livePrefix+'/streamer/?tab=chat';

test('identifies a token-limited private reply without silently retrying or generating speech',async({page})=>{
  const heart=await mockLanguageChat(page),speech:string[]=[];
  page.on('request',request=>{if(request.method()==='POST'&&new URL(request.url()).pathname.startsWith('/api/synthesize'))speech.push(request.url());});
  await page.route(`${HEART}/api/chat/reply`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    heart.requests.push({path:'/api/chat/reply',body:route.request().postDataJSON()});
    await route.fulfill({headers,json:{id:'limited',text:'This unfinished answer reaches the',is_ai:true,language:'en',persona_id:'language-host',model_id:'english-small',finish_reason:'length',completion_warning:'The reply reached its length limit and may be incomplete. Review it before using it live.',moderation:{decision:'hold',available:false,reason:'Incomplete reply.'}}});
  });
  await page.goto(personaPath);await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Give a short reply.');
  await chat.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  const bubble=chat.locator('.live-chat-bubble.is-ai');
  await expect(bubble).toContainText('This unfinished answer reaches the');
  await expect(bubble.getByRole('status')).toContainText('length limit');
  await expect(bubble).toContainText('Held for human review');
  expect(heart.requests.filter(item=>item.path==='/api/chat/reply')).toHaveLength(1);
  expect(speech).toEqual([]);
});

test('shows the model alongside source context in a private Live reply',async({page})=>{
  await mockLanguageChat(page);
  await page.route(`${HEART}/api/chat/reply`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    await route.fulfill({headers,json:{id:'grounded',text:'That claim needs a better replay.',is_ai:true,language:'en',persona_id:'language-host',model_id:'multi',
      current_facts:{status:'matched',provider:'bing_news',answer_method:'persona_grounded',sources:[{title:'Match report',url:'https://esports.example.com/report'}]},
      model_resolution:{language:'en',requested_model_id:'english-small',selected_model_id:'multi',fallback_used:true,reason:null},
      moderation:{decision:'unreviewed',available:false,reason:null}}});
  });
  await page.goto(personaPath);
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const pane=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await pane.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('[q] What happened during the match?');
  await pane.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  const bubble=pane.locator('.live-chat-bubble.is-ai');
  await expect(bubble).toContainText('Multilingual Backup · Reply fallback');
  await expect(bubble).toContainText('Persona reply with sources');
  await expect(bubble.getByText('News sources checked (1)',{exact:true})).toBeVisible();
});

test('Streamer private lookup can be enabled for a public link without changing Live delivery settings',async({page})=>{
  const heart=await mockLanguageChat(page);
  heart.chatSettings.current_facts=false;
  Object.assign(heart.runtime,{current_facts_available:true,private_current_facts_override_available:true});
  await page.route(`${HEART}/api/chat/reply`,async route=>{
    const request=route.request();
    if(request.method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const body=request.postDataJSON();
    if(!body.private_test){await route.fallback();return;}
    heart.requests.push({path:'/api/chat/reply',body});
    await route.fulfill({headers,json:{id:'private-video',text:'The preview puts a useful example first.',is_ai:true,language:'en',
      persona_id:'language-host',model_id:'english-small',moderation:{decision:'allow',available:true,reason:null},
      current_facts:{status:'matched',provider:'youtube',answer_method:'persona_grounded',attempted_providers:['youtube'],sources_used:[0],
        sources:[{title:'A public example',url:'https://www.youtube.com/watch?v=abcdefghijk',provider:'youtube'}]}}});
  });
  const queueSize=heart.items.length;
  await page.goto(personaPath);
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const pane=page.getByRole('region',{name:'Try your AI persona',exact:true});
  const lookup=pane.getByRole('checkbox',{name:'Check current facts online',exact:true});
  const message=pane.getByRole('textbox',{name:'Message for AI persona',exact:true});
  const link='https://www.youtube.com/shorts/abcdefghijk';
  await expect(lookup).not.toBeChecked();
  await lookup.check();await message.fill(link);
  await pane.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  const bubble=pane.locator('.live-chat-bubble.is-ai');
  await expect(bubble).toContainText('Persona reply with sources');
  await bubble.getByText('Sources checked (1)',{exact:true}).click();
  await expect(bubble.getByText('Checked YouTube.',{exact:true})).toBeVisible();
  await expect(bubble.getByText('Used in reply',{exact:true})).toBeVisible();
  expect(heart.requests.find(item=>item.path==='/api/chat/reply')?.body).toMatchObject({private_test:true,speak:false,message:link,current_facts:true});
  expect(heart.items).toHaveLength(queueSize);

  await pane.getByRole('checkbox',{name:'Send the reply to the overlay and voice queue',exact:true}).check();
  await expect(lookup).toHaveCount(0);
  await message.fill('Hello stream!');
  await pane.getByRole('button',{name:'Send reply to live queue',exact:true}).click();
  await expect.poll(()=>heart.requests.filter(item=>item.path==='/api/chat/reply').length).toBe(2);
  const onAir=heart.requests.filter(item=>item.path==='/api/chat/reply')[1].body;
  expect(onAir).toMatchObject({private_test:false,speak:true});
  expect(onAir).not.toHaveProperty('current_facts');
  expect(heart.chatSettings.current_facts).toBe(false);
  expect(heart.requests.filter(item=>item.path==='/api/chat/settings')).toHaveLength(0);
});

test('Streamer private lookup follows the saved preference until the test turns it off',async({page})=>{
  const heart=await mockLanguageChat(page);
  heart.chatSettings.current_facts=true;
  Object.assign(heart.runtime,{current_facts_available:true,private_current_facts_override_available:true});
  await page.goto(personaPath);
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const pane=page.getByRole('region',{name:'Try your AI persona',exact:true});
  const lookup=pane.getByRole('checkbox',{name:'Check current facts online',exact:true});
  const message=pane.getByRole('textbox',{name:'Message for AI persona',exact:true});
  const generate=pane.getByRole('button',{name:'Generate AI reply',exact:true});
  await expect(lookup).toBeChecked();
  await message.fill('What is the latest public update?');await generate.click();
  await expect.poll(()=>heart.requests.filter(item=>item.path==='/api/chat/reply').length).toBe(1);
  expect(heart.requests[0].body).not.toHaveProperty('current_facts');
  await lookup.uncheck();
  await message.fill('What is the latest public update?');await generate.click();
  await expect.poll(()=>heart.requests.filter(item=>item.path==='/api/chat/reply').length).toBe(2);
  expect(heart.requests[1].body).toMatchObject({private_test:true,current_facts:false});
  expect(heart.chatSettings.current_facts).toBe(true);
  expect(heart.requests.filter(item=>item.path==='/api/chat/settings')).toHaveLength(0);
});

test('shows the full on-air fallback order and marks Wikipedia as background',async({page})=>{
  const heart=await mockLanguageChat(page);
  heart.chatSettings.current_facts=true;
  const attempted_providers=['bing_news','google_news','youtube','wikipedia'];
  let sourceCase:'current'|'legacy'|'empty'='current';
  await page.route(`${HEART}/api/chat/reply`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const body=route.request().postDataJSON();
    expect(body).toMatchObject({private_test:false,speak:true});
    const current_facts=sourceCase!=='empty'?{status:'matched',provider:'wikipedia',answer_method:'persona_grounded',
      ...(sourceCase==='current'?{attempted_providers}:{}),sources_used:[0],
      sources:[{title:'Las Vegas Grand Prix',url:'https://en.wikipedia.org/wiki/Las_Vegas_Grand_Prix',provider:'wikipedia'}]}:
      {status:'no_sources',answer_method:'persona_reaction',attempted_providers,sources:[]};
    await route.fulfill({headers,json:{id:`on-air-${sourceCase}`,text:'The race takes place on a street circuit.',
      is_ai:true,language:'en',persona_id:'language-host',model_id:'english-small',moderation:{decision:'hold',available:true,reason:'Fixture review.'},current_facts}});
  });
  await page.goto(personaPath);
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const pane=page.getByRole('region',{name:'Try your AI persona',exact:true});
  const message=pane.getByRole('textbox',{name:'Message for AI persona',exact:true});
  const queue=pane.getByRole('checkbox',{name:'Send the reply to the overlay and voice queue',exact:true});
  const send=pane.getByRole('button',{name:'Send reply to live queue',exact:true});
  await message.fill('What is the latest news about the Las Vegas Grand Prix?');await queue.check();await send.click();
  const background=pane.locator('.live-chat-bubble.is-ai').first();
  await expect(background.getByText('Wikipedia background',{exact:true})).toBeVisible();
  await background.getByText('Sources checked (1)',{exact:true}).click();
  await expect(background.getByText('Checked Bing News, then Google News, then YouTube, then Wikipedia.',{exact:true})).toBeVisible();
  await expect(background.getByText('The persona used Wikipedia for background on the topic.',{exact:true})).toBeVisible();

  sourceCase='legacy';
  await message.fill('What is the latest news about the race?');await queue.check();await send.click();
  const replies=pane.locator('.live-chat-bubble.is-ai');
  await expect(replies).toHaveCount(2);
  const legacy=replies.last();
  await expect(legacy.getByText('Wikipedia background',{exact:true})).toBeVisible();
  await legacy.getByText('Sources checked (1)',{exact:true}).click();
  await expect(legacy.getByText('The persona used Wikipedia for background on the topic.',{exact:true})).toBeVisible();

  sourceCase='empty';
  await message.fill('What is the latest news about this race?');await queue.check();await send.click();
  const reaction=pane.locator('.live-chat-bubble.is-ai').last();
  await reaction.getByText('Source lookup details',{exact:true}).click();
  await expect(reaction.getByText('No matching sources were found.',{exact:true})).toBeVisible();
});

test('keeps the Sandbox question editable when a model is missing and warns about a partial reply up front',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  heart.config.defaults.chat.model_id='missing-model';
  heart.config.defaults.chat.custom_reply_language=null;
  const warning='The reply reached its length limit and may be incomplete.';
  heart.control.receipt.reply={text:'Uma resposta parcial.',model_id:'sandbox-small',custom_reply_language:'Português',finish_reason:'length',completion_warning:warning};
  await page.goto(livePrefix+'/sandbox/?tab=personas');
  const generate=page.getByRole('button',{name:'Generate reply',exact:true});
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  await message.fill('Try this persona privately.');
  await expect(generate).toBeDisabled();
  expect(heart.requests).toEqual([]);
  await page.getByRole('button',{name:'Choose a different model',exact:true}).click();
  const options=page.getByRole('dialog',{name:'Private test options',exact:true});
  await options.getByRole('checkbox',{name:'Use another reply language',exact:true}).check();
  await options.getByRole('textbox',{name:'Sandbox other reply language',exact:true}).fill('Português');
  await options.getByRole('combobox',{name:'Sandbox reply model',exact:true}).selectOption('sandbox-small');
  await options.getByRole('button',{name:'Done',exact:true}).click();
  await expect(message).toHaveValue('Try this persona privately.');
  await generate.click();
  const result=page.getByRole('region',{name:'Sandbox test results',exact:true});
  await expect(result.getByText(warning,{exact:true})).toBeVisible();
  await expect(result.locator('.sandbox-result-summary')).toContainText('Português');
  await expect(result.getByText(heart.config.models[0].name,{exact:true})).toBeVisible();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare']);
  expect(heart.liveRequests).toEqual([]);
});

test('distinguishes speech preparation, on-air playback and cooldown in the review queue',async({page})=>{
  const heart=await mockLiveExtras(page),item=heart.items[0];
  item.status='delivering';item.delivery_phase='preparing';
  const started=new Date(Date.now()-12000).toISOString();
  await page.route(`${HEART}/api/live/queue?view=operator`,route=>route.fulfill({headers,json:{settings:heart.settings,items:heart.items,active:{...item,preparation_started_at:started},counts:{reviewing:0,held:1,queued:0,delivering:1,rejected:0,delivered:0,failed:0},classifier:heart.classifier}}));
  await page.setViewportSize({width:320,height:900});
  await page.goto(livePrefix+'/streamer/?tab=queue');
  const queue=page.getByRole('region',{name:'Alert review queue',exact:true}),active=queue.locator('.live-active-alert');
  await expect(active.locator('.tag')).toHaveText('PREPARING');
  await expect(active.getByRole('status')).toContainText('The overlay appears when audio is ready');
  await expect(active).toContainText(/\d+s elapsed/);
  item.delivery_phase='displaying';item.audio_status='ready';
  await queue.getByRole('button',{name:'Refresh alert queue',exact:true}).click();
  await expect(active.locator('.tag')).toHaveText('ON AIR');
  await expect(active).not.toContainText('elapsed');
  item.delivery_phase='cooldown';
  await queue.getByRole('button',{name:'Refresh alert queue',exact:true}).click();
  await expect(active.locator('.tag')).toHaveText('COOLDOWN');
  expect(heart.requests).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('opens a visual-only speech failure from the dashboard with the operator recovery action',async({page})=>{
  const heart=await mockLiveExtras(page);
  const failure={...heart.items[0],status:'delivered',audio_status:'failed',audio_error:'Add the exact transcript to the selected recording.'};
  const counts={reviewing:0,held:1,queued:0,delivering:0,rejected:0,delivered:1,failed:0};
  await page.route(`${HEART}/api/live/queue?view=summary`,route=>route.fulfill({headers,json:{settings:{paused:false},counts,active:null,voice_failure_count:1}}));
  await page.route(`${HEART}/api/live/queue?view=operator`,route=>route.fulfill({headers,json:{settings:heart.settings,counts,active:null,items:[failure,heart.items[1]],classifier:heart.classifier}}));
  await page.goto(livePrefix+'/streamer/');
  await page.getByRole('link',{name:'View recent voice errors (1)'}).click();
  await expect(page.getByRole('combobox',{name:'Queue view'})).toHaveValue('audio');
  const alert=page.getByRole('article',{name:'Alert from First viewer'});
  await expect(alert).toContainText('Visual alert only. Add the exact transcript to the selected recording.');
  await expect(page.getByRole('article',{name:'Alert from Second viewer'})).toHaveCount(0);
});

test('describes deferred punctuation hints without implying model analysis or a neutral failure',async({page})=>{
  await mockLanguageChat(page);
  const text='Welcome! How are you?';
  await page.route(`${HEART}/api/chat/reply`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    await route.fulfill({headers,json:{id:'punctuation',text,is_ai:true,language:'en',persona_id:'language-host',model_id:'english-small',moderation:{decision:'unreviewed',available:false,reason:'Private reply.'},delivery_plan:{source:'punctuation',available:false,reason:'Punctuation guides this preview. Full speaking-style analysis runs when speech is requested.',model_id:null,language:'en',text_sha256:'a'.repeat(64),segments:[{index:0,start_char:0,end_char:9,text:'Welcome! ',emotion:'excited',speech_type:'conversation',pace:'brisk'},{index:1,start_char:9,end_char:text.length,text:'How are you?',emotion:'neutral',speech_type:'conversation',intonation:'question',pace:'normal'}]}}});
  });
  await page.goto(personaPath);await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Welcome a viewer.');
  await chat.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  const bubble=chat.locator('.live-chat-bubble.is-ai');
  await expect(bubble).toContainText(text);
  const hints=bubble.locator('details[aria-label="AI reply delivery plan"]');
  await hints.getByText('Speaking hints from punctuation',{exact:true}).click();
  await expect(hints).toContainText('Full speaking-style analysis runs when speech is requested');
  await expect(hints.getByRole('listitem')).toHaveCount(2);
  await expect(hints.getByRole('listitem').nth(0)).toContainText('Excited');
  await expect(hints).not.toContainText('The local model suggested');
  await expect(hints).not.toContainText('Neutral vocal delivery fallback');
});
