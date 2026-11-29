import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart,reference,checkpoint} from './heart-fixture';
import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';
import type {Profile} from '../src/lib/api';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,PUT,POST,OPTIONS'};
const mode=(page:Page,name:'Simple'|'Advanced')=>page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name,exact:true});

test('Simple voice edits preserve hidden model, sample and native generation choices',async({page})=>{
  const heart=await mockHeart(page);
  const generation={...NATIVE_GENERATION_DEFAULTS,seed:42,guidance_scale:2.75,pad_duration:.4,language_id:'pl'};
  const saved:Profile={id:'mode-voice',name:'Mode voice',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1.15,generation,samples:[{reference_id:reference.id,emotion:'neutral',speech_type:'normal',label:'Saved take'}]};
  heart.profiles.push(saved);
  let submitted:Profile|null=null;
  await page.route(`${HEART}/api/profiles/mode-voice`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    submitted=route.request().postDataJSON();Object.assign(saved,submitted);
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(saved)});
  });
  await page.goto('/voices/');await page.getByRole('button',{name:'Edit Mode voice',exact:true}).click();
  await mode(page,'Simple').click();const form=page.locator('#create-voice-profile');
  await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('Mode voice');
  await expect(form.getByRole('combobox',{name:'Voice model',exact:true})).toBeHidden();
  await expect(form.getByRole('combobox',{name:'Emotion for voice sample 1',exact:true})).toBeHidden();
  await expect(form.getByRole('combobox',{name:'Simple spoken language',exact:true})).toHaveValue('pl');
  await form.getByRole('combobox',{name:'Simple speech quality',exact:true}).selectOption('16');
  await mode(page,'Advanced').click();await form.locator('.voice-generation>summary').click();
  await expect(form.getByRole('combobox',{name:'Voice model',exact:true})).toHaveValue(checkpoint.id);
  await expect(form.getByRole('spinbutton',{name:'Speech random seed',exact:true})).toHaveValue('42');
  await form.getByText('Advanced OmniVoice controls',{exact:true}).click();
  await expect(form.getByRole('spinbutton',{name:'Speech guidance strength',exact:true})).toHaveValue('2.75');
  await expect(form.getByRole('combobox',{name:'Speech generation language',exact:true})).toHaveValue('pl');
  await mode(page,'Simple').click();await form.getByRole('button',{name:'Save profile changes',exact:true}).click();
  await expect.poll(()=>submitted).not.toBeNull();
  expect(submitted).toMatchObject({checkpoint_id:checkpoint.id,speed:1.15,generation:{...generation,num_step:16},samples:saved.samples});
});

test('Simple memory changes retain an unsaved Advanced CPU-thread draft',async({page})=>{
  await mockHeart(page);
  const settings={speech_mode:'auto',ai_mode:'auto',idle_minutes:7,ai_cpu_threads:0,speech_cpu_mode:'auto',speech_cpu_threads:0};
  const snapshot={settings,speech:{loaded:false,busy:false,device:'cpu'},ai:{model_loaded:false,busy:false,model_id:null,worker_running:false},busy:false,cpu_count:8};
  let submitted:typeof settings|null=null;
  await page.route(`${HEART}/api/settings/model-memory**`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(route.request().method()==='PUT'){submitted=route.request().postDataJSON();Object.assign(settings,submitted);}
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(snapshot)});
  });
  await page.goto('/settings/#model-memory');await mode(page,'Advanced').click();
  const panel=page.getByRole('region',{name:'Model memory and speed',exact:true});
  await panel.getByText('Advanced AI CPU options',{exact:true}).click();
  await panel.getByRole('spinbutton',{name:'AI CPU threads',exact:true}).fill('3');
  await mode(page,'Simple').click();
  await expect(panel.getByRole('spinbutton',{name:'AI CPU threads',exact:true})).toBeHidden();
  await expect(panel.getByRole('button',{name:'Free up memory',exact:true})).toBeVisible();
  await panel.getByRole('combobox',{name:'Speech model memory',exact:true}).selectOption('cold');
  await panel.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect.poll(()=>submitted?.ai_cpu_threads).toBe(3);
  expect(submitted).toMatchObject({speech_mode:'cold',idle_minutes:7,ai_cpu_threads:3});
  await mode(page,'Advanced').click();
  await expect(panel.getByRole('spinbutton',{name:'AI CPU threads',exact:true})).toHaveValue('3');
});

test('Simple training explains reference cloning and Advanced restores the same dataset workflow',async({page})=>{
  await mockHeart(page);await page.goto('/training/');await mode(page,'Simple').click();
  await expect(page.getByText('Fine-tuning is available in Advanced view',{exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Build your voice dataset',exact:true})).toBeHidden();
  await mode(page,'Advanced').click();
  await expect(page.getByRole('heading',{name:'Build your voice dataset',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Choose your recordings',exact:true})).toBeVisible();
});
