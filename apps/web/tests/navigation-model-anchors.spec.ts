import {test,expect} from '@playwright/test';
import {mockModelCatalog} from './model-hub-fixture';
import {HEART,mockHeart} from './heart-fixture';

test('a word-timing bookmark stays on its controls when the catalog loads later',async({page})=>{
  const heart=await mockModelCatalog(page);
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/catalog`,async route=>{await gate;await route.fallback();});
  await page.route(`${HEART}/api/alignment`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{installed:false,enabled:false,runtime_available:true}}));
  try{
    await page.goto('/models/#word-timing');
    await expect(page.getByText('Heart connected',{exact:true})).toBeVisible();
    release();await expect(page.getByRole('article',{name:'Weight OmniVoice',exact:true})).toBeVisible();
    await expect(page.locator('#word-timing')).toBeInViewport();
    expect(heart.downloads).toEqual([]);
  }finally{release();}
});

test('a Simple-view tool bookmark explains the mode and opens its controls after switching',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.route(`${HEART}/api/alignment`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{installed:false,enabled:false,runtime_available:true}}));
  await page.goto('/models/#word-timing');
  const notice=page.locator('.interface-advanced-notice').filter({hasText:'This tool is in Advanced view'});
  await expect(notice).toBeVisible();await expect(page.locator('#word-timing')).toBeHidden();
  await notice.getByRole('button',{name:'Switch to Advanced',exact:true}).click();
  await expect(page.locator('#word-timing')).toBeInViewport();
  await expect(page.getByRole('button',{name:'Download word timing',exact:true})).toBeVisible();
  await expect(page.locator('#word-timing').getByRole('heading',{name:'Words that follow your voice',exact:true})).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button',{name:'Download word timing',exact:true})).toBeFocused();
  expect(heart.requests).toEqual([]);
});

test('switching views does not restart a tool bookmark after the user scrolls away',async({page})=>{
  const heart=await mockModelCatalog(page);
  await page.route(`${HEART}/api/alignment`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{installed:false,enabled:false,runtime_available:true}}));
  await page.goto('/models/#word-timing');
  await expect(page.locator('#word-timing')).toBeInViewport();
  await page.keyboard.press('Control+Home');
  await expect.poll(()=>page.evaluate(()=>window.scrollY)).toBeLessThan(100);
  const views=page.getByRole('group',{name:'Interface view',exact:true});
  await views.getByRole('button',{name:'Simple',exact:true}).click();
  await views.getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(views.getByRole('button',{name:'Advanced',exact:true})).toHaveAttribute('aria-pressed','true');
  await page.waitForTimeout(100);
  expect(await page.evaluate(()=>window.scrollY)).toBeLessThan(100);
  expect(heart.downloads).toEqual([]);
});
