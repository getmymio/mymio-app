import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {guideSequence} from '../src/lib/tours/guide-sequence';

const live=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const studio=live?'/studio/editor/':'/studio/';
const guide=(page:Page)=>page.locator('dialog[open][aria-labelledby="screen-walkthrough-title"]');
const seek=(page:Page,seconds:number)=>guide(page).getByRole('slider',{name:'Walkthrough position'}).evaluate((item,time)=>{
  const range=item as HTMLInputElement;
  range.value=String(time);
  range.dispatchEvent(new Event('input',{bubbles:true}));
},seconds);

test('the first and last frames and cuts have unambiguous chapter boundaries',()=>{
  const step={title:'Test',instruction:'Try this',visual:'inspect' as const,from:'Sample',to:'Result'};
  const edit=guideSequence({id:'check',title:'Check',steps:[step,step]});
  expect(edit.locate(-100)).toMatchObject({index:0,progress:0});
  expect(edit.locate(7)).toMatchObject({index:1,beatIndex:0,progress:0});
  expect(edit.locate(10.5)).toMatchObject({index:1,beatIndex:1,progress:.5});
  expect(edit.locate(555)).toMatchObject({index:1,beatIndex:2,progress:1,beat:1});
});

test('a fractional reading time survives a timeline seek to every chapter',()=>{
  const step={title:'Test',instruction:'word '.repeat(24),visual:'inspect' as const,from:'Sample',to:'Result'};
  const edit=guideSequence({id:'check',title:'Check',steps:[step,...Array(8).fill(step)]});
  for(const [index,{start}] of edit.chapters.entries()){
    expect(edit.locate(Number(start.toFixed(7)))).toMatchObject({index,beatIndex:0,progress:0});
  }
});

test('the appearance film seeks in either direction without applying the illustrated theme',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'advanced'});
  await page.addInitScript(()=>localStorage.setItem('yap:appearance:v1','light'));
  await page.goto(live+'/settings/#appearance');
  await page.getByRole('button',{name:'Show me how',exact:true}).click();
  const dialog=guide(page);
  await expect(dialog.locator('.screen-tour')).toHaveAttribute('data-tour','settings-appearance');
  await dialog.getByRole('button',{name:'Pause',exact:true}).click();
  const slider=dialog.getByRole('slider');
  await slider.press('Home');
  await slider.press('ArrowRight');
  await expect(slider).toHaveValue('1');
  await seek(page,4);
  const swatch=dialog.locator('.guide-swatches [data-selected=true]');
  await expect(swatch).toHaveAttribute('data-scheme','warm');
  const pose=()=>dialog.locator('.guide-picker-hand').evaluate(el=>getComputedStyle(el).top);
  const before=await pose();
  await seek(page,20);
  await expect(dialog.locator('.guide-desk')).toHaveCount(2);
  await seek(page,4);
  await expect(swatch).toHaveAttribute('data-scheme','warm');
  expect(await pose()).toEqual(before);
  await slider.press('End');
  await expect(dialog.getByRole('button',{name:'Replay'})).toBeVisible();
  await dialog.getByRole('button',{name:'Replay'}).click();
  await expect(dialog).toContainText('Step 1 of 3');
  await page.keyboard.press('Escape');
  expect(await page.evaluate(()=>localStorage.getItem('yap:appearance:v1'))).toBe('light');
  expect(heart.requests).toEqual([]);
});

test('Clip Farm has its own guide on first visit and manual replay, with no scan',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'advanced',automaticGuides:true});
  await page.setViewportSize({width:1280,height:720});
  await page.route(HEART+'/api/studio/video/sources',route=>route.fulfill({json:{sources:[]}}));
  await page.goto(studio);
  const dialog=guide(page);
  await expect(dialog.locator('.screen-tour')).toHaveAttribute('data-tour','studio-video-cut');
  await dialog.getByRole('button',{name:'Close walkthrough'}).click();
  await page.getByRole('button',{name:/Clip Farm/}).first().click();
  await expect(dialog.locator('.screen-tour')).toHaveAttribute('data-tour','studio-clip-farm');
  await dialog.getByRole('button',{name:'Pause'}).click();
  for(let i=1;i<=6;i++){
    await expect(dialog).toContainText('Step '+i+' of 6');
    await expect(dialog.locator('[data-studio-illustration]')).toBeVisible();
    expect(await dialog.evaluate(d=>d.scrollHeight-d.clientHeight)).toBeLessThanOrEqual(1);
    if(i<6)await dialog.getByRole('button',{name:'Next step'}).click();
  }
  await dialog.getByRole('button',{name:'Got it'}).click();
  const farm=page.locator('dialog[aria-labelledby="studio-clip-farm-title"]');
  await farm.getByRole('button',{name:'Show me how'}).click();
  await expect(dialog.locator('.screen-tour')).toHaveAttribute('data-tour','studio-clip-farm');
  await expect(dialog).toContainText('Step 1 of 6');
  await page.keyboard.press('Escape');
  await expect(farm.getByRole('button',{name:'Upload stream'})).toBeVisible();
  expect(heart.requests.filter(r=>r.path.includes('clip'))).toEqual([]);
});
