import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

test('keeps five Settings categories and retains drafts across processor and memory panels in both views',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/settings/#processing');
  const navigation=page.getByRole('navigation',{name:'Settings sections',exact:true});
  const panels=page.getByRole('navigation',{name:'Performance controls',exact:true});
  const categories=['Status & setup','Performance','Speech defaults','Data & privacy','Logs & progress'];
  await expect(navigation.getByRole('link')).toHaveText(categories);
  await page.getByRole('combobox',{name:'Processing device',exact:true}).selectOption('cpu');
  await panels.getByRole('link',{name:'Memory',exact:true}).click();
  const memory=page.getByRole('region',{name:'Model memory and speed',exact:true});
  await memory.getByRole('combobox',{name:'Speech model memory',exact:true}).selectOption('cold');
  await navigation.getByRole('link',{name:'Speech defaults',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Speech defaults',exact:true})).toBeFocused();await expect(memory).toBeHidden();
  await navigation.getByRole('link',{name:'Performance',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Processing device',exact:true})).toHaveValue('cpu');
  await panels.getByRole('link',{name:'Memory',exact:true}).click();
  await expect(memory.getByRole('combobox',{name:'Speech model memory',exact:true})).toHaveValue('cold');
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Simple',exact:true}).click();
  await expect(navigation.getByRole('link')).toHaveText(categories);
  await expect(memory.getByRole('combobox',{name:'Speech model memory',exact:true})).toHaveValue('cold');
  await panels.getByRole('link',{name:'Processor',exact:true}).click();
  await expect(page.getByRole('checkbox',{name:'GPU acceleration',exact:true})).not.toBeChecked();
  await expect(page.getByText('Unsaved choice: CPU only',{exact:true})).toBeVisible();
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Processing device',exact:true})).toHaveValue('cpu');
  expect(heart.requests).toEqual([]);
});

test('keeps old memory and setup bookmarks in their new categories with working history',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/settings/#model-memory');
  const navigation=page.getByRole('navigation',{name:'Settings sections',exact:true});
  await expect(navigation.getByRole('link',{name:'Performance',exact:true})).toHaveAttribute('aria-current','location');
  await expect(page.locator('#model-memory')).toBeInViewport();
  await navigation.getByRole('link',{name:'Status & setup',exact:true}).click();
  await expect(page.locator('#workspace-status')).toBeVisible();await page.locator('.settings-more-controls > summary').filter({hasText:'Setup help'}).click();await expect(page.locator('#setup-help')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#model-memory$/);
  await expect(navigation.getByRole('link',{name:'Performance',exact:true})).toHaveAttribute('aria-current','location');
  await page.goto('/settings/#setup-help');
  await expect(navigation.getByRole('link',{name:'Status & setup',exact:true})).toHaveAttribute('aria-current','location');
  await expect(page.locator('#setup-help')).toBeInViewport();
  expect(heart.requests).toEqual([]);
});

test('shows a useful word-timing destination in Simple and exposes the model link in Advanced',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});await page.setViewportSize({width:320,height:900});await page.goto('/settings/#word-timing');
  const navigation=page.getByRole('navigation',{name:'Settings sections',exact:true}),timing=page.locator('#word-timing');
  await expect(navigation.getByRole('link',{name:'Speech defaults',exact:true})).toHaveAttribute('aria-current','location');
  await expect(timing).toBeVisible();await expect(timing.getByText('Word timing is an Advanced tool',{exact:true})).toBeVisible();
  await expect(timing.getByRole('link',{name:'Manage the word timing model',exact:true})).toBeHidden();
  await timing.getByRole('button',{name:'Switch to Advanced',exact:true}).click();
  await expect(timing.getByRole('link',{name:'Manage the word timing model',exact:true})).toHaveAttribute('href','/models/#word-timing');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('unknown inherited-name fragments fall back to Status without breaking Settings',async({page})=>{
  await mockHeart(page);const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto('/settings/#toString');
  await expect(page.getByRole('navigation',{name:'Settings sections',exact:true}).getByRole('link',{name:'Status & setup',exact:true})).toHaveAttribute('aria-current','location');
  await expect(page.getByRole('heading',{name:'Local engine',exact:true})).toBeVisible();
  expect(errors).toEqual([]);
});

for(const takeControl of [false,true])test(`memory bookmark leaves the processor unloaded until selected${takeControl?' and respects keyboard scrolling':''}`,async({page})=>{
  await mockHeart(page);await page.setViewportSize({width:1024,height:800});
  let release!:()=>void,requested=false;const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/settings/processing`,async route=>{requested=true;await gate;await route.fallback();});
  try{
    await page.goto('/settings/#model-memory');
    const memory=page.getByRole('region',{name:'Model memory and speed',exact:true});
    await expect(memory.getByRole('combobox',{name:'Speech model memory',exact:true})).toBeEnabled();
    expect(requested).toBe(false);
    await page.getByRole('navigation',{name:'Performance controls'}).getByRole('link',{name:'Processor',exact:true}).click();
    await expect.poll(()=>requested).toBe(true);
    if(takeControl){await page.keyboard.press('Control+Home');await expect.poll(()=>page.evaluate(()=>scrollY)).toBe(0);}
    release();await expect(page.getByRole('combobox',{name:'Processing device',exact:true})).toBeVisible();
    if(takeControl)await expect.poll(()=>page.evaluate(()=>scrollY)).toBe(0);
  }finally{release();}
});
