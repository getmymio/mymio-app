import {test,expect} from '@playwright/test';
import {mockHeart} from './heart-fixture';

test('desktop navigation separates daily work from voice tools and keeps voices first',async({page})=>{
  await mockHeart(page);await page.goto('/voices/');
  const nav=page.getByRole('navigation',{name:'Main navigation',exact:true});
  const work=nav.getByRole('group',{name:'YOUR WORKSPACE',exact:true}),tools=nav.getByRole('group',{name:'VOICE TOOLS',exact:true});
  await expect(work.getByRole('link').first()).toHaveAttribute('href','/voices/');
  await expect(work.getByRole('link',{name:'Speech sandbox',exact:true})).toBeVisible();
  await expect(tools.getByRole('link',{name:'Voice models & training',exact:true})).toHaveAttribute('href','/models/');
  await expect(tools.getByRole('link',{name:'Fine-tuning',exact:true})).toHaveCount(0);
  await expect(page.getByRole('navigation',{name:'Mobile navigation',exact:true})).toBeHidden();
});

for(const width of [320,390])test(`mobile navigation keeps tools in More and preserves a voice draft at ${width}px`,async({page})=>{
  const heart=await mockHeart(page);await page.setViewportSize({width,height:844});await page.goto('/voices/?section=create');
  const name=page.getByRole('textbox',{name:'Voice name',exact:true});await name.fill('Keep my navigation draft');
  const mobile=page.getByRole('navigation',{name:'Mobile navigation',exact:true});
  await expect(page.locator('.sidebar')).toBeHidden();
  await expect(mobile.getByRole('link',{name:'Speech models',exact:true})).toHaveCount(0);
  const more=mobile.getByRole('button',{name:'More tools and settings',exact:true});await more.click();
  const dialog=page.getByRole('dialog',{name:'More tools & settings',exact:true});await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('link',{name:'Voice models & training',exact:true})).toBeVisible();
  await expect(dialog.getByRole('link',{name:/Fine-tuning/})).toHaveCount(0);
  await expect(dialog.getByRole('link',{name:/Settings/})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.keyboard.press('Escape');await expect(dialog).toBeHidden();await expect(more).toBeFocused();
  await expect(name).toHaveValue('Keep my navigation draft');expect(heart.requests).toEqual([]);
});

test('mobile More respects Simple view and can open help without leaving a form',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});await page.setViewportSize({width:390,height:844});await page.goto('/voices/?section=create');
  await page.getByRole('textbox',{name:'Voice name',exact:true}).fill('My unsaved voice');
  await page.getByRole('button',{name:'More tools and settings',exact:true}).click();
  const more=page.getByRole('dialog',{name:'More tools & settings',exact:true});
  await expect(more.getByRole('link',{name:/Fine-tuning/})).toHaveCount(0);
  await more.getByRole('button',{name:'Help and getting started',exact:true}).click();
  await expect(more).toBeHidden();await expect(page.getByRole('dialog',{name:'Getting started',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Close help',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('My unsaved voice');
  expect(await page.evaluate(()=>document.body.style.overflow)).not.toBe('hidden');
});

test('resizing closes More and returns access to desktop navigation',async({page})=>{
  await mockHeart(page);await page.setViewportSize({width:390,height:844});await page.goto('/settings/');
  await page.getByRole('button',{name:'More tools and settings',exact:true}).click();
  await page.setViewportSize({width:1280,height:900});
  await expect(page.getByRole('dialog',{name:'More tools & settings',exact:true})).toBeHidden();
  await expect(page.getByRole('navigation',{name:'Main navigation',exact:true})).toBeVisible();
  await expect(page.locator('.sidebar .nav-item[aria-current="page"]')).toBeFocused();
  expect(await page.evaluate(()=>document.body.style.overflow)).not.toBe('hidden');
});
