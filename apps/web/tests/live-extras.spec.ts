import {openModels,openPersona,closeChatDialog} from './chat-dialog-helpers';
import {test,expect} from '@playwright/test';
import {mockLiveExtras} from './live-extras-fixture';

test('saves a dedicated review model without changing the chat persona',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.goto('/streamer/?tab=queue');
  await page.getByRole('button',{name:'Queue settings',exact:true}).click();
  const modal=page.getByRole('dialog',{name:'Queue settings'});
  await modal.getByRole('combobox',{name:'Review mode',exact:true}).selectOption('llm');
  const picker=modal.getByRole('combobox',{name:/Review model/});
  await picker.selectOption('local-small');
  expect(heart.settings.review_model_id).toBeUndefined();
  await modal.getByRole('button',{name:'Save queue settings'}).click();
  await expect.poll(()=>heart.settings.review_model_id).toBe('local-small');
  expect(heart.requests.filter(row=>row.path==='/api/chat/settings')).toHaveLength(0);
});

test('keeps held alerts private, approves and rejects them, and persists shared queue timing',async({page})=>{
  const heart=await mockLiveExtras(page);await page.goto('/streamer/?tab=queue');
  const queue=page.getByRole('region',{name:'Alert review queue',exact:true});await expect(queue.getByRole('article')).toHaveCount(2);
  await expect(queue).not.toContainText('Automatic review is unavailable.');
  await queue.getByRole('button',{name:'Pause upcoming alerts',exact:true}).click();await expect(queue.getByRole('button',{name:'Resume upcoming alerts',exact:true})).toBeVisible();
  await queue.getByRole('button',{name:'Queue settings',exact:true}).click();const queueDialog=page.getByRole('dialog',{name:'Queue settings',exact:true});
  const timing=page.getByRole('region',{name:'Queue timing and review',exact:true});await timing.getByLabel('Visible duration (seconds)',{exact:true}).fill('3');await timing.getByLabel('Gap between alerts (seconds)',{exact:true}).fill('0.5');await timing.getByLabel('Maximum pending alerts',{exact:true}).fill('40');await timing.getByRole('combobox',{name:/Live caption timing/}).selectOption('fast');await timing.getByRole('button',{name:'Save queue settings',exact:true}).click();
  await expect.poll(()=>heart.requests.find(item=>item.path==='/api/live/queue/settings')?.body).toMatchObject({paused:true,display_seconds:3,cooldown_seconds:.5,max_pending:40,review_mode:'manual',caption_timing:'fast'});
  await queueDialog.getByRole('button',{name:'Close queue settings',exact:true}).click();
  await queue.getByRole('article',{name:'Alert from First viewer',exact:true}).getByRole('button',{name:'Approve alert',exact:true}).click();await expect(queue.getByRole('article')).toHaveCount(1);
  await queue.getByRole('article',{name:'Alert from Second viewer',exact:true}).getByRole('button',{name:'Reject alert',exact:true}).click();await expect(queue.getByRole('article')).toHaveCount(0);
  await queue.getByLabel('Queue view',{exact:true}).selectOption('pending');await expect(queue.getByRole('article')).toHaveCount(1);await expect(queue.getByRole('article')).toContainText('Queued');
  await queue.getByRole('button',{name:'Clear pending alerts',exact:true}).click();await queue.getByRole('button',{name:'Reject all pending alerts',exact:true}).click();await expect(queue.getByRole('article')).toHaveCount(0);
  await page.reload();await queue.getByRole('button',{name:'Queue settings',exact:true}).click();await expect(timing.getByLabel('Visible duration (seconds)',{exact:true})).toHaveValue('3');await expect(timing.getByLabel('Gap between alerts (seconds)',{exact:true})).toHaveValue('0.5');await queueDialog.getByRole('button',{name:'Close queue settings',exact:true}).click();await expect(queue.getByRole('button',{name:'Resume upcoming alerts',exact:true})).toBeVisible();
});

test('a failed approval preserves the held message and its review controls',async({page})=>{
  const heart=await mockLiveExtras(page);heart.control.approveError='The review could not be saved. Please retry.';await page.goto('/streamer/?tab=queue');
  const queue=page.getByRole('region',{name:'Alert review queue',exact:true}),item=queue.getByRole('article',{name:'Alert from First viewer',exact:true});await item.getByRole('button',{name:'Approve alert',exact:true}).click();await expect(queue.getByRole('alert')).toContainText('review could not be saved');await expect(item).toContainText('Private message from First viewer.');await expect(item.getByRole('button',{name:'Approve alert',exact:true})).toBeEnabled();
  heart.control.approveError='';await item.getByRole('button',{name:'Approve alert',exact:true}).click();await expect(item).toHaveCount(0);
});

test('restores a twenty-question persona draft, saves it, and sends an explicit AI reply through review',async({page})=>{
  const heart=await mockLiveExtras(page);await page.goto('/streamer/?tab=chat');await openPersona(page);
  const setup=page.getByRole('region',{name:'Twenty-question persona setup',exact:true});await expect(setup.getByRole('progressbar',{name:'Persona questions answered',exact:true})).toHaveAttribute('max','20');
  await setup.getByLabel('Persona name',{exact:true}).fill('Kind co-host');await setup.getByRole('combobox',{name:'Persona language',exact:true}).selectOption('pl');
  for(let index=1;index<=4;index++)await setup.getByRole('textbox',{name:`Persona question ${index}`,exact:true}).fill(`Preference ${index}: be warm, specific and honest.`);
  await setup.getByRole('button',{name:'Next questions',exact:true}).click();await expect(setup.getByRole('textbox',{name:'Persona question 5',exact:true})).toBeFocused();await expect(setup.getByRole('textbox',{name:'Persona question 5',exact:true})).toBeInViewport();await setup.getByRole('textbox',{name:'Persona question 5',exact:true}).fill('Keep replies respectful and concise.');
  await closeChatDialog(page);await page.getByRole('tab',{name:'Review queue',exact:true}).click();await expect(page.getByRole('region',{name:'Alert review queue',exact:true})).toBeVisible();await page.getByRole('tab',{name:'Chat persona',exact:true}).click();await openPersona(page);await expect(setup.getByRole('textbox',{name:'Persona question 5',exact:true})).toHaveValue('Keep replies respectful and concise.');await page.reload();await openPersona(page);await expect(setup.getByRole('textbox',{name:'Persona question 5',exact:true})).toHaveValue('Keep replies respectful and concise.');
  for(let group=1;group<5;group++){for(let index=group*4+1;index<=group*4+4;index++)await setup.getByRole('textbox',{name:`Persona question ${index}`,exact:true}).fill(`Preference ${index}: welcome people without pretending to be a real person.`);if(group<4)await setup.getByRole('button',{name:'Next questions',exact:true}).click();}
  await setup.getByRole('button',{name:'Save AI persona',exact:true}).click();await expect.poll(()=>heart.personas.length).toBe(1);expect(Object.keys(heart.personas[0].answers)).toHaveLength(20);expect(heart.personas[0].language).toBe('pl');
  await expect(page.getByRole('dialog',{name:'Shape your AI persona',exact:true})).toHaveCount(0);await page.getByRole('switch',{name:'AI companion',exact:true}).click();await expect.poll(()=>heart.chatSettings.enabled).toBe(true);
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('How should we welcome a new viewer?');await chat.getByRole('checkbox',{name:'Send the reply to the overlay and voice queue',exact:true}).check();await chat.getByRole('combobox',{name:'Reply voice',exact:true}).selectOption('voice-live');await chat.getByRole('button',{name:'Send reply to live queue',exact:true}).click();await expect(chat.locator('.live-chat-bubble.is-ai')).toContainText('AI REPLY');await expect(chat.locator('.live-chat-bubble.is-ai')).toContainText('Held for human review');
  expect(heart.requests.find(item=>item.path==='/api/chat/reply')?.body).toMatchObject({persona_id:'persona-1',language:'pl',speak:true,profile_id:'voice-live'});
  heart.control.replyError='The local model is busy. Try again shortly.';await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Preserve this unfinished message.');await chat.getByRole('button',{name:'Generate AI reply',exact:true}).click();await expect(chat.getByRole('alert')).toContainText('local model is busy');await expect(chat.getByRole('textbox',{name:'Message for AI persona',exact:true})).toHaveValue('Preserve this unfinished message.');
  await page.getByRole('button',{name:'Close persona test',exact:true}).click();await page.getByRole('tab',{name:'Review queue',exact:true}).click();await expect(page.getByRole('article',{name:'Alert from Kind co-host',exact:true})).toContainText('AI reply waiting for human review.');
});

test('reflects real runtime and model installation job states without enabling unavailable replies',async({page})=>{
  const heart=await mockLiveExtras(page);heart.runtime.runtime_available=false;heart.runtime.message='Install the local engine before inference.';heart.models[0].status='available';await page.goto('/streamer/?tab=chat');
  const status=page.getByRole('region',{name:'Local AI replies',exact:true});await expect(status).toContainText('Install the local engine before inference.');await status.getByRole('button',{name:'Install local chat engine',exact:true}).click();await expect.poll(()=>heart.jobs.length).toBe(1);await expect(status.getByRole('progressbar',{name:'Local AI task progress',exact:true})).not.toHaveAttribute('value');
  Object.assign(heart.jobs[0],{progress:42,message:'Installing the verified local chat runtime.'});await expect(status.getByRole('progressbar',{name:'Local AI task progress',exact:true})).toHaveAttribute('value','42');Object.assign(heart.jobs[0],{status:'complete',progress:100});heart.runtime.runtime_available=true;await expect(status.getByRole('button',{name:'Install local chat engine',exact:true})).toHaveCount(0);
  await openModels(page);const model=page.getByRole('article',{name:'Chat model Local Small',exact:true});await page.getByRole('button',{name:'Download selected model',exact:true}).click();await expect.poll(()=>heart.jobs.length).toBe(2);heart.models[0].status='ready';Object.assign(heart.jobs[1],{status:'complete',progress:100});await expect(model).toContainText('Downloaded');await closeChatDialog(page);await page.getByRole('button',{name:'Test persona',exact:true}).click();await expect(page.getByRole('button',{name:'Generate AI reply',exact:true})).toBeDisabled();
});
