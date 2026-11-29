import {test,expect,type Page} from '@playwright/test';
import {mockHeart} from './heart-fixture';

async function receiveSimpleView(page:Page){
  await page.evaluate(()=>{
    const key='mymio-interface-mode';localStorage.setItem(key,'simple');
    window.dispatchEvent(new StorageEvent('storage',{key,oldValue:'advanced',newValue:'simple',storageArea:localStorage}));
  });
}

test('More keeps keyboard focus when the interface view changes',async({page})=>{
  const heart=await mockHeart(page);await page.setViewportSize({width:390,height:844});await page.goto('/voices/');
  await page.getByRole('button',{name:'More tools and settings',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'More tools & settings',exact:true});
  const models=dialog.getByRole('link',{name:'Voice models & training',exact:true});await models.focus();await expect(models).toBeFocused();
  await receiveSimpleView(page);
  await expect(models).toBeFocused();
  await page.keyboard.press('Tab');await expect(dialog.getByRole('link',{name:'Observability',exact:true})).toBeFocused();
  expect(heart.requests).toEqual([]);
});

test('Help keeps keyboard focus when another tab removes its Advanced link',async({page})=>{
  const heart=await mockHeart(page);await page.setViewportSize({width:390,height:844});await page.goto('/voices/');
  if(await page.getByRole('button',{name:'More tools and settings',exact:true}).isVisible())await page.getByRole('button',{name:'More tools and settings',exact:true}).click();await page.getByRole('button',{name:'Help and getting started',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Getting started',exact:true});
  const training=dialog.getByRole('link',{name:'Fine-tuning',exact:true});await training.focus();await expect(training).toBeFocused();
  await receiveSimpleView(page);
  await expect(training).toHaveCount(0);await expect(dialog.getByRole('button',{name:'Close help',exact:true})).toBeFocused();
  expect(heart.requests).toEqual([]);
});

test('Help returns focus to visible desktop navigation after its mobile trigger disappears',async({page})=>{
  await mockHeart(page);await page.setViewportSize({width:390,height:844});await page.goto('/voices/');
  if(await page.getByRole('button',{name:'More tools and settings',exact:true}).isVisible())await page.getByRole('button',{name:'More tools and settings',exact:true}).click();await page.getByRole('button',{name:'Help and getting started',exact:true}).click();
  await page.setViewportSize({width:1280,height:900});
  await page.getByRole('button',{name:'Close help',exact:true}).click();
  await expect(page.locator('.desktop-workspace-navigation [aria-current="page"]')).toBeFocused();
  expect(await page.evaluate(()=>document.body.style.overflow)).not.toBe('hidden');
});

test('Help returns focus to visible mobile navigation after its desktop trigger disappears',async({page})=>{
  await mockHeart(page);await page.setViewportSize({width:1280,height:900});await page.goto('/voices/');
  if(await page.getByRole('button',{name:'More tools and settings',exact:true}).isVisible())await page.getByRole('button',{name:'More tools and settings',exact:true}).click();await page.getByRole('button',{name:'Help and getting started',exact:true}).click();
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'Close help',exact:true}).click();
  await expect(page.locator('.mobile-primary-navigation [aria-current="page"]')).toBeFocused();
  expect(await page.evaluate(()=>document.body.style.overflow)).not.toBe('hidden');
});
