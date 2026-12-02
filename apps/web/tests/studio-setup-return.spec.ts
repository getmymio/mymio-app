import {expect,test} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

const entry=process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/';

test('speech setup restores the Studio voiceover task and the script after a missing-model detour',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  let runtimeReady=false,modelReady=false;
  const headers={'Access-Control-Allow-Origin':'*'};
  await page.route(HEART+'/api/health',route=>route.fulfill({headers,json:{
    status:'ok',engine_available:runtimeReady,device:'cpu',training_available:false,
  }}));
  await page.route(HEART+'/api/checkpoints',route=>modelReady?route.fallback():route.fulfill({headers,json:[]}));

  await page.goto(entry+'?tool=voiceover');
  const script=page.getByRole('textbox',{name:'Script',exact:true});
  const draft='An intro recorded after checking Studio setup.';
  await script.fill(draft);
  await page.getByRole('region',{name:'Speech generation requirements'}).getByRole('link',{name:'Review speech setup',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Status & setup',exact:true})).toBeVisible();

  runtimeReady=true;
  await page.getByRole('button',{name:'Refresh connection',exact:true}).click();
  await page.getByRole('link',{name:'Choose a speech model',exact:true}).click();
  await expect(page).toHaveURL(/\/models\//);
  modelReady=true;
  await page.getByRole('button',{name:'Refresh connection',exact:true}).click();
  await page.getByRole('link',{name:'Return to your task',exact:true}).click();

  await expect(page.getByRole('button',{name:'Voiceover',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(script).toHaveValue(draft);
  await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();
  expect(new URL(page.url()).searchParams.get('tool')).toBe('voiceover');
});

test('the direct Models & training link returns to voiceover after installing a model',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  let modelReady=false;
  await page.route(HEART+'/api/checkpoints',route=>modelReady?route.fallback():route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*'},json:[],
  }));

  await page.goto(entry+'?tool=voiceover');
  await page.getByRole('link',{name:'Open Models & training',exact:true}).click();
  await expect(page).toHaveURL(/\/models\//);
  modelReady=true;
  await page.getByRole('button',{name:'Refresh connection',exact:true}).click();
  await page.getByRole('link',{name:'Return to your task',exact:true}).click();
  await expect(page.getByRole('button',{name:'Voiceover',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toBeEditable();
  expect(new URL(page.url()).searchParams.get('tool')).toBe('voiceover');
  expect(heart.requests).toEqual([]);
});
