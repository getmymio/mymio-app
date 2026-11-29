import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockModelCatalog} from './model-hub-fixture';

test('chooses the installed media timing model without a download',async({page})=>{
  const heart=await mockHeart(page);
  let backend='whisper-tiny';
  await page.route(`${HEART}/api/alignment`,async route=>{
    if(route.request().method()==='PUT')backend=route.request().postDataJSON().backend;
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{backend,installed:true,enabled:true,runtime_available:true,media_installed:true}});
  });
  await page.goto('/models/#word-timing');
  const picker=page.getByRole('combobox',{name:'Caption model'});
  await picker.selectOption('media-base');
  await expect.poll(()=>backend).toBe('media-base');
  await page.reload();
  await expect(picker).toHaveValue('media-base');
  await expect(page.getByRole('link',{name:'Whisper Base model card'})).toBeVisible();
  expect(heart.requests.some(request=>request.path==='/api/alignment/download')).toBe(false);
});

test('unknown word-timing state offers recovery before another download',async({page})=>{
  const heart=await mockHeart(page);
  let failing=true,reads=0;
  await page.route(`${HEART}/api/alignment`,async route=>{
    reads++;
    await route.fulfill({status:failing?503:200,headers:{'Access-Control-Allow-Origin':'*'},json:failing?{detail:'Timing status unavailable'}:{installed:true,enabled:true,runtime_available:true}});
  });
  await page.goto('/models/#word-timing');
  const timing=page.locator('#word-timing');
  await expect(timing.getByRole('alert')).toContainText('Retry word-timing status');
  await expect(timing.getByRole('button',{name:'Download word timing',exact:true})).toBeDisabled();
  await expect(timing.getByRole('checkbox',{name:'Audio-based word timing',exact:true})).toBeDisabled();
  failing=false;
  await timing.getByRole('button',{name:'Retry word-timing status',exact:true}).click();
  await expect(timing.getByText('On your device',{exact:true})).toBeVisible();
  await expect(timing.getByRole('checkbox',{name:'Audio-based word timing',exact:true})).toBeChecked();
  await expect(timing.getByRole('checkbox',{name:'Audio-based word timing',exact:true})).toBeEnabled();
  await expect(timing.getByRole('heading',{name:'Words that follow your voice',exact:true})).toBeFocused();
  expect(reads).toBe(2);expect(heart.requests).toEqual([]);
});

test('pending word-timing status cannot be mistaken for a missing download',async({page})=>{
  const heart=await mockHeart(page);
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/alignment`,async route=>{
    await pending;
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{installed:false,enabled:false,runtime_available:true}});
  });
  try{
    await page.goto('/models/#word-timing');
    const timing=page.locator('#word-timing');
    await expect(timing.getByRole('status')).toContainText('Checking word-timing status');
    await expect(timing.getByRole('button',{name:'Download word timing',exact:true})).toBeDisabled();
    release();
    await expect(timing.getByRole('button',{name:'Download word timing',exact:true})).toBeEnabled();
    expect(heart.requests).toEqual([]);
  }finally{release();}
});

test('Simple view exposes a retained model search and clears only that search',async({page})=>{
  const heart=await mockModelCatalog(page);
  await page.goto('/models/');
  await page.getByRole('button',{name:/^FrenchFR/}).click();
  await page.getByRole('searchbox',{name:'Search models and repositories',exact:true}).fill('no-matching-repo');
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Simple',exact:true}).click();
  await expect(page.locator('.catalog-active-search')).toContainText('no-matching-repo');
  await expect(page.getByRole('heading',{name:'No weights match these filters',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Clear model search',exact:true}).click();
  await expect(page.locator('.catalog-result-count')).toBeFocused();
  await expect(page.getByRole('article',{name:'Weight French base weights',exact:true})).toBeVisible();
  await expect(page.getByRole('article',{name:'Weight Polish base weights',exact:true})).toHaveCount(0);
  await expect(page.getByRole('combobox',{name:'Ready models by language',exact:true})).toHaveValue('fr');
  expect(heart.downloads).toEqual([]);
});

test('Simple mobile model browsing uses a compact language choice and keeps it in Advanced',async({page})=>{
  const heart=await mockModelCatalog(page);
  await page.setViewportSize({width:390,height:844});
  await page.goto('/models/');
  const mode=page.getByRole('group',{name:'Interface view',exact:true});
  await mode.getByRole('button',{name:'Simple',exact:true}).click();
  await expect(page.getByRole('searchbox',{name:'Search languages',exact:true})).toBeHidden();
  const choice=page.getByRole('combobox',{name:'Ready models by language',exact:true});
  await choice.selectOption('pl');
  await expect(page.getByRole('article',{name:'Weight Polish base weights',exact:true})).toBeVisible();
  await expect(page.getByRole('article',{name:'Weight French base weights',exact:true})).toHaveCount(0);
  const bounds=await page.getByRole('complementary',{name:'Choose a language',exact:true}).boundingBox();
  expect(bounds!.height).toBeLessThan(280);
  await mode.getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(page.getByRole('button',{name:/^Polish\s*PL/})).toHaveAttribute('aria-pressed','true');
  expect(heart.downloads).toEqual([]);
});
