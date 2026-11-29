import {openModels,openPersona,closeChatDialog} from './chat-dialog-helpers';
import {test,expect} from '@playwright/test';
import {HEART,liveSettings,mockHeart} from './heart-fixture';
import {mockLanguageChat} from './live-language-fixture';
import type {QueueAlert} from '../src/lib/live-queue';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};
test('open private topics are labelled unreviewed and still follow manual review when sent to the stream',async({page})=>{
  const heart=await mockLanguageChat(page);Object.assign(heart.chatSettings,{content_mode:'standard'});
  await page.route(`${HEART}/api/chat/reply`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    const body=route.request().postDataJSON() as Record<string,unknown>;heart.requests.push({path:'/api/chat/reply',body});
    const id=`open-reply-${heart.requests.filter(item=>item.path==='/api/chat/reply').length}`,text='Here is a direct answer to your unusual question.';
    const item:QueueAlert={id,user:'Open companion (AI)',text,amount:0,currency:'GBP',profile_id:null,created_at:'2026-11-04T12:00:00Z',kind:'reply',status:'held',review_reason:'Human review is required before broadcast.',reviewed_by:null,display_seconds:8,cooldown_seconds:1};if(body.speak)heart.items.push(item);
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({id,text,is_ai:true,language:'en',persona_id:'language-host',model_id:'english-small',content_mode:'open',moderation:{decision:'unreviewed',available:false,reason:'Private open mode: automated content review was not run.'},timings:{inference_seconds:2.2,review_seconds:0},...(body.speak?{queue_item:item}:{})})});
  });
  await page.goto('/streamer/?tab=chat');await openModels(page);const config=page.getByRole('region',{name:'Local chat model and settings',exact:true}),chat=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await expect(config.getByRole('combobox',{name:'Content rules',exact:true})).toHaveValue('standard');await config.getByRole('combobox',{name:'Content rules',exact:true}).selectOption('open');await expect(config).toContainText('No extra Mymio content rules; the selected model can still have its own limits.');await config.getByRole('button',{name:'Save AI reply settings',exact:true}).click();
  await expect.poll(()=>heart.chatSettings).toMatchObject({content_mode:'open'});await page.getByRole('button',{name:'Test persona',exact:true}).click();await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Can we explore an unusual fictional premise?');await chat.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  await expect(chat.locator('.live-chat-bubble.is-ai').first()).toContainText('Private reply unreviewed');await expect(chat.locator('.live-chat-bubble.is-ai').first()).not.toContainText('Moderation check passed');await expect(chat.locator('.live-chat-bubble.is-ai').first()).not.toContainText('Review took');await expect(chat.locator('.live-chat-bubble.is-ai').first()).toContainText('Reply generated in 2.2 s');expect(heart.items).toHaveLength(2);expect(heart.settings.review_mode).toBe('manual');
  await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Send this answer to the stream review queue.');await chat.getByRole('checkbox',{name:'Send the reply to the overlay and voice queue',exact:true}).check();await chat.getByRole('button',{name:'Send reply to live queue',exact:true}).click();await expect(chat.locator('.live-chat-bubble.is-ai').last()).toContainText('Private reply unreviewed');await expect(chat.locator('.live-chat-bubble.is-ai').last()).toContainText('Queue: held');
  await page.getByRole('button',{name:'Close persona test',exact:true}).click();await page.getByRole('tab',{name:'Review queue',exact:true}).click();await expect(page.getByRole('article',{name:'Alert from Open companion (AI)',exact:true})).toContainText('Human review is required before broadcast.');expect(heart.settings.review_mode).toBe('manual');
});

test('turns off future stream review explicitly without approving existing held alerts',async({page})=>{
  const heart=await mockLanguageChat(page);await page.goto('/streamer/?tab=queue');
  const timing=page.getByRole('region',{name:'Queue timing and review',exact:true}),queue=page.getByRole('region',{name:'Alert review queue',exact:true});
  await expect(queue.getByRole('article')).toHaveCount(2);await queue.getByRole('button',{name:'Queue settings'}).click();await expect(timing.getByRole('combobox',{name:'Review mode',exact:true})).toHaveValue('manual');expect(heart.requests.filter(item=>item.path==='/api/live/queue/settings')).toHaveLength(0);
  await timing.getByRole('combobox',{name:'Review mode',exact:true}).selectOption('off');expect(heart.settings.review_mode).toBe('manual');await timing.getByRole('button',{name:'Save queue settings',exact:true}).click();
  await expect.poll(()=>heart.settings.review_mode).toBe('off');await page.getByRole('button',{name:'Close queue settings'}).click();await expect(queue).toContainText('New alerts enter the shared queue without AI or human review.');await expect(queue.getByRole('article')).toHaveCount(2);expect(heart.items.every(item=>item.status==='held')).toBe(true);await expect(queue).not.toContainText('Automatic review is unavailable.');
  await page.reload();await queue.getByRole('button',{name:'Queue settings'}).click();await expect(timing.getByRole('combobox',{name:'Review mode',exact:true})).toHaveValue('off');await page.getByRole('button',{name:'Close queue settings'}).click();await expect(queue.getByRole('article')).toHaveCount(2);expect(heart.requests.filter(item=>/\/approve$/.test(item.path))).toHaveLength(0);
});

test('disables message filtering without deleting saved word, pattern or symbol rules',async({page})=>{
  const heart=await mockHeart(page);let settings={...liveSettings,filtering_enabled:true,banned_words:['spoiler'],patterns:['secret'],special_char_mode:'block_list',special_characters:'!'};const checks:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/live/settings`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(route.request().method()==='PUT'){const body=route.request().postDataJSON();heart.requests.push({path:'/api/live/settings',body});settings=body;}
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(settings)});
  });
  await page.route(`${HEART}/api/moderation/preview`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    const body=route.request().postDataJSON();checks.push(body);const enabled=body.settings.filtering_enabled!==false;
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({text:enabled?'A [filtered] message':body.text,changed:enabled,blocked:false,message:null})});
  });
  await page.goto('/streamer/?tab=moderation');const toggle=page.getByRole('checkbox',{name:'Enable message filtering',exact:true});await expect(toggle).toBeChecked();await page.getByRole('textbox',{name:'Message to check',exact:true}).fill('A spoiler message!');await expect(page.locator('.streamer-filter-result')).toContainText('A [filtered] message');
  await toggle.uncheck();await expect.poll(()=>checks.at(-1)).toMatchObject({text:'A spoiler message!',settings:{filtering_enabled:false,banned_words:['spoiler'],patterns:['secret'],special_char_mode:'block_list',special_characters:'!'}});await expect(page.locator('.streamer-filter-result')).toContainText('Message filtering is off');await expect(page.locator('.streamer-filter-result')).toContainText('A spoiler message!');
  await expect(page.getByRole('textbox',{name:'Banned words or phrases',exact:true})).toBeEditable();await expect(page.getByLabel('Characters to block',{exact:true})).toHaveValue('!');await page.getByRole('button',{name:'Save changes',exact:true}).click();await expect(page.getByRole('button',{name:'Save changes',exact:true})).toBeHidden();await expect.poll(()=>settings).toMatchObject({filtering_enabled:false,banned_words:['spoiler'],patterns:['secret'],special_characters:'!'});
  await page.reload();await expect(toggle).not.toBeChecked();await expect(page.getByRole('textbox',{name:'Banned words or phrases',exact:true})).toHaveValue('spoiler');await page.locator('.streamer-advanced > summary').click();await expect(page.getByRole('textbox',{name:/Blocked patterns/})).toHaveValue('secret');await toggle.check();await expect(page.locator('.streamer-filter-result')).toContainText('This message will be cleaned');
});
