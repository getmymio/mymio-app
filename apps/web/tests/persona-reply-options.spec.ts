import {expect,test} from '@playwright/test';
import {openModels} from './chat-dialog-helpers';
import {HEART} from './heart-fixture';
import {mockLanguageChat} from './live-language-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const live=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('persona setup returns to the waiting private test with its draft',async({page})=>{
  const heart=await mockLiveExtras(page,{interfaceMode:'advanced'});
  const originalQueue=heart.items.map(item=>item.id);
  await page.goto(live+'/streamer/?tab=chat');
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const audition=page.getByRole('dialog',{name:'Test your persona',exact:true});
  const message=audition.getByRole('textbox',{name:'Message for AI persona',exact:true});
  await message.fill('Say hello to the community.');
  await audition.getByRole('button',{name:'Create persona',exact:true}).click();
  const setup=page.getByRole('dialog',{name:'Shape your AI persona',exact:true});
  await setup.getByRole('button',{name:'Back to private test',exact:true}).click();
  await expect(message).toHaveValue('Say hello to the community.');

  await audition.getByRole('button',{name:'Create persona',exact:true}).click();
  await setup.getByRole('textbox',{name:'Persona name',exact:true}).fill('Community host');
  await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Welcome people with warmth and a brief joke.');
  await setup.getByRole('button',{name:'Save AI persona',exact:true}).click();
  await expect(audition).toBeVisible();
  await expect(message).toHaveValue('Say hello to the community.');
  await expect(audition.getByRole('button',{name:'Generate AI reply',exact:true})).toBeEnabled();
  expect(heart.requests.filter(request=>request.path==='/api/chat/reply')).toEqual([]);
  expect(heart.items.map(item=>item.id)).toEqual(originalQueue);
});

test('fuller replies raise the default budget and web lookups require a saved choice',async({page})=>{
  const heart=await mockLanguageChat(page);
  Object.assign(heart.runtime,{reply_token_limit:512,current_facts_available:true,current_facts_provider:'bing_news',
    live_current_facts_provider:'bing_news',live_current_facts_fallbacks:['youtube','wikipedia'],
    current_facts_public_references:true,current_facts_video_search:true,current_facts_wikipedia:true});
  await page.goto(live+'/streamer/?tab=chat');
  let dialog=await openModels(page);
  const lookup=dialog.getByRole('checkbox',{name:'Check current facts online'});
  await expect(lookup).not.toBeChecked();
  await expect(lookup).toHaveAccessibleDescription(/Private tests and on-air replies search Bing News first, with Google News as a fallback.*No API key is needed/);
  await expect(lookup).toHaveAccessibleDescription(/If news searches return no results, private tests and on-air replies check YouTube titles and available descriptions/);
  await expect(lookup).toHaveAccessibleDescription(/If YouTube also comes up empty, Wikipedia can add background/);
  await expect(lookup).toHaveAccessibleDescription(/For background questions, private tests and on-air replies can search Wikipedia/);
  await expect(lookup).not.toHaveAccessibleDescription(/Install the local analysis tools/);
  await expect(lookup).toHaveAccessibleDescription(/Paste a public YouTube video, Short, or X post link/);
  await expect(lookup).not.toHaveAccessibleDescription(/channel ID/);
  await dialog.getByRole('combobox',{name:'Reply style'}).selectOption('quality');
  const limit=dialog.getByRole('spinbutton',{name:'Reply token limit'});
  await expect(limit).toHaveValue('256');
  await limit.fill('400');
  await lookup.check();
  expect(heart.requests.filter(request=>request.path==='/api/chat/settings')).toHaveLength(0);
  await dialog.getByRole('button',{name:'Save AI reply settings',exact:true}).click();
  await expect(dialog).toBeHidden();
  expect(heart.chatSettings).toMatchObject({reply_mode:'quality',max_tokens:400,current_facts:true});

  dialog=await openModels(page);
  await expect(dialog.getByRole('checkbox',{name:'Check current facts online'})).toBeChecked();
  await expect(dialog.getByRole('spinbutton',{name:'Reply token limit'})).toHaveValue('400');
});

test('shows the YouTube setup path only when video search is unavailable',async({page})=>{
  const heart=await mockLanguageChat(page);
  Object.assign(heart.runtime,{current_facts_available:true,current_facts_provider:'bing_news',current_facts_video_search:false});
  await page.goto(live+'/streamer/?tab=chat');
  let dialog=await openModels(page);
  let lookup=dialog.getByRole('checkbox',{name:'Check current facts online'});
  await expect(lookup).toHaveAccessibleDescription(/Install the local analysis tools from My Voices → Add a voice → YouTube \/ media to enable YouTube fallback in private tests/);
  await expect(lookup).not.toHaveAccessibleDescription(/If news searches return no results/);

  Object.assign(heart.runtime,{current_facts_video_search:undefined});
  await page.reload();
  dialog=await openModels(page);
  lookup=dialog.getByRole('checkbox',{name:'Check current facts online'});
  await expect(lookup).toHaveAccessibleDescription(/Private tests send a short search to Bing News.*On-air replies search Google News/);
  await expect(lookup).not.toHaveAccessibleDescription(/YouTube/);
});

test('shows source context from a public YouTube or X link without rendering the link or X post',async({page})=>{
  await mockLanguageChat(page);
  const youtube={title:'Worlds 2026 review',url:'https://www.youtube.com/watch?v=ZQDoxg7WSUQ',
    publisher:'Nervarien',published_at:'2026-11-21',provider:'youtube',excerpt:'We recap the finals and the trip.'};
  const x={title:'Raw public post title',url:'https://x.com/nervarieno/status/2124239361822896503',
    publisher:'Nervarien (@nervarieno)',published_at:'2026-11-21',provider:'x',excerpt:'Raw public post contents'};
  const invalid={...youtube,title:'Untrusted source URL',url:'https://www.youtube.com.example.org/watch?v=ZQDoxg7WSUQ'};
  const sources=[youtube,x,invalid];
  const requests:string[]=[];
  await page.route(`${HEART}/api/chat/reply`,route=>{
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST,OPTIONS'};
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    const body=route.request().postDataJSON();
    requests.push(body.message);
    return route.fulfill({headers,json:{id:`reference-reply-${requests.length}`,text:'The source was checked in this private test.',
      is_ai:true,language:'en',persona_id:'language-host',model_id:'english-small',reply_origin:'news',
      moderation:{decision:'unreviewed',reason:null,available:false},
      current_facts:{status:'matched',provider:requests.length===1?'youtube':'x',checked_at:'2026-11-26T00:00:00Z',
        attempted_providers:['youtube','x'],answer_method:'source_selection',sources_used:[0,1],sources}}});
  });
  await page.goto(live+'/streamer/?tab=chat');
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});
  const message=chat.getByRole('textbox',{name:'Message for AI persona'});
  const send=chat.getByRole('button',{name:'Generate AI reply',exact:true});
  await message.fill(`What is this about? ${youtube.url}`);
  await send.click();
  await expect(chat.getByText('YouTube source context',{exact:true})).toBeVisible();
  const details=chat.locator('details.reply-fact-sources').first();
  await details.getByText('Sources checked (2)',{exact:true}).click();
  await expect(details.getByText('Checked YouTube, then X.',{exact:true})).toBeVisible();
  await expect(details.getByText(youtube.title,{exact:true})).toBeVisible();
  await expect(details.getByText(youtube.excerpt,{exact:true})).toBeVisible();
  await expect(details.getByText('Public X post',{exact:true})).toBeVisible();
  await expect(details.getByText(/Nervarien \(@nervarieno\).*Published .*2026/)).toBeVisible();
  await expect(details.getByText(x.title,{exact:true})).toHaveCount(0);
  await expect(details.getByText(x.excerpt,{exact:true})).toHaveCount(0);
  await expect(details.getByText(invalid.title,{exact:true})).toHaveCount(0);
  await expect(details.getByRole('link')).toHaveCount(0);
  await message.fill(`Can you comment on this? ${x.url}`);
  await send.click();
  await expect(chat.getByText('X post context',{exact:true})).toBeVisible();
  expect(requests).toEqual([`What is this about? ${youtube.url}`,`Can you comment on this? ${x.url}`]);
});

test('shows a grounded persona reply before the Bing News source details',async({page})=>{
  await mockLanguageChat(page);
  const text='The teams earned those spots in the last group matches.\n\nIf you ask me, we finally got a format with a proper cliffhanger.';
  await page.route(`${HEART}/api/chat/reply`,route=>route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST,OPTIONS'},
    ...(route.request().method()==='OPTIONS'?{status:204}:{json:{id:'checked-reply',text,is_ai:true,language:'en',persona_id:'language-host',
      model_id:'english-small',moderation:{decision:'unreviewed',reason:null,available:false},current_facts:{status:'matched',provider:'bing_news',checked_at:'2026-11-26T00:00:00Z',
        attempted_providers:['bing_news'],lookup_ms:500,answer_method:'persona_grounded',analysis_model_id:'bielik-1.5b-v3-q4',sources_used:[1],
        sources:[{title:'Untrusted result',url:'https://127.0.0.1/private'},
          {title:'Example event',url:'https://www.bbc.com/news/example-event',publisher:'BBC News',published_at:'2026-11-25T22:00:00Z',
            excerpt:'The teams qualified after their last group matches.'},
          {title:'Background report',url:'https://www.bbc.com/news/background-report'}]}}}),
  }));
  await page.goto(live+'/streamer/?tab=chat');
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await chat.getByRole('textbox',{name:'Message for AI persona'}).fill('What is the latest result?');
  await chat.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  const reply=chat.locator('.live-chat-response-text');
  await expect(reply).toHaveText(text);
  await expect(reply).toHaveCSS('white-space','pre-wrap');
  await expect(chat.getByText('Persona reply with sources',{exact:true})).toBeVisible();
  const sources=chat.locator('details.reply-fact-sources');
  await expect(sources.getByText('Example event',{exact:true})).not.toBeVisible();
  await sources.getByText('News sources checked (2)',{exact:true}).click();
  await expect(sources.getByText('Searched Bing News.',{exact:true})).toBeVisible();
  await expect(sources.getByText(/Lookup took 0\.50 s\./)).toBeVisible();
  await expect(sources.getByText('The persona used the selected sources for factual context.',{exact:true})).toBeVisible();
  await expect(sources.getByText(/Local model .* bielik-1\.5b-v3-q4/)).toBeVisible();
  const used=sources.getByRole('listitem').filter({hasText:'Example event'});
  await expect(used.getByText('Used in reply',{exact:true})).toBeVisible();
  await expect(sources.getByRole('listitem').filter({hasText:'Background report'}).getByText('Used in reply',{exact:true})).toHaveCount(0);
  await expect(sources.getByText(/BBC News.*Published .*2026/)).toBeVisible();
  await expect(sources.getByText('The teams qualified after their last group matches.',{exact:true})).toBeVisible();
  await expect(sources.getByRole('link')).toHaveCount(0);
  await expect(sources.getByText('Untrusted result',{exact:true})).toHaveCount(0);
});

test('private persona tests identify supplied channel facts and saved answers outside the reply',async({page})=>{
  await mockLanguageChat(page);
  let generated=0;
  await page.route(`${HEART}/api/chat/reply`,route=>route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST,OPTIONS'},
    ...(route.request().method()==='OPTIONS'?{status:204}:{json:{id:`local-reply-${++generated}`,text:'We raid on Thursday at 20:30.',
      is_ai:true,language:'en',persona_id:'language-host',model_id:'english-small',
      moderation:{decision:'allow',reason:null,available:true},
      channel_knowledge:[{id:'schedule',title:'Raid schedule'}],channel_answer_fallback:generated===2}}),
  }));
  await page.goto(live+'/streamer/?tab=chat');
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});
  const prompt=chat.getByRole('textbox',{name:'Message for AI persona'});
  const generate=chat.getByRole('button',{name:'Generate AI reply',exact:true});
  await prompt.fill('[q] What is the raid schedule?');
  await generate.click();
  await expect(chat.getByText('Channel facts supplied · Raid schedule',{exact:true})).toBeVisible();
  await prompt.fill('[q] When is the raid schedule?');
  await generate.click();
  await expect(chat.getByText('Saved channel answer used · Raid schedule',{exact:true})).toBeVisible();
  await expect(chat.locator('.live-chat-response-text').first()).toHaveText('We raid on Thursday at 20:30.');
  await expect(chat.locator('details.reply-fact-sources')).toHaveCount(0);
});
