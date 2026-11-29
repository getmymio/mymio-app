import {test,expect} from '@playwright/test';
import {mockLanguageChat} from './live-language-fixture';
import {mockLiveExtras} from './live-extras-fixture';
import {openModels,openPersona,closeChatDialog} from './chat-dialog-helpers';

test('shows setup in dialogs and downloads only the explicitly selected model',async({page})=>{
  const heart=await mockLanguageChat(page);heart.models.find(model=>model.id==='english-only')!.status='available';await page.goto('/streamer/?tab=chat');
  await expect(page.getByRole('dialog')).toHaveCount(0);await expect(page.getByRole('region',{name:'Chat companion setup',exact:true})).toContainText('Language host');await expect(page.getByRole('article',{name:'Chat model English Only',exact:true})).toHaveCount(0);
  const config=await openModels(page),dialog=page.getByRole('dialog',{name:'Choose your reply model',exact:true});await expect(config.getByRole('button',{name:'Download selected model',exact:true})).toHaveCount(0);
  const desktop=await dialog.boundingBox(),viewport=page.viewportSize()!;expect(desktop).not.toBeNull();expect(Math.abs(desktop!.x+desktop!.width/2-viewport.width/2)).toBeLessThan(2);expect(Math.abs(desktop!.y+desktop!.height/2-viewport.height/2)).toBeLessThan(2);
  await config.getByRole('article',{name:'Chat model English Only',exact:true}).getByRole('button',{name:'Select model',exact:true}).click();
  const selectedSummary=await config.locator('.live-chat-selected-download').evaluate(element=>({top:element.getBoundingClientRect().top,headerBottom:element.closest('dialog')!.querySelector('.live-chat-dialog-heading')!.getBoundingClientRect().bottom}));expect(selectedSummary.top).toBeGreaterThanOrEqual(selectedSummary.headerBottom+10);
  const download=config.getByRole('button',{name:'Download selected model',exact:true});await expect(download).toHaveCount(1);await expect(download).toBeFocused();await expect(download).toBeInViewport();const downloadPosition=await download.evaluate(button=>{const modal=button.closest('dialog')!,heading=modal.querySelector('.live-chat-dialog-heading')!,box=button.getBoundingClientRect();return{top:box.top,bottom:box.bottom,headingBottom:heading.getBoundingClientRect().bottom,dialogBottom:modal.getBoundingClientRect().bottom};});expect(downloadPosition.top).toBeGreaterThanOrEqual(downloadPosition.headingBottom+10);expect(downloadPosition.bottom).toBeLessThanOrEqual(downloadPosition.dialogBottom);await expect(config).toContainText('Selected download: English Only');expect(heart.requests.filter(item=>item.path.endsWith('/download'))).toHaveLength(0);
  await download.click();await expect.poll(()=>heart.jobs.length).toBe(1);expect(heart.jobs[0].kind).toBe('chat:model:english-only');expect(heart.requests.filter(item=>item.path.endsWith('/download')).map(item=>item.path)).toEqual(['/api/chat/models/english-only/download']);await expect(download).toBeDisabled();await expect(config.getByRole('progressbar',{name:'Selected model download progress',exact:true})).toBeVisible();
});

test('traps focus, restores focus on Escape and keeps the model draft until an acknowledged save',async({page})=>{
  const heart=await mockLanguageChat(page);await page.goto('/streamer/?tab=chat');const config=await openModels(page),dialog=page.getByRole('dialog',{name:'Choose your reply model',exact:true});
  await expect(dialog.getByRole('heading',{name:'Choose your reply model',exact:true})).toBeFocused();await config.getByRole('combobox',{name:'Reply language',exact:true}).selectOption('pl');await config.getByRole('article',{name:'Chat model Multilingual Backup',exact:true}).getByRole('button',{name:'Select model',exact:true}).click();
  await expect(config.getByRole('button',{name:'Save AI reply settings',exact:true})).toBeFocused();await expect(config.getByRole('button',{name:'Save AI reply settings',exact:true})).toBeInViewport();
  await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(page.getByRole('button',{name:'Choose model',exact:true})).toBeFocused();await expect(page.getByRole('region',{name:'Chat companion setup',exact:true})).toContainText('unapplied model settings');expect(heart.chatSettings.language).toBe('en');
  await openModels(page);await expect(config.getByRole('combobox',{name:'Reply language',exact:true})).toHaveValue('pl');await config.getByRole('button',{name:'Save AI reply settings',exact:true}).click();await expect(dialog).toHaveCount(0);await expect.poll(()=>heart.chatSettings).toMatchObject({language:'pl',model_by_language:{pl:'multi'}});await expect(page.getByRole('region',{name:'Chat companion setup',exact:true})).not.toContainText('unapplied model settings');expect(heart.requests.filter(item=>item.path.endsWith('/download'))).toHaveLength(0);
});

test('keeps persona answers after closing and reloading and contains keyboard focus at mobile width',async({page})=>{
  await mockLiveExtras(page);await page.setViewportSize({width:320,height:844});await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),dialog=page.getByRole('dialog',{name:'Shape your AI persona',exact:true});
  const mobile=await dialog.boundingBox();expect(mobile).not.toBeNull();expect(Math.abs(mobile!.x+mobile!.width/2-160)).toBeLessThan(2);expect(Math.abs(mobile!.y+mobile!.height/2-422)).toBeLessThan(2);
  await setup.getByLabel('Persona name',{exact:true}).fill('Draft friend');await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Calm and warm.');
  const first=dialog.locator('header button').first(),last=setup.getByRole('button',{name:'Save AI persona',exact:true});
  await last.focus();await page.keyboard.press('Tab');await expect(first).toBeFocused();await page.keyboard.press('Shift+Tab');await expect(last).toBeFocused();
  expect(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(page.getByRole('button',{name:'Continue persona',exact:true})).toBeFocused();
  await page.reload();await openPersona(page);await expect(setup.getByLabel('Persona name',{exact:true})).toHaveValue('Draft friend');await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue('Calm and warm.');
});

test('persists the companion switch only after acknowledgement and preserves other model drafts',async({page})=>{
  const heart=await mockLanguageChat(page);await page.goto('/streamer/?tab=chat');const toggle=page.getByRole('switch',{name:'AI companion',exact:true});await expect(toggle).toHaveAttribute('aria-checked','true');
  heart.languageControl.saveError='The setting could not be saved.';await toggle.click();await expect(page.getByRole('region',{name:'Local AI replies',exact:true}).getByRole('alert')).toContainText('could not be saved');await expect(toggle).toHaveAttribute('aria-checked','true');expect(heart.chatSettings.enabled).toBe(true);
  heart.languageControl.saveError='';await toggle.click();await expect(toggle).toHaveAttribute('aria-checked','false');expect(heart.chatSettings.enabled).toBe(false);
  const config=await openModels(page);await config.getByRole('combobox',{name:'Reply style',exact:true}).selectOption('quality');await closeChatDialog(page);await toggle.click();await expect(toggle).toHaveAttribute('aria-checked','true');expect(heart.chatSettings.reply_mode).toBe('fast');await openModels(page);await expect(config.getByRole('combobox',{name:'Reply style',exact:true})).toHaveValue('quality');await closeChatDialog(page);
  await page.reload();await expect(toggle).toHaveAttribute('aria-checked','true');await expect(page.getByRole('region',{name:'Chat companion setup',exact:true})).toContainText('unapplied model settings');
});

test('matches only leading bracket actions and sends explicit action choices without downloading models',async({page})=>{
  const heart=await mockLanguageChat(page);await page.goto('/streamer/?tab=chat');await page.getByRole('button',{name:'Test persona',exact:true}).click();const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Hello [b] good luck for my exam');await expect(chat).not.toContainText('Matched Bless');await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('  [b] good luck for my exam');await expect(chat).toContainText('Matched Bless');await chat.getByRole('combobox',{name:'Reply action',exact:true}).selectOption('question');await chat.getByRole('button',{name:'Generate AI reply',exact:true}).click();expect(heart.requests.find(item=>item.path==='/api/chat/reply')?.body).toMatchObject({action_id:'question',message:'  [b] good luck for my exam'});expect(heart.requests.filter(item=>item.path.endsWith('/download'))).toHaveLength(0);
});
