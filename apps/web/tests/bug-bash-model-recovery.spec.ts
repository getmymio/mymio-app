import {test,expect} from '@playwright/test';
import {HEART} from './heart-fixture';
import {mockModelCatalog} from './model-hub-fixture';

test('an expired model-source task releases the URL field and permits an explicit retry',async({page})=>{
  const heart=await mockModelCatalog(page),headers={'Access-Control-Allow-Origin':'*'};let starts=0;
  await page.route(`${HEART}/api/catalog/from-link`,route=>{
    starts++;return route.fulfill({headers,json:{id:'expired-source',kind:'catalog:link',status:'running',progress:0,eta_seconds:null,message:'Checking source',result:null}});
  });
  await page.route(`${HEART}/api/jobs/expired-source`,route=>route.fulfill({status:404,headers,json:{detail:'Job not found.'}}));
  await page.goto('/models/');await page.getByRole('button',{name:'Add model',exact:true}).click();const panel=page.getByRole('region',{name:'Add an OmniVoice repository',exact:true}),field=panel.getByRole('textbox',{name:'Hugging Face link',exact:true});
  await field.fill('https://huggingface.co/creator/OmniVoice');await panel.getByRole('button',{name:'Find model weights',exact:true}).click();
  await expect(panel).toContainText('status is no longer available');await expect(field).toBeEnabled();
  await panel.getByRole('button',{name:'Retry source check',exact:true}).click();await expect.poll(()=>starts).toBe(2);expect(heart.downloads).toEqual([]);
});
