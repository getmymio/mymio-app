import {test,expect} from '@playwright/test';
import {mockHeart,HEART,checkpoint} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('opening a saved voice selects its card without editing the profile or losing a draft',async({page})=>{
  const fixture=await mockHeart(page,{interfaceMode:'simple'});
  for(let index=1;index<=12;index++)fixture.profiles.push({id:`voice-${index}`,name:`Saved voice ${index}`,reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  await page.addInitScript(key=>sessionStorage.setItem(key,JSON.stringify({name:'Unfinished voice draft',reference:'ref-test',checkpoint:'omnivoice',speed:1,samples:[],generation:null})),`mymio:voice-profile-draft:v1:${HEART}`);
  await page.goto(livePrefix+'/voices/?voice=voice-12');
  const selected=page.getByRole('article',{name:'Voice profile Saved voice 12',exact:true});
  await expect(selected).toBeFocused();
  await expect(selected).toHaveAttribute('data-requested','true');
  await expect(page.locator('.voice-card[data-requested="true"]')).toHaveCount(1);
  await page.getByRole('tab',{name:/^Voice draft/}).click();
  const field=page.getByRole('textbox',{name:'Voice name',exact:true});
  await expect(field).toHaveValue('Unfinished voice draft');
  await field.fill('My pending edit');
  await expect(field).toBeFocused();
  await page.getByRole('tab',{name:/^Voices/}).click();
  await expect(selected).toHaveAttribute('data-requested','true');
  expect(fixture.requests.filter(row=>row.path.includes('/profiles'))).toEqual([]);
});

test('an invalid voice link leaves saved voices and the create form untouched',async({page})=>{
  const fixture=await mockHeart(page,{interfaceMode:'simple'});
  fixture.profiles.push({id:'voice-one',name:'Existing voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  await page.goto(livePrefix+'/voices/?voice=%3Cinvalid%3E');
  await expect(page.getByRole('article',{name:'Voice profile Existing voice',exact:true})).toBeVisible();
  await expect(page.locator('.voice-card[data-requested="true"]')).toHaveCount(0);
  expect(fixture.requests).toEqual([]);
});

test('Simple voice editing can repair a missing model and Cancel restores defaults for the next new voice',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  heart.profiles.push({id:'former-voice',name:'Former voice',reference_id:'ref-test',checkpoint_id:'missing-adapter',speed:1.5});
  await page.route(HEART+'/api/checkpoints',route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[
    {...checkpoint,id:'polish-base',name:'Community Polish'},
    {...checkpoint,id:'other-adapter',name:'Other speaker adapter',is_adapter:true},
  ]}));
  await page.goto(livePrefix+'/voices/');
  await page.getByRole('button',{name:'Edit Former voice',exact:true}).click();
  const model=page.getByRole('combobox',{name:'Voice model',exact:true});
  await expect(model).toBeVisible();
  await expect(model).toHaveValue('missing-adapter');
  await model.selectOption('other-adapter');
  await expect(page.getByRole('button',{name:'Save profile changes',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Cancel editing',exact:true}).click();
  await page.getByRole('button',{name:'Add a voice',exact:true}).click();
  await page.getByRole('textbox',{name:'Voice name',exact:true}).fill('New voice');
  await page.getByRole('combobox',{name:'Reference recording',exact:true}).selectOption('ref-test');
  await page.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect.poll(()=>heart.requests.find(row=>row.path==='/api/profiles')?.body).toMatchObject({
    name:'New voice',checkpoint_id:'polish-base',speed:1,
  });
});
