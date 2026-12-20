import {expect,test,type Locator,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {mockHeart} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {mockVoiceImport} from './voice-import-fixture';
import {voice} from './voice-import-completion-fixture';
import type {Profile} from '../src/lib/api';
import {creationSubtour,creationSubtourDemo} from '../src/lib/tours/creation-subtours';
import {creationDialogGuideId} from '../src/lib/tours/creation-navigation';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const guide=(page:Page)=>page.locator('dialog[open][aria-labelledby="screen-walkthrough-title"]');
async function replay(page:Page,scope:Locator,id:string){
  const button=scope.getByRole('button',{name:'Show me how',exact:true});
  await button.click();
  await expect(guide(page).locator('.screen-tour')).toHaveAttribute('data-tour',id);
  await expect(guide(page).getByRole('img')).toBeVisible();
  await guide(page).getByRole('button',{name:'Close walkthrough',exact:true}).click();
  await expect(button).toBeFocused();
}

test('the six private test option tabs and persona browser teach the selected operation',async({page})=>{
  const heart=await mockSpeechSandbox(page,{interfaceMode:'advanced'});
  heart.config.persona_presets=JSON.parse(readFileSync(resolve(__dirname,'../../../core/mymio_heart/sandbox_personas.json'),'utf8')).personas;
  await page.goto(prefix+'/sandbox/?tab=donation');
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  await message.fill('Mój prywatny szkic.');
  await page.getByRole('button',{name:'Options',exact:true}).click();
  const options=page.getByRole('dialog',{name:'Private test options',exact:true});
  for(const [label,id] of [['Voice & delivery','voice'],['Text & pronunciation','reading'],['Message filters','filters'],['Approval policy','review'],['Donation details','donor']]){
    await options.getByRole('tab',{name:label,exact:true}).click();
    await replay(page,options,'sandbox-options-'+id);
    await expect(options.getByRole('tab',{name:label,exact:true})).toHaveAttribute('aria-selected','true');
  }
  await options.getByRole('button',{name:'Done',exact:true}).click();
  await expect(message).toHaveValue('Mój prywatny szkic.');
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  await replay(page,page.locator('main'),'sandbox-overlay');
  await page.getByRole('button',{name:'Close preview',exact:true}).click();
  await replay(page,page.locator('main'),'sandbox-donation');
  await page.getByRole('tab',{name:'Personas',exact:true}).click();
  await page.getByRole('button',{name:'Options',exact:true}).click();
  await options.getByRole('tab',{name:'Persona & actions',exact:true}).click();
  await replay(page,options,'sandbox-options-persona');
  await options.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Choose a test persona',exact:true}).click();
  const picker=page.getByRole('dialog',{name:'Choose a test persona',exact:true});
  await replay(page,picker,'sandbox-character-browser');
  expect(heart.requests).toEqual([]);
  expect(heart.liveRequests).toEqual([]);
});

test('local media and both ZIP actions have their own guide and leave the library untouched',async({page})=>{
  const fixture=await mockVoiceImport(page);
  await page.goto(prefix+'/voices/import/');
  await replay(page,page.locator('main'),'voices-media');
  await page.getByRole('button',{name:'Upload audio or video',exact:true}).click();
  await replay(page,page.locator('main'),'voices-media-upload');
  await page.getByRole('button',{name:'YouTube link',exact:true}).click();
  await replay(page,page.locator('main'),'voices-media-youtube');
  expect(fixture.prepareCount).toBe(0);
  const heart=await mockHeart(page);
  heart.profiles.push({id:'guide-voice',name:'Library voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  await page.goto(prefix+'/voices/');
  await page.getByRole('button',{name:'Import / export ZIP',exact:true}).click();
  const transfer=page.getByRole('dialog',{name:'Import / export voices',exact:true});
  await transfer.getByRole('button',{name:'Export voices',exact:true}).click();
  await replay(page,transfer,'voices-package-export');
  await transfer.getByRole('button',{name:'Import voices',exact:true}).click();
  await replay(page,transfer,'voices-package-import');
  expect(heart.requests).toEqual([]);
});

test('the four local chant guides preview separate arrangements without making a mix',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  await page.goto(prefix+'/sandbox/?tab=tts');
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  await page.getByRole('button',{name:'Arrange a chant or crowd'}).click();
  const dialog=page.getByRole('dialog',{name:'Arrange a chant or crowd',exact:true});
  for(const mode of ['repeat','double','unison','response']){
    await dialog.getByRole('combobox',{name:'Arrangement',exact:true}).selectOption(mode);
    await replay(page,dialog,'sandbox-chant-'+mode);
  }
  await expect(dialog.getByRole('link',{name:'Download stereo WAV'})).toHaveCount(0);
  expect(fixture.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);
});

test('listening approval uses a reusable guide and keeps checks pending',async({page})=>{
  const fixture=await mockVoiceImport(page),row=voice();
  const profile:Profile={id:'personal-library-id',name:'A saved voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,
    import_completion:{import_id:fixture.record.id,persona_id:row.persona_id,language_id:row.language_id,completion:row.completion,readiness_score:row.readiness_score,next_action:row.next_action,blockers:[],profile_ids:['personal-library-id'],source_available:true,review_token:'current',review_revision:1,review:{reviewed:false,valid:false}}};
  fixture.heart.profiles.push(profile);
  await page.goto(prefix+'/voices/');
  await page.getByRole('button',{name:'Review this voice',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Review A saved voice',exact:true});
  await replay(page,dialog,'voices-import-listening-check');
  await expect(dialog.getByRole('button',{name:'Confirm this voice is ready',exact:true})).toBeDisabled();
  for(const check of await dialog.getByRole('checkbox').all())await expect(check).not.toBeChecked();
  expect(fixture.requests).toEqual([]);
});

test('each review issue category and secondary creation dialog has a complete illustrated sequence',()=>{
  const catalog=JSON.parse(readFileSync(resolve(__dirname,'../../../core/mymio_heart/audio_review_issues.json'),'utf8')) as {groups:{id:string;label:string;issues:{label:string}[]}[]};
  for(const category of catalog.groups){
    const guide=creationSubtour('voices-review-'+category.id);
    expect(guide?.title).toContain(category.label.toLowerCase());
    expect(category.issues.map(item=>item.label)).toContain(guide?.steps[1].demo?.before);
    for(const step of guide!.steps)expect(creationSubtourDemo(guide!.id,step)?.example).toBeTruthy();
  }
  const emptyRoot={querySelector:()=>null} as unknown as ParentNode;
  for(const dialog of ['sandbox-presets-dialog','sandbox-examples-dialog','sandbox-inspection-dialog','sandbox-overlay-options-dialog','voice-generation-settings','processing-preset-create','processing-preset-edit','processing-preset-rename']){
    const guide=creationSubtour(creationDialogGuideId(dialog,emptyRoot));
    expect(guide,dialog).not.toBeNull();
    expect(new Set(guide!.steps.map(step=>creationSubtourDemo(guide!.id,step)?.example)).size,dialog).toBeGreaterThan(1);
  }
});
