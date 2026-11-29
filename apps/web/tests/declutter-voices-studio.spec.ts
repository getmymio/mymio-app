import {test,expect} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';

const verification=resolve(__dirname,'../../../.runtime/verification/ui-declutter-2026-11-15');
mkdirSync(verification,{recursive:true});

test('keeps saved voices separate from creation and recordings while retaining an unfinished profile',async({page})=>{
  const heart=await mockHeart(page);
  heart.profiles.push({id:'focused-voice',name:'My focused voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  await page.goto('/voices/');
  await expect(page.getByRole('tab',{name:/^Voices/})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('article',{name:'Voice profile My focused voice'})).toBeVisible();
  await expect(page.getByRole('region',{name:'Record or upload a voice'})).not.toBeVisible();
  await expect(page.locator('#reference-recordings')).not.toBeVisible();
  await page.screenshot({path:resolve(verification,'voices-library-desktop.png')});
  await expect(page.getByRole('link',{name:'Use in Studio',exact:true})).not.toBeVisible();
  await page.getByRole('button',{name:'Add a voice',exact:true}).click();
  await expect(page.getByRole('region',{name:'Record or upload a voice'})).toBeVisible();
  await page.getByRole('textbox',{name:'Voice name',exact:true}).fill('Unfinished new voice');
  await page.getByRole('tab',{name:/^Recordings/}).click();
  await expect(page.locator('#reference-recordings')).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).not.toBeVisible();
  await page.getByRole('tab',{name:/^Voice draft/}).click();
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('Unfinished new voice');
  await page.getByRole('tab',{name:/^Voices/}).click();
  await page.getByText('More actions',{exact:true}).click();
  await expect(page.getByRole('link',{name:'Use in Studio',exact:true})).toBeVisible();
  expect(heart.requests).toEqual([]);
});

test('opens the editor for saved voice edits and preserves the draft across task changes and reload',async({page})=>{
  const heart=await mockHeart(page);
  heart.profiles.push({id:'focused-voice',name:'My focused voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  await page.goto('/voices/?voice=focused-voice');
  await page.getByRole('button',{name:'Edit My focused voice',exact:true}).click();
  await expect(page.getByRole('tab',{name:'Edit voice',exact:false})).toHaveAttribute('aria-selected','true');
  await page.getByRole('textbox',{name:'Voice name',exact:true}).fill('A pending rename');
  await page.getByRole('tab',{name:/^Recordings/}).click();
  await page.getByRole('tab',{name:/^Edit voice/}).click();
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('A pending rename');
  await page.reload();
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('A pending rename');
  expect(heart.profiles[0].name).toBe('My focused voice');
  expect(heart.requests).toEqual([]);
});

test('existing voice source and recording-management bookmarks reveal the correct task',async({page})=>{
  await mockHeart(page);
  await page.goto('/voices/#voice-upload-source');
  await expect(page.getByRole('region',{name:'Record or upload a voice'})).toBeVisible();
  await expect(page.getByRole('tab',{name:'Upload WAV',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('tab',{name:'Add a voice',exact:true})).toHaveAttribute('aria-selected','true');
  await page.goto('/voices/#reference-recordings');
  await expect(page.locator('#reference-recordings')).toBeVisible();
  await expect(page.getByRole('tab',{name:/^Recordings/})).toHaveAttribute('aria-selected','true');
});

test('Studio separates editing from output and keeps project controls in retained dialogs',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto('/studio/');
  await expect(page.getByRole('tab',{name:'Edit project',exact:true})).toHaveAttribute('aria-selected','true');
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('This script stays in the project while I change its settings.');
  await expect(page.getByRole('slider',{name:'Speaking pace',exact:true})).not.toBeVisible();
  await expect(page.getByRole('spinbutton',{name:'Max. characters',exact:true})).not.toBeVisible();
  await expect(page.locator('#studio-video-preview')).not.toBeVisible();
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Project settings',exact:true});
  await expect(settings).toBeVisible();
  await settings.getByRole('spinbutton',{name:'Max. characters',exact:true}).fill('150');
  await page.screenshot({path:resolve(verification,'studio-project-settings-desktop.png')});
  await settings.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  await expect(settings.getByRole('spinbutton',{name:'Max. characters',exact:true})).toHaveValue('150');
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'Speaking styles',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Speaking styles',exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('tab',{name:'Preview & export',exact:false}).click();
  await expect(page.locator('#studio-video-preview')).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).not.toBeVisible();
  await page.getByRole('tab',{name:'Edit project',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue('This script stays in the project while I change its settings.');
  expect(heart.requests).toEqual([]);
});

test('narrow Simple view keeps one editing task and exposes project settings on demand',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:390,height:844});
  await page.goto('/studio/');
  await expect(page.getByRole('tab',{name:'Edit project',exact:true})).toHaveAttribute('aria-selected','true');
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Project settings',exact:true});
  await expect(settings).toBeVisible();
  await expect(settings.getByRole('combobox',{name:'Split script by',exact:true})).toBeEnabled();
  expect(await settings.evaluate(element=>element.scrollWidth<=element.clientWidth+2)).toBe(true);
  await page.screenshot({path:resolve(verification,'studio-project-settings-mobile.png')});
  await page.keyboard.press('Escape');
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toBeVisible();
});
