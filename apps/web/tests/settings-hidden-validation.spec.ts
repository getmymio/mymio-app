import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

for(const invalid of ['', '25', '1.5'])test(`hidden delivery segments stay invalid after switching view (${invalid||'empty'})`,async({page})=>{
  await mockHeart(page);
  let settings={enabled:true,model_selection:'auto',model_id:'qwen3-0.6b-q8',donation_language:'auto',max_segments:4,timeout_seconds:8};
  const puts:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/speech-expression/settings`,async route=>{
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,PUT,OPTIONS'};
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(route.request().method()==='PUT'){const payload=route.request().postDataJSON();puts.push(payload);settings={...settings,...payload};}
    await route.fulfill({headers,json:settings});
  });
  await page.goto('/settings/#voice-expression');
  const section=page.getByRole('region',{name:'Voice expression and delivery',exact:true});
  await section.getByText('Advanced delivery settings',{exact:true}).click();
  const segments=section.getByRole('spinbutton',{name:'Maximum delivery segments',exact:true});
  await segments.fill(invalid);
  await expect(segments).toHaveValue(invalid);
  await expect(segments).toHaveAttribute('aria-invalid','true');
  await expect(section.getByRole('button',{name:'Save voice expression',exact:true})).toBeDisabled();
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Simple',exact:true}).click();
  await expect(segments).toBeHidden();
  await expect(section.getByRole('alert').filter({hasText:'Choose a whole number from 1 to 24'})).toBeVisible();
  await expect(section.getByRole('button',{name:'Save voice expression',exact:true})).toBeDisabled();
  await section.getByRole('form',{name:'Automatic speaking style settings',exact:true}).evaluate(element=>(element as HTMLFormElement).requestSubmit());
  expect(puts).toEqual([]);
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(segments).toHaveValue(invalid);
  await segments.fill('6');
  await expect(segments).toHaveAttribute('aria-invalid','false');
  await section.getByRole('button',{name:'Save voice expression',exact:true}).click();
  await expect.poll(()=>puts.length).toBe(1);
  expect(puts[0]).toMatchObject({max_segments:6});
  await expect(section.getByRole('status').filter({hasText:'Saved choice loaded'})).toBeVisible();
});

test('discard restores the saved segment value after an invalid edit',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/settings/#voice-expression');
  const section=page.getByRole('region',{name:'Voice expression and delivery',exact:true});
  await section.getByText('Advanced delivery settings',{exact:true}).click();
  const segments=section.getByRole('spinbutton',{name:'Maximum delivery segments',exact:true});
  await segments.fill('');
  await section.getByRole('button',{name:'Discard expression draft',exact:true}).click();
  await expect(segments).toHaveValue('4');
  await expect(segments).toHaveAttribute('aria-invalid','false');
  await expect(section.getByRole('button',{name:'Save voice expression',exact:true})).toBeDisabled();
  expect(heart.requests).toEqual([]);
});
