import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

test('Simple view recovers an unconfirmed memory save by checking the server before another write',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  let attempts=0,reads=0,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/settings/model-memory`,async route=>{
    if(route.request().method()==='PUT'){attempts++;await gate;await route.abort().catch(()=>{});return;}
    if(route.request().method()==='GET')reads++;
    await route.fallback();
  });
  try{
    await page.setViewportSize({width:390,height:900});await page.goto('/settings/#model-memory');
    const panel=page.getByRole('region',{name:'Model memory and speed',exact:true});
    const choice=panel.getByRole('combobox',{name:'Speech model memory',exact:true});
    await choice.selectOption('hot');await page.clock.install();
    await panel.getByRole('button',{name:'Save model memory',exact:true}).click();
    await expect.poll(()=>attempts).toBe(1);await page.clock.fastForward(20001);
    await expect(panel.getByRole('alert')).toContainText('Heart did not confirm');
    await expect(panel.getByRole('button',{name:'Save model memory',exact:true})).toBeDisabled();
    await expect(panel.getByRole('button',{name:'Free up memory',exact:true})).toBeDisabled();
    const recovery=panel.getByRole('button',{name:'Check saved memory settings',exact:true});
    await expect(recovery).toBeVisible();const before=reads;await recovery.click();
    await expect.poll(()=>reads).toBeGreaterThan(before);
    await expect(panel).toContainText('Saved memory settings checked. Your unsaved choices are kept.');
    await expect(choice).toHaveValue('hot');
    await expect(panel.getByRole('button',{name:'Save model memory',exact:true})).toBeEnabled();
    await expect(panel.getByRole('button',{name:'Free up memory',exact:true})).toBeEnabled();
    await expect(panel.getByRole('heading',{name:'Model memory and speed',exact:true})).toBeFocused();
    expect(attempts).toBe(1);expect(heart.requests).toEqual([]);
  }finally{release();}
});
