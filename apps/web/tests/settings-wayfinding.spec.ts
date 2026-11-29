import {test,expect} from '@playwright/test';
import {mockHeart} from './heart-fixture';

test('shows one Settings category while preserving unsaved drafts and browser history',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto('/settings/#model-memory');
  const navigation=page.getByRole('navigation',{name:'Settings sections',exact:true});
  const memory=page.getByRole('region',{name:'Model memory and speed',exact:true});
  await expect(memory).toBeVisible();
  await expect(page.locator('#workspace-status')).toBeHidden();
  await memory.getByRole('combobox',{name:'Speech model memory',exact:true}).selectOption('hot');
  await navigation.getByRole('link',{name:'Speech defaults',exact:true}).click();
  await page.locator('a[href="#expression-private-preview"]:visible').first().click();
  const preview=page.getByRole('region',{name:'Private speaking style preview',exact:true});
  await expect(preview.getByRole('textbox',{name:'Delivery preview message',exact:true})).toBeEnabled();
  await preview.getByRole('textbox',{name:'Delivery preview message',exact:true}).fill('Cześć! Jak się masz?');
  await expect(memory).toBeHidden();
  await navigation.getByRole('link',{name:'Performance',exact:true}).click();
  await page.getByRole('navigation',{name:'Performance controls',exact:true}).getByRole('link',{name:'Memory',exact:true}).click();
  await expect(memory.getByRole('combobox',{name:'Speech model memory',exact:true})).toHaveValue('hot');
  await expect(memory.getByRole('button',{name:'Save model memory',exact:true})).toBeEnabled();
  await page.goBack();
  await page.goBack();
  await expect(navigation.getByRole('link',{name:'Speech defaults',exact:true})).toHaveAttribute('aria-current','location');
  await expect(preview.getByRole('textbox',{name:'Delivery preview message',exact:true})).toHaveValue('Cześć! Jak się masz?');
  await expect(memory).toBeHidden();
  expect(heart.requests).toEqual([]);
});

test('opens nested private-preview deep links and keeps Settings navigation usable on a narrow screen',async({page})=>{
  const heart=await mockHeart(page);
  await page.setViewportSize({width:320,height:900});
  await page.goto('/settings/#expression-private-preview');
  const navigation=page.getByRole('navigation',{name:'Settings sections',exact:true});
  const preview=page.getByRole('region',{name:'Private speaking style preview',exact:true});
  await expect(preview).toBeVisible();
  await expect(navigation.getByRole('link',{name:'Speech defaults',exact:true})).toHaveAttribute('aria-current','location');
  await navigation.getByRole('link',{name:'Data & privacy',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Your local data',exact:true})).toBeVisible();
  await expect(preview).toBeHidden();
  await page.goBack();
  await expect(preview).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  expect(heart.requests).toEqual([]);
});

test('explains that ordinary voice cloning does not require model training',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto('/training/');
  await expect(page.getByRole('heading',{name:'Fine-tuning',exact:true})).toBeVisible();
  const purpose=page.locator('.training-purpose-help');
  await purpose.locator('summary').click();
  await expect(purpose).toContainText('without training a model');
  await purpose.getByRole('link',{name:'Create a voice profile',exact:true}).click();
  await expect(page).toHaveURL(/\/voices\/$/);
  await expect(page.getByRole('heading',{name:'My voices.',exact:true})).toBeVisible();
  expect(heart.requests).toEqual([]);
});
