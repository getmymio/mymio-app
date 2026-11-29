import {test,expect} from '@playwright/test';
import {mockHeart} from './heart-fixture';

test('combines model tools and training in one navigation entry with Simple access',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});await page.goto('/voices/');
  const nav=page.getByRole('navigation',{name:'Main navigation'});
  await expect(nav.getByRole('link',{name:'Voice models & training'})).toBeVisible();
  await expect(nav.getByRole('link',{name:'Fine-tuning',exact:true})).toHaveCount(0);
  await nav.getByRole('link',{name:'Voice models & training'}).click();
  const tabs=page.getByRole('tablist',{name:'Voice model tools'});
  await expect(tabs.getByRole('tab',{name:'Speech models'})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('heading',{name:'Speech models',exact:true})).toBeVisible();
  await tabs.getByRole('tab',{name:'Fine-tuning'}).click();
  await expect(page.getByRole('heading',{name:'Fine-tuning',exact:true})).toBeVisible();
  await expect(page.getByText('Fine-tuning is available in Advanced view')).toBeVisible();
  await expect(page.getByRole('combobox',{name:'Training language'})).toBeHidden();
  await page.getByRole('button',{name:'Switch to Advanced'}).click();
  const language=page.getByRole('combobox',{name:'Training language'});await language.selectOption('sv');
  await tabs.getByRole('tab',{name:'Speech models'}).click();
  await tabs.getByRole('tab',{name:'Fine-tuning'}).click();await expect(language).toHaveValue('sv');
  expect(heart.requests).toEqual([]);
});

test('keeps old links, browser history and keyboard tab navigation working',async({page})=>{
  await mockHeart(page);await page.goto('/fine-tuning/');
  const tabs=page.getByRole('tablist',{name:'Voice model tools'}),training=tabs.getByRole('tab',{name:'Fine-tuning'}),models=tabs.getByRole('tab',{name:'Speech models'});
  await expect(training).toHaveAttribute('aria-selected','true');
  await training.focus();await page.keyboard.press('ArrowLeft');await expect(models).toBeFocused();
  await expect(models).toHaveAttribute('aria-selected','true');await expect(page).toHaveURL(/tab=models/);
  await page.goBack();await expect(training).toHaveAttribute('aria-selected','true');
  await page.goto('/models/#word-timing');await expect(models).toHaveAttribute('aria-selected','true');
  await page.goto('/models/?tab=training');await expect(training).toHaveAttribute('aria-selected','true');
});

test('keeps combined model tools reachable from the mobile menu',async({page})=>{
  await page.setViewportSize({width:320,height:750});await mockHeart(page,{interfaceMode:'simple'});await page.goto('/voices/');
  await page.getByRole('button',{name:'More tools and settings'}).click();
  const dialog=page.getByRole('dialog',{name:'More tools & settings'});
  await dialog.getByRole('link',{name:'Voice models & training'}).click();
  await expect(page.getByRole('tablist',{name:'Voice model tools'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
