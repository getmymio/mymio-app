import {test,expect} from '@playwright/test';
import {HEART,mockHeart,reference} from './heart-fixture';
import type {Profile} from '../src/lib/api';

test('speaking-style recording labels follow the requested language, as the backend does',async({page})=>{
  const heart=await mockHeart(page);
  const profile:Profile={id:'two-languages',name:'Bilingual voice',reference_id:reference.id,checkpoint_id:'omnivoice',speed:1,samples:[
    {reference_id:'happy-en',emotion:'happy',speech_type:'conversation',language_id:'en'},
    {reference_id:'happy-pl',emotion:'happy',speech_type:'conversation',language_id:'pl'}]};
  heart.profiles.push(profile);
  await page.route(`${HEART}/api/references`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[reference,{...reference,id:'happy-en',name:'English happy take',language_id:'en'},{...reference,id:'happy-pl',name:'Polish happy take',language_id:'pl'}]}));
  await page.goto('/studio/?voice=two-languages');await page.getByRole('textbox',{name:'Script',exact:true}).fill('Cześć, to polski tekst.');
  await page.getByRole('button',{name:'Speaking styles',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Speaking styles',exact:true});
  await dialog.getByRole('radio',{name:/^Choose styles/}).check();await dialog.getByRole('combobox',{name:'Speaking styles language',exact:true}).selectOption('pl');
  await dialog.getByRole('combobox',{name:'Emotion for section 1',exact:true}).selectOption('happy');await dialog.getByRole('combobox',{name:'Speech style for section 1',exact:true}).selectOption('conversation');
  await expect(dialog.getByText('Matching recording: Polish happy take',{exact:true})).toBeVisible();
  await expect(dialog.getByText('Matching recording: English happy take',{exact:true})).toHaveCount(0);expect(heart.requests).toEqual([]);
});

test('an indivisible overlong subtitle cannot submit a timeline the API will reject',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/studio/');
  await page.getByRole('textbox',{name:'Script',exact:true}).fill(`https://mymio.example/${'x'.repeat(1100)}`);
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Edit long subtitle block',exact:true}).click();await expect(page.getByRole('textbox',{name:'Script',exact:true})).toBeFocused();expect(heart.requests).toEqual([]);
});
