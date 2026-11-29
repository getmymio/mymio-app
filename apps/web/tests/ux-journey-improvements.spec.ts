import {test,expect} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {mockObservability} from './observability-fixture';
import {HEART} from './heart-fixture';

test('phone navigation reveals hidden destinations and keeps the selected section in view',async({page})=>{
  await mockHeart(page);await page.setViewportSize({width:390,height:850});await page.goto('/voices/');
  const nav=page.getByRole('tablist',{name:'My Voices tasks'});
  await expect(page.getByRole('button',{name:'Show more voice library sections',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Show more voice library sections',exact:true}).click();
  await nav.getByRole('tab',{name:'Review generated audio',exact:true}).click();
  await expect(nav.getByRole('tab',{name:'Review generated audio',exact:true})).toBeInViewport({ratio:.99});
  await page.goto('/streamer/?tab=overlay');
  const overlay=page.getByRole('tab',{name:'Overlay & OBS',exact:true});
  await expect(overlay).toHaveAttribute('aria-selected','true');await expect(overlay).toBeInViewport({ratio:.99});
  await expect(page.getByRole('button',{name:'Show previous Streamer sections',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('voice and transcript searches support Polish accents and have an obvious reset',async({page})=>{
  const heart=await mockHeart(page);
  heart.profiles.push({id:'pl',name:'Płock głos',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1},{id:'en',name:'English narrator',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  await page.goto('/voices/');
  await page.getByRole('searchbox',{name:'Search voices'}).fill('plock glos');
  await expect(page.locator('.voice-card')).toHaveCount(1);await expect(page.locator('.voice-card')).toContainText('Płock głos');
  await page.getByRole('searchbox',{name:'Search voices'}).fill('missing');
  await expect(page.getByText('No voices match your search.',{exact:false})).toBeVisible();
  await page.getByRole('button',{name:'Clear search voices',exact:true}).click();await expect(page.locator('.voice-card')).toHaveCount(2);
  await page.getByRole('tab',{name:/^Recordings/}).click();
  await page.getByRole('searchbox',{name:'Search recordings'}).fill('clear reference');await expect(page.locator('.reference-card')).toHaveCount(1);
  await page.getByRole('searchbox',{name:'Search recordings'}).fill('missing');await expect(page.locator('.reference-card')).toHaveCount(0);
  expect(heart.requests).toEqual([]);
});

test('the empty library starts recording or upload directly',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});await page.goto('/voices/');
  await page.getByRole('link',{name:'Choose a voice source',exact:true}).click();
  await expect(page.getByRole('tab',{name:'Add a voice',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.locator('#voice-library-panel-create')).toBeVisible();
});

test('Studio exports lead back to generation and mobile modal controls remain readable',async({page})=>{
  await mockSpeechSandbox(page);await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','simple'));await page.setViewportSize({width:390,height:850});await page.goto('/studio/');
  await page.getByRole('tab',{name:'Preview & export',exact:true}).click();
  await page.getByRole('button',{name:'Choose voice & generate',exact:true}).click();
  await expect(page.getByRole('tab',{name:'Edit project',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('combobox',{name:'Saved voice profile',exact:true})).toBeFocused();
  await expect(page.getByRole('button',{name:'Add video',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Project settings',exact:true});
  await expect(dialog.getByRole('combobox',{name:'Split script by',exact:true})).toHaveCSS('font-size','16px');
  await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button',{name:'Project settings',exact:true})).toBeFocused();
});

test('failed log history offers retry and filter recovery without a misleading empty result',async({page})=>{
  await mockObservability(page);let fail=true;
  await page.route(`${HEART}/api/observability/events**`,async route=>{
    if(fail){await route.fulfill({status:503,headers:{'Access-Control-Allow-Origin':'*'},json:{detail:'History temporarily unavailable'}});return;}
    await route.fallback();
  });
  await page.goto('/observability/');
  await expect(page.getByRole('button',{name:'Retry loading history',exact:true})).toBeVisible();
  await expect(page.getByText('No matching log entries.',{exact:false})).toHaveCount(0);
  fail=false;await page.getByRole('button',{name:'Retry loading history',exact:true}).click();
  await expect(page.getByRole('list',{name:'Log entries',exact:true})).toContainText('Session event');
  await page.getByRole('textbox',{name:'Search logs'}).fill('no matches');await page.getByRole('button',{name:'Apply filters'}).click();
  await expect(page.getByText('No matching log entries.',{exact:false})).toBeVisible();
  await page.getByRole('button',{name:'Clear log filters',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Search logs'})).toHaveValue('');
  await expect(page.getByRole('list',{name:'Log entries',exact:true})).toContainText('Session event');
});

test('sandbox exposes the same new animations as the live editor',async({page})=>{
  const fixture=await mockSpeechSandbox(page);fixture.config.appearance={...fixture.config.appearance,enter_animation:'flip',exit_animation:'shrink',text_animation:'blur'};
  await page.goto('/sandbox/?tab=donation');
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  await page.getByRole('button',{name:'Overlay appearance',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Overlay appearance',exact:true});
  await expect(dialog.getByLabel('Sandbox overlay enter animation',{exact:true})).toHaveValue('flip');
  await expect(dialog.getByLabel('Sandbox overlay exit animation',{exact:true})).toHaveValue('shrink');
  await expect(dialog.getByLabel('Sandbox overlay text animation',{exact:true})).toHaveValue('blur');
});
