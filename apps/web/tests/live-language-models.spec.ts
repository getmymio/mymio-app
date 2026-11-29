import {openModels,openPersona,closeChatDialog} from './chat-dialog-helpers';
import {test,expect} from '@playwright/test';
import {HEART} from './heart-fixture';
import {mockLanguageChat} from './live-language-fixture';

test('offers the recommended persona model by language and keeps a ready reply available',async({page})=>{
  const heart=await mockLanguageChat(page);
  const multi=heart.models.find(model=>model.id==='multi')!;
  const gemma={...multi,id:'gemma4-e4b-it-q4_0',name:'Gemma 4 E4B',persona_preferred:true,size_bytes:3200000000,status:'available' as const};
  const polish={...heart.models.find(model=>model.id==='polish-small')!,id:'bielik-4.5b-v3',name:'Bielik 4.5B v3 Instruct',persona_preferred_for:['pl'],recommended_for:[]};
  heart.models.unshift(polish,gemma);
  Object.assign(heart.chatSettings,{model_selection:'recommended',reply_mode:'quality'});
  Object.assign(heart.runtime,{model_selection:'recommended',model_resolution:{
    language:'en',requested_model_id:gemma.id,selected_model_id:'english-small',fallback_used:true,reason:'The preferred model can be downloaded.'}});

  await page.goto('/streamer/?tab=chat');
  await expect(page.getByRole('region',{name:'Chat companion setup',exact:true})).toContainText('Gemma 4 E4B needs a download. Replies currently use English Small.');
  await expect(page.getByRole('button',{name:'Download recommended model',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const testPane=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await expect(testPane).toContainText('Using English Small while Gemma 4 E4B is unavailable.');
  await testPane.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Try a reply with the ready model.');
  await expect(testPane.getByRole('button',{name:'Generate AI reply',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Close persona test',exact:true}).click();

  const config=await openModels(page);
  const language=config.getByRole('combobox',{name:'Reply language',exact:true});
  const mode=config.getByRole('combobox',{name:'Model selection',exact:true});
  const style=config.getByRole('combobox',{name:'Reply style',exact:true});
  await expect(mode).toHaveValue('recommended');
  await expect(config.getByRole('article',{name:'Chat model Gemma 4 E4B',exact:true})).toContainText('Recommended multilingual model for fuller persona replies.');
  await expect(config.getByRole('button',{name:'Download selected model',exact:true})).toBeVisible();
  await language.selectOption('pl');
  await expect(config.getByRole('article',{name:'Chat model Bielik 4.5B v3 Instruct',exact:true})).toContainText('Recommended for fuller persona replies in Polish.');
  await expect(config.getByRole('article',{name:'Chat model Bielik 4.5B v3 Instruct',exact:true}).getByRole('button',{name:'Select model',exact:true})).toHaveAttribute('aria-pressed','true');
  await style.selectOption('fast');
  const small=config.getByRole('article',{name:'Chat model Polish Small',exact:true}).getByRole('button',{name:'Select model',exact:true});
  await expect(small).toHaveAttribute('aria-pressed','true');
  await style.selectOption('quality');
  await small.click();
  await expect(mode).toHaveValue('per_language');
  await config.getByRole('button',{name:'Save AI reply settings',exact:true}).click();
  await expect.poll(()=>heart.chatSettings).toMatchObject({language:'pl',model_selection:'per_language',model_by_language:{pl:'polish-small'}});
  expect(heart.requests.filter(item=>item.path.endsWith('/download'))).toHaveLength(0);
});

test('checks the new saved route before trying a same-language reply style change',async({page})=>{
  const heart=await mockLanguageChat(page);
  heart.models.find(model=>model.id==='multi')!.persona_preferred=true;
  Object.assign(heart.chatSettings,{model_selection:'recommended',reply_mode:'fast'});
  let finishStatus=()=>{};
  const statusReady=new Promise<void>(resolve=>{finishStatus=resolve;});
  await page.route(`${HEART}/api/chat/status`,async route=>{
    const fuller=heart.chatSettings.reply_mode==='quality';
    if(fuller)await statusReady;
    const id=fuller?'multi':'english-small';
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{...heart.runtime,model_selection:'recommended',
      model_resolution:{language:'en',requested_model_id:id,selected_model_id:id,fallback_used:false,reason:null}}});
  });
  await page.goto('/streamer/?tab=chat');
  const settings=await openModels(page);
  await settings.getByRole('combobox',{name:'Reply style',exact:true}).selectOption('quality');
  await settings.getByRole('button',{name:'Save AI reply settings',exact:true}).click();
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const pane=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await pane.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Give this viewer a fuller answer.');
  await expect(pane).toContainText('Checking your saved reply model');
  await expect(pane).not.toContainText('English Small');
  await expect(pane.getByRole('button',{name:'Generate AI reply',exact:true})).toBeDisabled();
  finishStatus();
  await expect(pane).toContainText('Multilingual Backup');
  await expect(pane.getByRole('button',{name:'Generate AI reply',exact:true})).toBeEnabled();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/chat/settings']);
});

test('saves an Other reply language only with an explicit manual model',async({page})=>{
  const heart=await mockLanguageChat(page);
  heart.chatSettings.custom_reply_language=null;
  await page.goto('/streamer/?tab=chat');
  const config=await openModels(page);
  await config.getByRole('combobox',{name:'Reply language',exact:true}).selectOption('other');
  await expect(config.getByRole('combobox',{name:'Model selection',exact:true})).toHaveCount(0);
  await expect(config.getByRole('combobox',{name:'Fallback model',exact:true})).toHaveCount(0);
  const name=config.getByRole('textbox',{name:'Other reply language',exact:true});
  await name.fill('Português');
  const save=config.getByRole('button',{name:'Save AI reply settings',exact:true});
  await expect(save).toBeDisabled();
  await config.getByRole('article',{name:'Chat model Multilingual Backup',exact:true}).getByRole('button',{name:'Select model',exact:true}).click();
  await name.fill('Português 2');
  await expect(save).toBeDisabled();
  await name.fill('Português');
  await save.click();
  await expect.poll(()=>heart.chatSettings).toMatchObject({language:'en',custom_reply_language:'Português',model_selection:'manual',model_id:'multi'});
  expect(heart.requests.filter(item=>item.path.endsWith('/download'))).toHaveLength(0);
});

test('keeps a model per language, restores each choice, and never downloads on a language change',async({page})=>{
  const heart=await mockLanguageChat(page);await page.goto('/streamer/?tab=chat');const config=await openModels(page);
  await expect(config.getByRole('combobox',{name:'Model selection',exact:true})).toHaveValue('per_language');await expect(config.getByRole('combobox',{name:'Reply style',exact:true})).toHaveValue('fast');
  await expect(config.getByRole('article',{name:'Chat model English Small',exact:true}).getByRole('button',{name:'Select model',exact:true})).toHaveAttribute('aria-pressed','true');
  await config.getByRole('combobox',{name:'Reply language',exact:true}).selectOption('pl');
  const polish=config.getByRole('article',{name:'Chat model Polish Small',exact:true});await expect(polish).toContainText('973 MB');await expect(config.getByRole('button',{name:'Download selected model',exact:true})).toBeVisible();await expect(polish.getByRole('button',{name:'Select model',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(config.getByRole('article',{name:'Chat model English Small',exact:true})).toHaveCount(0);await expect(config.getByRole('article',{name:'Chat model English Only',exact:true})).toHaveCount(0);
  await config.getByRole('article',{name:'Chat model Multilingual Backup',exact:true}).getByRole('button',{name:'Select model',exact:true}).click();
  await config.getByRole('combobox',{name:'Reply language',exact:true}).selectOption('en');await expect(config.getByRole('article',{name:'Chat model English Small',exact:true}).getByRole('button',{name:'Select model',exact:true})).toHaveAttribute('aria-pressed','true');
  await config.getByRole('combobox',{name:'Reply language',exact:true}).selectOption('pl');await expect(config.getByRole('article',{name:'Chat model Multilingual Backup',exact:true}).getByRole('button',{name:'Select model',exact:true})).toHaveAttribute('aria-pressed','true');
  await config.getByRole('combobox',{name:'Reply style',exact:true}).selectOption('quality');await config.getByRole('button',{name:'Save AI reply settings',exact:true}).click();
  await expect.poll(()=>heart.chatSettings).toMatchObject({language:'pl',model_selection:'per_language',model_by_language:{en:'english-small',pl:'multi'},reply_mode:'quality'});expect(heart.requests.filter(item=>item.path.endsWith('/download'))).toHaveLength(0);
  await page.reload();await openModels(page);await expect(config.getByRole('combobox',{name:'Reply language',exact:true})).toHaveValue('pl');await expect(config.getByRole('combobox',{name:'Reply style',exact:true})).toHaveValue('quality');await expect(config.getByRole('article',{name:'Chat model Multilingual Backup',exact:true}).getByRole('button',{name:'Select model',exact:true})).toHaveAttribute('aria-pressed','true');
});

test('requires an explicit compatible fallback, reports measured reply and review time, and keeps the reply held',async({page})=>{
  const heart=await mockLanguageChat(page);heart.chatSettings.language='pl';await page.goto('/streamer/?tab=chat');
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true}),generate=chat.getByRole('button',{name:'Generate AI reply',exact:true});
  await page.getByRole('button',{name:'Test persona',exact:true}).click();await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Welcome the next viewer in Polish.');await expect(generate).toBeDisabled();await expect(chat).toContainText('explicitly select a downloaded fallback');
  await chat.getByRole('button',{name:'Choose reply model',exact:true}).click();const config=await openModels(page),fallback=config.getByRole('combobox',{name:'Fallback model',exact:true});await expect(fallback.locator('option')).toHaveCount(2);await expect(fallback.locator('option[value="english-small"]')).toHaveCount(0);await fallback.selectOption('multi');await closeChatDialog(page);
  await page.getByRole('button',{name:'Test persona',exact:true}).click();await expect(generate).toBeDisabled();await expect(chat).toContainText('Save your reply changes');await page.getByRole('button',{name:'Close persona test',exact:true}).click();await openModels(page);await config.getByRole('button',{name:'Save AI reply settings',exact:true}).click();await page.getByRole('button',{name:'Test persona',exact:true}).click();await expect(chat).toContainText('Using your saved fallback, Multilingual Backup');
  await chat.getByRole('checkbox',{name:'Send the reply to the overlay and voice queue',exact:true}).check();await chat.getByRole('button',{name:'Send reply to live queue',exact:true}).click();
  const reply=chat.locator('.live-chat-bubble.is-ai');await expect(reply).toContainText('Held for human review');await expect(reply).toContainText('Queue: held');await expect(reply).toContainText('Multilingual Backup');await expect(reply).toContainText('Reply fallback');await expect(reply).toContainText('Reply generated in 2.7 s');await expect(reply).toContainText('Review took 0.6 s');
  expect(heart.requests.find(item=>item.path==='/api/chat/reply')?.body).toMatchObject({language:'pl',speak:true,persona_id:'language-host'});expect(heart.items.at(-1)).toMatchObject({status:'held',kind:'reply',amount:0});
  await page.getByRole('button',{name:'Close persona test',exact:true}).click();await page.getByRole('tab',{name:'Review queue',exact:true}).click();await expect(page.getByRole('article',{name:'Alert from Language host (AI)',exact:true})).toContainText('Human review is required.');
});

test('preserves a manual model and fuller replies, blocks incompatible language choices, and retains a failed save draft',async({page})=>{
  const heart=await mockLanguageChat(page);Object.assign(heart.chatSettings,{model_selection:'manual',model_id:'english-small',reply_mode:'quality'});heart.models.find(item=>item.id==='polish-small')!.status='ready';await page.goto('/streamer/?tab=chat');
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});await page.getByRole('button',{name:'Test persona',exact:true}).click();await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Keep this language draft safe.');await page.getByRole('button',{name:'Close persona test',exact:true}).click();const config=await openModels(page);
  await expect(config.getByRole('combobox',{name:'Reply style',exact:true})).toHaveValue('quality');await config.getByRole('combobox',{name:'Reply language',exact:true}).selectOption('pl');await expect(config.getByRole('alert')).toContainText('Your previous choice is retained');await expect(config.getByRole('button',{name:'Save AI reply settings',exact:true})).toBeDisabled();expect(heart.chatSettings.model_id).toBe('english-small');
  const polish=config.getByRole('article',{name:'Chat model Polish Small',exact:true});await polish.getByRole('button',{name:'Select model',exact:true}).click();await config.getByRole('combobox',{name:'Reply style',exact:true}).selectOption('fast');await expect(polish.getByRole('button',{name:'Select model',exact:true})).toHaveAttribute('aria-pressed','true');
  heart.languageControl.saveError='Local chat is busy. Wait for its current response.';await config.getByRole('button',{name:'Save AI reply settings',exact:true}).click();await expect(config.getByRole('alert')).toContainText('Local chat is busy');expect(heart.chatSettings.model_id).toBe('english-small');await expect(config.getByRole('combobox',{name:'Reply style',exact:true})).toHaveValue('fast');
  heart.languageControl.saveError='';await config.getByRole('button',{name:'Save AI reply settings',exact:true}).click();await expect.poll(()=>heart.chatSettings).toMatchObject({model_selection:'manual',model_id:'polish-small',language:'pl',reply_mode:'fast'});await page.getByRole('button',{name:'Test persona',exact:true}).click();await expect(chat.getByRole('textbox',{name:'Message for AI persona',exact:true})).toHaveValue('Keep this language draft safe.');await expect(chat.getByRole('button',{name:'Generate AI reply',exact:true})).toBeEnabled();
});

test('migrates an unfinished legacy draft without replacing its explicit model or fuller-answer choice',async({page})=>{
  const heart=await mockLanguageChat(page);
  await page.addInitScript(({key})=>{if(!sessionStorage.getItem(key))sessionStorage.setItem(key,JSON.stringify({version:1,name:'Unfinished host',personaLanguage:'en',editorId:'',answers:{q1:'Keep a calm tone.'},step:0,input:'An unfinished question.',speak:false,voice:'',settings:{enabled:true,model_id:'multi',persona_id:'language-host',language:'en',temperature:.7,max_tokens:128}}));},{key:`mymio:live:chat-draft:v1:${HEART}`});
  await page.goto('/streamer/?tab=chat');const config=await openModels(page);
  await expect(config.getByRole('combobox',{name:'Model selection',exact:true})).toHaveValue('manual');await expect(config.getByRole('combobox',{name:'Reply style',exact:true})).toHaveValue('quality');await expect(config.getByRole('article',{name:'Chat model Multilingual Backup',exact:true}).getByRole('button',{name:'Select model',exact:true})).toHaveAttribute('aria-pressed','true');await config.getByRole('combobox',{name:'Reply style',exact:true}).selectOption('fast');await closeChatDialog(page);
  await openPersona(page);await expect(page.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue('Keep a calm tone.');await closeChatDialog(page);
  await page.getByRole('tab',{name:'Review queue',exact:true}).click();await expect(page.getByRole('region',{name:'Alert review queue',exact:true})).toBeVisible();await page.getByRole('tab',{name:'Chat persona',exact:true}).click();await openModels(page);await expect(config.getByRole('combobox',{name:'Reply style',exact:true})).toHaveValue('fast');
  await page.reload();await openModels(page);await expect(config.getByRole('combobox',{name:'Model selection',exact:true})).toHaveValue('manual');await expect(config.getByRole('combobox',{name:'Reply style',exact:true})).toHaveValue('fast');await closeChatDialog(page);await page.getByRole('button',{name:'Test persona',exact:true}).click();await expect(page.getByRole('textbox',{name:'Message for AI persona',exact:true})).toHaveValue('An unfinished question.');
  expect(heart.requests.filter(item=>item.path==='/api/chat/settings')).toHaveLength(0);expect(heart.chatSettings).toMatchObject({model_selection:'per_language',reply_mode:'fast'});
});

test('pauses replies during voice training and recovers on focus without replacing pending persona or reply changes',async({page})=>{
  const heart=await mockLanguageChat(page);Object.assign(heart.runtime,{available:false,message:'Voice training is running. Local chat will be available when training finishes.'});heart.personas[0].language='pl';await page.goto('/streamer/?tab=chat');
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});await page.getByRole('button',{name:'Test persona',exact:true}).click();await expect(chat).toContainText('Voice training is running.');await expect(chat).toContainText('Saved reply setup: English');await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Keep this question while training finishes.');await expect(chat.getByRole('button',{name:'Generate AI reply',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Close persona test',exact:true}).click();const setup=await openPersona(page);await setup.getByLabel('Persona name',{exact:true}).fill('Pending host');await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Keep this unfinished preference.');await closeChatDialog(page);const config=await openModels(page);await config.getByRole('combobox',{name:'Reply style',exact:true}).selectOption('quality');await closeChatDialog(page);
  Object.assign(heart.runtime,{available:true,message:null});const statusRead=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/chat/status'&&response.request().method()==='GET');await page.evaluate(()=>window.dispatchEvent(new Event('focus')));expect(await (await statusRead).json()).toMatchObject({available:true});await page.getByRole('button',{name:'Test persona',exact:true}).click();await expect(chat).not.toContainText('Voice training is running.');await expect(chat.getByRole('textbox',{name:'Message for AI persona',exact:true})).toHaveValue('Keep this question while training finishes.');
  await page.getByRole('button',{name:'Close persona test',exact:true}).click();await openPersona(page);await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue('Keep this unfinished preference.');await closeChatDialog(page);await openModels(page);await expect(config.getByRole('combobox',{name:'Reply style',exact:true})).toHaveValue('quality');await config.getByRole('button',{name:'Save AI reply settings',exact:true}).click();await page.getByRole('button',{name:'Test persona',exact:true}).click();await expect(chat.getByRole('button',{name:'Generate AI reply',exact:true})).toBeEnabled();expect(heart.requests.filter(item=>item.path==='/api/chat/reply')).toHaveLength(0);
});
