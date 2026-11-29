import {test,expect,type Locator} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';
import {defaultAnalysis} from '../src/lib/donation-analysis';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
async function box(locator:Locator){await expect(locator).toBeVisible();let value=await locator.boundingBox();await expect.poll(async()=>{value=await locator.boundingBox();return value;}).not.toBeNull();return value!;}
async function isBefore(first:Locator,last:Locator){
  const firstId=await first.evaluate(element=>{element.setAttribute('data-layout-first','');return true;});
  expect(firstId).toBe(true);
  expect(await last.evaluate(element=>Boolean(document.querySelector('[data-layout-first]')!.compareDocumentPosition(element)&Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await first.evaluate(element=>element.removeAttribute('data-layout-first'));
}

test('dashboard gives latest donations the full activity row before setup and financial sections',async({page})=>{
  await mockLiveExtras(page);
  for(const width of [1512,1280,768,390]){
    await page.setViewportSize({width,height:982});await page.goto('/streamer/',{waitUntil:'networkidle'});
    const layout=page.locator('.sd-layout'),recent=layout.locator(':scope>.sd-recent');
    await expect(recent.getByRole('heading',{name:'Latest donations',exact:true})).toBeVisible();
    const outer=await box(layout),activity=await box(recent);
    expect(Math.abs(activity.width-outer.width)).toBeLessThanOrEqual(2);
    await isBefore(recent,layout.locator(':scope>.sd-goals'));
    await isBefore(recent,page.getByRole('navigation',{name:'Stream setup shortcuts',exact:true}));
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  }
});

test('overlay starts with design choices before preview, appearance and the OBS handoff at each width',async({page})=>{
  await mockHeart(page);
  for(const width of [1800,1280,768,390]){
    await page.setViewportSize({width,height:982});await page.goto('/streamer/?tab=overlay',{waitUntil:'networkidle'});
    const start=page.getByRole('region',{name:'Start designing'}),preview=page.locator('#overlay-preview-step'),design=page.locator('#overlay-style-step'),publish=page.locator('#overlay-publish-step');
    await expect(page.getByRole('navigation',{name:'Overlay setup steps',exact:true})).toBeVisible();
    await expect(preview.getByRole('region',{name:'Draft overlay preview',exact:true})).toBeVisible();
    await isBefore(start,preview);await isBefore(preview,design);await isBefore(design,publish);
    expect((await box(start.getByRole('button',{name:'Browse templates',exact:true}))).y).toBeLessThan(844);
    const previewBox=await box(preview),designBox=await box(design),publishBox=await box(publish),workflow=await box(page.locator('.overlay-editor-workflow'));
    if(workflow.width<1120)expect(designBox.y).toBeGreaterThanOrEqual(previewBox.y+previewBox.height-1);
    else{expect(designBox.x).toBeGreaterThan(previewBox.x);expect(Math.abs(designBox.y-previewBox.y)).toBeLessThanOrEqual(1);}
    expect(publishBox.y).toBeGreaterThanOrEqual(designBox.y+designBox.height-1);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  }
});

test('moderation and donation analysis place private checks after the rule-setting sequence',async({page})=>{
  await mockHeart(page);
  await page.route(`${HEART}/api/moderation/preview`,route=>route.fulfill({headers,json:{text:'Preview message',changed:false,blocked:false,message:null}}));
  await page.route(`${HEART}/api/donation-analysis/**`,route=>{
    const path=new URL(route.request().url()).pathname;
    return route.fulfill({headers,json:path.endsWith('/settings')?defaultAnalysis:path.endsWith('/recent')?[]:path.endsWith('/7tv')?{source:'global',emotes:[],count:0,sets:[]}:{runtime_available:false,repair_available:false,models:[]}});
  });
  for(const width of [1512,768,390]){
    await page.setViewportSize({width,height:982});await page.goto('/streamer/?tab=moderation',{waitUntil:'networkidle'});
    const rules=page.locator('.streamer-settings-stack'),check=page.locator('.streamer-rule-preview');
    await expect(page.getByRole('navigation',{name:'Message filter setup',exact:true})).toBeVisible();
    await expect(check.getByRole('textbox',{name:'Message to check',exact:true})).toBeVisible();
    const rulesBox=await box(rules),checkBox=await box(check);
    expect(checkBox.y).toBeGreaterThanOrEqual(rulesBox.y+rulesBox.height-1);
    expect(Math.abs(rulesBox.width-checkBox.width)).toBeLessThanOrEqual(2);
    await page.goto('/streamer/?tab=analysis',{waitUntil:'networkidle'});
    const settings=page.locator('.da-settings'),analysis=page.locator('.da-preview');
    await expect(analysis.getByRole('textbox',{name:'Donation message to analyse',exact:true})).toBeVisible();
    const settingsBox=await box(settings),analysisBox=await box(analysis);
    expect(analysisBox.y).toBeGreaterThanOrEqual(settingsBox.y+settingsBox.height-1);
    expect(Math.abs(settingsBox.width-analysisBox.width)).toBeLessThanOrEqual(2);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  }
});

test('reviewing alerts keeps queue settings one action away at every width',async({page})=>{
  await mockLiveExtras(page);
  for(const width of [1512,768,390]){
    await page.setViewportSize({width,height:982});await page.goto('/streamer/?tab=queue',{waitUntil:'networkidle'});
    const review=page.getByRole('region',{name:'Alert review queue',exact:true}),settings=page.getByRole('region',{name:'Queue timing and review',exact:true});
    await expect(review).toBeVisible();
    await expect(settings).toBeHidden();
    const open=review.getByRole('button',{name:'Queue settings',exact:true});
    await open.click();
    const dialog=page.getByRole('dialog',{name:'Queue settings',exact:true});
    await expect(dialog.getByRole('region',{name:'Queue timing and review',exact:true})).toBeVisible();
    await expect(dialog.getByRole('button',{name:'Close queue settings'})).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  }
});
