import {test,expect,type Page} from '@playwright/test';
import {readFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {HEART} from './heart-fixture';

const verification=resolve(__dirname,'../../../.runtime/verification/ui-declutter');
mkdirSync(verification,{recursive:true});

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';

async function ready(page:Page,url='/sandbox/'){
  await page.goto(app+url);
  await expect(page.getByRole('tab',{name:'Voices',exact:true})).toBeEnabled();
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toBeVisible();
}

test('starts with a focused speech task and keeps detailed controls inside an explicit retained dialog',async({page})=>{
  const fixture=await mockSpeechSandbox(page);await ready(page);
  await page.getByRole('button',{name:'Simple',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'What would you like to test?'})).toHaveValue('tts');
  await expect(page.getByRole('button',{name:'Generate preview',exact:true})).toBeEnabled();
  await expect(page.getByRole('combobox',{name:'Sandbox persona',exact:true})).not.toBeVisible();
  await expect(page.getByRole('button',{name:'Choose a test persona',exact:true})).not.toBeVisible();
  await expect(page.getByRole('combobox',{name:'Sandbox speaking style',exact:true})).not.toBeVisible();
  await expect(page.locator('.sandbox-workflow,.sandbox-privacy')).toHaveCount(0);
  expect(await page.locator('#sandbox-task-panel input:visible,#sandbox-task-panel select:visible,#sandbox-task-panel textarea:visible').count()).toBe(3);
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Cześć! To jest spokojna próba mojego głosu.');
  await page.getByRole('button',{name:'Options',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Private test options',exact:true});
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox',{name:'Sandbox speaking style',exact:true}).selectOption('natural');
  await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button',{name:'Options',exact:true})).toBeFocused();
  await page.getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Cześć! To jest spokojna próba mojego głosu.');
  await expect(page.getByRole('combobox',{name:'Sandbox speaking style',exact:true})).not.toBeVisible();
  await page.getByRole('button',{name:'Options',exact:true}).click();
  await expect(dialog.getByRole('combobox',{name:'Sandbox speaking style',exact:true})).toHaveValue('natural');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  expect(fixture.requests).toEqual([]);expect(fixture.liveRequests).toEqual([]);
  await page.screenshot({path:resolve(verification,'sandbox-focused-desktop.png')});
});

test('shows persona configuration for the selected test and preserves donation reply preferences',async({page})=>{
  const fixture=await mockSpeechSandbox(page);await ready(page);
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('donation');
  await expect(page.getByRole('button',{name:'Test donation',exact:true})).toBeEnabled();
  await expect(page.getByRole('button',{name:'Choose a test persona',exact:true})).not.toBeVisible();
  await page.getByRole('button',{name:'Edit donation details',exact:true}).click();
  let dialog=page.getByRole('dialog',{name:'Private test options',exact:true});
  await dialog.getByRole('spinbutton',{name:'Sandbox amount',exact:true}).fill('37');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Test persona behavior',exact:true}).click();
  await dialog.getByRole('checkbox',{name:'Use a persona in this donation test',exact:true}).check();
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('tab',{name:'Personas',exact:true}).click();
  await expect(page.getByRole('button',{name:'Choose a test persona',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Edit donation details',exact:true})).not.toBeVisible();
  await page.screenshot({path:resolve(verification,'sandbox-persona-task.png')});
  await page.getByRole('button',{name:'Options',exact:true}).click();
  await expect(dialog.getByRole('tab',{name:'Persona & actions',exact:true})).toHaveAttribute('aria-selected','true');
  await dialog.getByRole('textbox',{name:'Sandbox reply instructions',exact:true}).fill('Odpowiedz spokojnie i krótko.');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('tab',{name:'Voices',exact:true}).click();
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('tts');
  await expect(page.getByRole('button',{name:'Choose a test persona',exact:true})).not.toBeVisible();
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('donation');
  await expect(page.locator('.sandbox-donor-summary')).toContainText('Tagged action');
  await expect(page.locator('.sandbox-donor-summary')).toContainText('37 GBP');
  await page.getByRole('button',{name:'Test persona behavior',exact:true}).click();
  await expect(dialog.getByRole('textbox',{name:'Sandbox reply instructions',exact:true})).toHaveValue('Odpowiedz spokojnie i krótko.');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  expect(fixture.requests).toEqual([]);expect(fixture.liveRequests).toEqual([]);
});

test('keeps the overlay open during donation testing and sends audio to My Voices for review',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  const taxonomy=JSON.parse(readFileSync(resolve(__dirname,'../../../core/mymio_heart/audio_review_issues.json'),'utf8'));
  let reviewGets=0;
  await page.route(`${HEART}/api/audio-review/config`,async route=>{reviewGets++;await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{...taxonomy,capabilities:{},model:{id:'ccore-qwen3.5-4b-3d-coder-q4',name:'Qwen3.5 4B 3D Coder',status:'available',size_bytes:2708804096,runtime_available:false}}});});
  await ready(page);expect(reviewGets).toBe(0);
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('donation');
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Hello! Thanks for the stream.');
  await page.getByRole('button',{name:'Open overlay preview'}).click();
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await page.getByRole('button',{name:'Generate speech',exact:true}).click();
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  await expect(page.getByRole('complementary',{name:'Overlay preview'})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Close preview'}).click();
  await page.getByRole('button',{name:'Review this audio'}).click();
  await expect(page.getByLabel('Generated speech WAV',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Use ready sandbox preview',exact:true})).toBeEnabled();
  await expect.poll(()=>reviewGets).toBeGreaterThanOrEqual(1);
  expect(fixture.requests).toHaveLength(2);expect(fixture.liveRequests).toEqual([]);
});

test('supports direct persona links, keyboard selection and a narrow Simple view without automatic work',async({page})=>{
  const fixture=await mockSpeechSandbox(page);await ready(page,'/sandbox/?tab=persona');
  await expect(page.getByRole('tab',{name:'Personas',exact:true})).toHaveAttribute('aria-selected','true');
  await page.reload();await expect(page.getByRole('tab',{name:'Personas',exact:true})).toHaveAttribute('aria-selected','true');
  await page.getByRole('tab',{name:'Voices',exact:true}).click();
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('donation');
  await expect(page.locator('.sandbox-donor-summary')).toContainText('Standard reading');
  await page.getByRole('tab',{name:'Personas',exact:true}).click();
  await page.getByRole('button',{name:'Simple',exact:true}).click();
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('tab',{name:'Voices',exact:true}).click();
  await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('tts');
  await page.screenshot({path:resolve(verification,'sandbox-focused-mobile.png')});
  const donations=page.getByRole('combobox',{name:'What would you like to test?'});
  await donations.focus();await donations.selectOption('donation');await expect(donations).toBeFocused();
  await page.goBack();await expect(donations).toHaveValue('tts');
  await page.goForward();await expect(donations).toHaveValue('donation');
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Dziękuję wszystkim!');
  await page.reload();
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Dziękuję wszystkim!');
  await expect(donations).toHaveValue('donation');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await page.screenshot({path:resolve(verification,'sandbox-donation-mobile.png')});
  expect(fixture.requests).toEqual([]);expect(fixture.liveRequests).toEqual([]);
});
