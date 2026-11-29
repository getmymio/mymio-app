import {test,expect} from '@playwright/test';
import {api} from '../src/lib/api';
import {HEART,mockHeart} from './heart-fixture';

test('provides a descriptive page title in the initial HTML before client scripts run',async({request})=>{
  for(const [path,title] of [['/voices/','My Voices'],['/models/','Speech Models'],['/settings/','Settings']]){
    const response=await request.get(path);expect(response.ok()).toBe(true);
    expect(await response.text()).toContain(`<title>${title} - Mymio</title>`);
  }
});

test('puts connection status before preferences and links directly to each Settings section without saving',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/settings/');
  await expect(page).toHaveTitle('Settings - Mymio');
  await expect(page.getByRole('heading',{name:'Settings',exact:true})).toBeVisible();
  const navigation=page.getByRole('navigation',{name:'Settings sections',exact:true});
  await expect(navigation.getByRole('link')).toHaveText(['Status & setup','Performance','Speech defaults','Data & privacy','Logs & progress']);
  await expect(navigation.getByRole('link',{name:'Status & setup'})).toHaveAttribute('aria-current','location');
  await expect(page.getByRole('heading',{name:'Local engine',exact:true})).toBeVisible();
  await expect(page.getByRole('navigation',{name:'Performance controls'})).toBeHidden();
  await expect(page.getByRole('link',{name:'API reference',exact:true})).toBeHidden();
  await navigation.getByRole('link',{name:'Performance',exact:true}).click();
  await page.getByRole('navigation',{name:'Performance controls',exact:true}).getByRole('link',{name:'Memory',exact:true}).click();
  await expect(page.locator('#model-memory')).toBeInViewport();
  await expect(page).toHaveURL(/#model-memory$/);
  await navigation.getByRole('link',{name:'Status & setup',exact:true}).click();
  await page.getByText('Technical connection details',{exact:true}).click();
  await expect(page.getByRole('link',{name:'API reference',exact:true})).toHaveAttribute('href',`${HEART}/docs`);
  expect(heart.requests).toHaveLength(0);
});

test('keeps app switching discoverable by keyboard on a narrow screen and closes it with Escape',async({page})=>{
  await mockHeart(page);await page.setViewportSize({width:320,height:844});await page.goto('/voices/');
  const summary=page.locator('summary[aria-label="Switch Mymio app"]');
  await expect(summary).toBeVisible();await summary.focus();await page.keyboard.press('Enter');
  const chooser=page.getByRole('navigation',{name:'Choose Mymio app',exact:true});
  const bounds=(await chooser.boundingBox())!;expect(bounds.x).toBeGreaterThanOrEqual(8);expect(bounds.x+bounds.width).toBeLessThanOrEqual(312);
  await expect(chooser.getByRole('link',{name:'Mymio Studio',exact:true})).toHaveAttribute('href',`${HEART}/studio/voices/`);
  await page.keyboard.press('Tab');await expect(chooser.getByRole('link',{name:'Mymio Studio',exact:true})).toBeFocused();
  await page.keyboard.press('Tab');await expect(chooser.getByRole('link',{name:'Mymio Live',exact:true})).toBeFocused();
  await page.keyboard.press('Escape');await expect(chooser).toBeHidden();await expect(summary).toBeFocused();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  const priorOverflow=await page.evaluate(()=>document.body.style.overflow);
  const more=page.getByRole('button',{name:'More tools and settings',exact:true});await more.click();
  await page.getByRole('dialog',{name:'More tools & settings'}).getByRole('button',{name:'Help and getting started',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Getting started',exact:true})).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('overflow','hidden');await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog',{name:'Getting started',exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>document.body.style.overflow)).toBe(priorOverflow);await expect(more).toBeFocused();
});

test('keeps keyboard-focused Settings controls above the mobile navigation and gives disclosures usable targets',async({page})=>{
  await mockHeart(page);await page.setViewportSize({width:390,height:844});await page.goto('/settings/#voice-expression');
  await expect(page.getByRole('banner').getByRole('status')).toHaveText('Connected');
  await expect(page.getByRole('checkbox',{name:'Analyse donations and AI replies',exact:true})).toBeVisible();
  await page.locator('body').click({position:{x:2,y:2}});
  const hidden:Array<{label:string;bottom:number;top:number}>=[];let checked=0;
  for(let at=0;at<65;at++){
    await page.keyboard.press('Tab');
    const metric=await page.evaluate(()=>{
      const target=document.activeElement as HTMLElement|null;
      if(!target?.closest('main')||!target.matches('button,a,input,select,textarea,summary'))return null;
      const box=target.getBoundingClientRect(),navigation=document.querySelector('.mobile-primary-navigation')!.getBoundingClientRect();
      return {label:target.getAttribute('aria-label')??target.textContent?.slice(0,70)??target.tagName,bottom:box.bottom,top:navigation.top,hidden:box.bottom>navigation.top+2||box.top<0};
    });
    if(metric){checked++;if(metric.hidden)hidden.push(metric);}
  }
  expect(checked).toBeGreaterThan(10);expect(hidden).toEqual([]);
  const disclosure=page.getByText('Advanced delivery settings',{exact:true});
  expect((await disclosure.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

test('keeps structured API errors actionable and identifies the field that needs attention',async()=>{
  const original=globalThis.fetch;
  try{
    globalThis.fetch=async()=>new Response(JSON.stringify({detail:{message:'This voice is not ready to render.',reasons:['Add the exact recording transcript.','Download the matching vocabulary.']}}),{status:409,headers:{'Content-Type':'application/json'}});
    await expect(api('/api/speech-expression/render')).rejects.toThrow('Add the exact recording transcript. Download the matching vocabulary.');
    globalThis.fetch=async()=>new Response(JSON.stringify({detail:[{loc:['body','epochs'],msg:'Input should be greater than or equal to 1'}]}),{status:422,headers:{'Content-Type':'application/json'}});
    await expect(api('/api/training')).rejects.toThrow('Training epochs: Input should be greater than or equal to 1');
    await expect(api('/api/training')).rejects.toMatchObject({status:422});
  }finally{globalThis.fetch=original;}
});

test('explains incomplete successful responses while preserving uncertain-save error identities',async()=>{
  const original=globalThis.fetch;
  try{
    for(const ErrorType of [SyntaxError,TypeError]){
      globalThis.fetch=async()=>{const response=new Response('{}');response.json=async()=>{throw new ErrorType('Internal parser or stream details');};return response;};
      let failure:unknown;try{await api('/api/references',{method:'POST'});}catch(error){failure=error;}
      expect(failure).toBeInstanceOf(ErrorType);expect((failure as Error).message).toBe('Heart returned an incomplete response. Check saved data before trying this action again.');
    }
  }finally{globalThis.fetch=original;}
});

test('reports stale download status separately from Heart connectivity and retries without starting a download',async({page})=>{
  const heart=await mockHeart(page);let unavailable=true;
  await page.route(`${HEART}/api/jobs`,async route=>{if(unavailable)await route.fulfill({status:503,headers:{'Access-Control-Allow-Origin':'*'},contentType:'application/json',body:JSON.stringify({detail:'Task status temporarily unavailable.'})});else await route.fallback();});
  await page.goto('/models/');await expect(page.getByRole('banner').getByRole('status')).toHaveText('Connected');
  await expect(page.getByRole('alert').filter({hasText:'Task status temporarily unavailable.'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Speech models',exact:true})).toBeVisible();
  unavailable=false;await page.getByRole('button',{name:'Retry download status',exact:true}).click();
  await expect(page.getByRole('alert').filter({hasText:'Task status temporarily unavailable.'})).toHaveCount(0);expect(heart.requests).toHaveLength(0);
});
