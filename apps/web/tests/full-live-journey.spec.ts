import {test,expect} from '@playwright/test';
import {mockLanguageChat} from './live-language-fixture';
import {openModels} from './chat-dialog-helpers';

for(const width of [1440,390]){
  test(`puts the private reply test before advanced action configuration at ${width}px`,async({page})=>{
    const heart=await mockLanguageChat(page);
    await page.setViewportSize({width,height:1000});
    await page.goto('/streamer/?tab=chat');
    const setup=page.getByRole('region',{name:'Chat companion setup',exact:true});
    const reply=page.getByRole('region',{name:'Try your AI persona',exact:true});
    const actions=page.getByRole('region',{name:'Tag actions',exact:true});
    await expect(setup).toBeVisible();await expect(reply).not.toBeVisible();await expect(actions).not.toBeVisible();
    const testButton=page.getByRole('button',{name:'Test persona',exact:true}),actionButton=page.getByRole('button',{name:'Action tags & prompts',exact:true});
    const before=await testButton.evaluate(element=>Boolean(element.compareDocumentPosition([...document.querySelectorAll('button')].find(button=>button.textContent?.includes('Action tags & prompts'))!)&Node.DOCUMENT_POSITION_FOLLOWING));
    expect(before).toBe(true);
    await testButton.click();await expect(reply).toBeVisible();await expect(actions).not.toBeVisible();
    await expect(page.getByRole('dialog',{name:'Test your persona',exact:true}).getByRole('heading',{name:'Test your persona',exact:true})).toBeInViewport();
    await page.getByRole('button',{name:'Close persona test',exact:true}).click();await actionButton.click();
    await expect(page.getByRole('dialog',{name:'Action tags & prompts',exact:true})).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    expect(heart.requests).toHaveLength(0);
  });
}

test('keeps reply preferences and their save before optional model browsing in keyboard order',async({page})=>{
  const heart=await mockLanguageChat(page);
  await page.goto('/streamer/?tab=chat');
  const config=await openModels(page);
  const style=config.getByRole('combobox',{name:'Reply style',exact:true});
  await style.selectOption('quality');await style.focus();
  await page.keyboard.press('Tab');await expect(config.getByRole('combobox',{name:'Content rules',exact:true})).toBeFocused();
  await page.keyboard.press('Tab');await expect(config.getByRole('combobox',{name:'Fallback model',exact:true})).toBeFocused();
  await page.keyboard.press('Tab');await expect(config.getByRole('combobox',{name:'Reply persona',exact:true})).toBeFocused();
  await page.keyboard.press('Tab');const save=config.getByRole('button',{name:'Save AI reply settings',exact:true});await expect(save).toBeFocused();
  const order=await config.evaluate(element=>{
    const save=element.querySelector('button[type="submit"]')??[...element.querySelectorAll('button')].find(button=>button.textContent?.includes('Save AI reply settings'))!;
    return Boolean(save.compareDocumentPosition(element.querySelector('.live-chat-models')!)&Node.DOCUMENT_POSITION_FOLLOWING);
  });
  expect(order).toBe(true);expect(heart.chatSettings.reply_mode).toBe('fast');expect(heart.requests).toHaveLength(0);
});

test('explains that overlay preset edits still need the shared save',async({page})=>{
  const heart=await mockLanguageChat(page);
  await page.goto('/streamer/?tab=overlay');
  await page.getByText('Save or manage style presets',{exact:true}).click();
  await expect(page.getByText('Use Save changes to publish preset edits.',{exact:false})).toBeVisible();
  expect(heart.requests).toHaveLength(0);
});

test('guided connection setup routes to the existing Streamer owners',async({page})=>{
  const heart=await mockLanguageChat(page);await page.goto('/streamer/?tab=connections');
  await page.getByRole('button',{name:'Setup checklist',exact:true}).click();
  const checklist=page.getByRole('dialog',{name:'Stream setup',exact:true});
  await checklist.getByText(/Show setup steps/).click();
  for(const name of ['Open choose alert voice','Open check message rules','Open add source in obs','Open check a test alert'])await expect(checklist.getByRole('button',{name,exact:true})).toBeVisible();
  await checklist.getByRole('button',{name:'Open add source in obs',exact:true}).click();
  await expect(checklist).not.toBeVisible();await expect(page.getByRole('tab',{name:'Overlay & OBS',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('textbox',{name:'Browser source URL',exact:true})).toBeFocused();
  await page.getByRole('button',{name:'Setup checklist',exact:true}).click();
  await checklist.getByText(/Show setup steps/).click();
  await checklist.getByRole('button',{name:'Open check a test alert',exact:true}).click();
  await expect(page.locator('.sd-sandbox')).toHaveAttribute('open','');
  await expect(page.getByRole('textbox',{name:'From',exact:true})).toBeFocused();
  expect(heart.requests).toHaveLength(0);
});
