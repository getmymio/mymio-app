import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockModelCatalog} from './model-hub-fixture';
import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';

const screenshots=resolve(__dirname,'../../../.runtime/verification/ui-declutter-2026-11-15');
mkdirSync(screenshots,{recursive:true});

test('performance shows one focused panel and preserves pending settings between sections',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/settings/#processing');
  const performance=page.getByRole('navigation',{name:'Performance controls',exact:true});
  await expect(page.getByRole('combobox',{name:'Processing device',exact:true})).toBeVisible();
  const memory=page.getByRole('region',{name:'Model memory and speed',exact:true});
  await expect(memory).not.toBeVisible();
  await page.getByRole('combobox',{name:'Processing device',exact:true}).selectOption('cpu');
  await performance.getByRole('link',{name:'Memory',exact:true}).click();
  await expect(performance.getByRole('link',{name:'Memory',exact:true})).toHaveAttribute('aria-current','location');
  await expect(page.getByRole('combobox',{name:'Processing device',exact:true})).not.toBeVisible();
  await memory.getByRole('combobox',{name:'Speech model memory',exact:true}).selectOption('cold');
  await page.getByRole('navigation',{name:'Settings sections',exact:true}).getByRole('link',{name:'Data & privacy',exact:true}).click();
  await expect(memory).not.toBeVisible();
  await page.getByRole('navigation',{name:'Settings sections',exact:true}).getByRole('link',{name:'Performance',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Processing device',exact:true})).toHaveValue('cpu');
  await performance.getByRole('link',{name:'Memory',exact:true}).click();
  await expect(memory.getByRole('combobox',{name:'Speech model memory',exact:true})).toHaveValue('cold');
  await page.screenshot({path:resolve(screenshots,'settings-memory-desktop.png')});
  await expect(page.locator('.settings-save-guidance')).toHaveCount(0);
  expect(heart.requests).toEqual([]);
});

test('performance bookmarks and browser history reveal the right panel without resetting drafts',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/settings/#model-memory');
  const memory=page.getByRole('region',{name:'Model memory and speed',exact:true});
  await expect(memory).toBeVisible();
  await expect(page.getByRole('combobox',{name:'Processing device',exact:true})).not.toBeVisible();
  await memory.getByRole('combobox',{name:'Speech model memory',exact:true}).selectOption('cold');
  await page.getByRole('navigation',{name:'Performance controls',exact:true}).getByRole('link',{name:'Processor',exact:true}).click();
  await page.goBack();
  await expect(memory.getByRole('combobox',{name:'Speech model memory',exact:true})).toHaveValue('cold');
  expect(heart.requests).toEqual([]);
});

test('models show compact results and inspect full requirements in a modal before downloading',async({page})=>{
  const heart=await mockModelCatalog(page);await page.goto('/models/?language=French');
  const weight=page.getByRole('article',{name:'Weight French base weights',exact:true});
  await expect(weight).toBeVisible();
  await expect(weight).not.toContainText('french_base.safetensors');
  await page.screenshot({path:resolve(screenshots,'models-results-desktop.png')});
  await weight.getByRole('button',{name:'Model details',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Model details · French base weights',exact:true});
  await expect(dialog).toContainText('french_base.safetensors');
  await expect(dialog).toContainText('CC-BY-4.0');
  await page.screenshot({path:resolve(screenshots,'model-details-desktop.png')});
  await dialog.getByText('Required files and compatibility',{exact:true}).click();
  await expect(dialog.locator('dd')).toContainText(['OmniVoice','tokenizer.json','audio_tokenizer/','config.json']);
  expect(heart.downloads).toEqual([]);expect(heart.verifications).toEqual([]);
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();
  await weight.getByRole('button',{name:'Download model',exact:true}).click();
  await expect.poll(()=>heart.downloads).toEqual(['french-base']);
});

test('language browsing and catalog inspection stay separate from model results without automatic checks',async({page})=>{
  const heart=await mockModelCatalog(page);await page.goto('/models/');
  await expect(page.getByRole('searchbox',{name:'Search languages',exact:true})).not.toBeVisible();
  await page.getByRole('button',{name:'Browse languages',exact:true}).click();
  const languages=page.getByRole('dialog',{name:'Browse languages',exact:true});
  await languages.getByRole('searchbox',{name:'Search languages',exact:true}).fill('jap');
  await languages.getByRole('button',{name:/^Japanese/}).click();
  await expect(languages).not.toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(1);
  await page.getByRole('button',{name:'Catalog tools',exact:true}).click();
  const tools=page.getByRole('dialog',{name:'Catalog tools',exact:true});
  await expect(tools.getByRole('button',{name:'Refresh model list',exact:true})).toBeVisible();
  expect(heart.refreshes).toEqual([]);expect(heart.downloads).toEqual([]);expect(heart.verifications).toEqual([]);
});

test('adding a model keeps the pasted link when closed and reopened without starting an inspection',async({page})=>{
  const writes:string[]=[];
  page.on('request',request=>{if(request.url().startsWith(HEART)&&['POST','PUT','PATCH','DELETE'].includes(request.method()))writes.push(request.url());});
  const heart=await mockModelCatalog(page);await page.setViewportSize({width:390,height:844});await page.goto('/models/');
  await page.getByRole('button',{name:'Add model',exact:true}).click();
  let dialog=page.getByRole('dialog',{name:'Add a model from a link',exact:true});
  await dialog.getByRole('textbox',{name:'Hugging Face link',exact:true}).fill('https://huggingface.co/k2-fsa/OmniVoice');
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.getByRole('button',{name:'Add model',exact:true}).click();
  dialog=page.getByRole('dialog',{name:'Add a model from a link',exact:true});
  await expect(dialog.getByRole('textbox',{name:'Hugging Face link',exact:true})).toHaveValue('https://huggingface.co/k2-fsa/OmniVoice');
  expect(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  await page.screenshot({path:resolve(screenshots,'model-add-mobile.png')});
  expect(heart.downloads).toEqual([]);expect(heart.refreshes).toEqual([]);
  expect(writes).toEqual([]);
});
