import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart,liveSettings,appearance} from './heart-fixture';

async function setup(page:Page,patch:Record<string,unknown>,mode:'simple'|'advanced'='advanced'){
  const heart=await mockHeart(page,{interfaceMode:mode});
  heart.profiles.push({id:'available-voice',name:'Available narrator',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  const saved={...liveSettings,default_profile_id:'available-voice',appearances:[{id:'available-style',name:'Available style',appearance}],...patch};
  await page.route(`${HEART}/api/live/settings`,route=>route.request().method()==='GET'?route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:saved}):route.fallback());
  await page.goto('/streamer/?tab=voices');
  await expect(page.getByRole('tab',{name:'Voice Rules',exact:true})).toBeEnabled();
  return heart;
}

test('an unavailable default voice stays visible and blocks saving until explicitly corrected',async({page})=>{
  const heart=await setup(page,{default_profile_id:'removed-default'});
  const voice=page.getByRole('combobox',{name:'Default voice',exact:true});
  await expect(voice).toHaveValue('removed-default');
  await expect(voice).toHaveAttribute('aria-invalid','true');
  await expect(voice.locator('option:checked')).toHaveText('Unavailable default voice');
  await expect(page.locator('#default-voice-error')).toContainText('Choose another saved voice or select visual alerts only');
  await page.getByRole('combobox',{name:'Default overlay style',exact:true}).selectOption('available-style');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect(page.getByRole('alert').filter({hasText:'Choose an available default voice profile'})).toBeVisible();
  expect(heart.requests).toEqual([]);
  await page.getByRole('tab',{name:'Dashboard',exact:true}).click();
  await page.getByRole('tab',{name:'Voice Rules',exact:true}).click();
  await expect(voice).toHaveValue('removed-default');
  await voice.selectOption('available-voice');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(request=>request.path==='/api/live/settings')?.body.default_profile_id).toBe('available-voice');
});

test('missing default and mapped overlay styles retain their IDs until their choices are corrected',async({page})=>{
  const heart=await setup(page,{default_appearance_id:'removed-default-style',rules:[{min_amount:10,command:null,tier:null,profile_id:'available-voice',appearance_id:'removed-rule-style'}]});
  const defaultStyle=page.getByRole('combobox',{name:'Default overlay style',exact:true});
  const rule=page.getByRole('group',{name:'Voice rule 1',exact:true}),ruleStyle=rule.getByRole('combobox',{name:'Overlay style',exact:true});
  await expect(defaultStyle).toHaveValue('removed-default-style');await expect(defaultStyle).toHaveAttribute('aria-invalid','true');
  await expect(defaultStyle.locator('option:checked')).toHaveText('Unavailable default overlay style');
  await expect(ruleStyle).toHaveValue('removed-rule-style');await expect(ruleStyle).toHaveAttribute('aria-invalid','true');
  await expect(ruleStyle.locator('option:checked')).toHaveText('Unavailable overlay style');
  await expect(rule.locator('#voice-rule-overlay-error-0')).toBeVisible();
  await page.getByRole('combobox',{name:'Default voice',exact:true}).selectOption('');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  expect(heart.requests).toEqual([]);
  await defaultStyle.selectOption('');await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect(page.getByRole('alert').filter({hasText:'Choose an available overlay style for rule 1'})).toBeVisible();
  expect(heart.requests).toEqual([]);await expect(ruleStyle).toHaveValue('removed-rule-style');
  await ruleStyle.selectOption('');await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(request=>request.path==='/api/live/settings')?.body).toMatchObject({default_appearance_id:null,rules:[{appearance_id:null,profile_id:'available-voice'}]});
});

test('Simple view explains unavailable advanced choices and keeps them when Advanced opens',async({page})=>{
  const heart=await setup(page,{default_appearance_id:'removed-default-style'},'simple');
  const notice=page.locator('.interface-advanced-notice').filter({hasText:'Saved rules need attention'});
  await expect(notice).toBeVisible();
  await notice.getByRole('button',{name:'Switch to Advanced',exact:true}).click();
  const style=page.getByRole('combobox',{name:'Default overlay style',exact:true});
  await expect(style).toHaveValue('removed-default-style');await expect(style).toHaveAttribute('aria-invalid','true');
  expect(heart.requests).toEqual([]);
});
