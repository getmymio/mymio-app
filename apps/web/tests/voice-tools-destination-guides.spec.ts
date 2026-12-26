import {expect,test,type Locator,type Page} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mockModelCatalog} from './model-hub-fixture';

const live=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const studio=live?'/studio/editor/':'/studio/';

async function checkGuide(page:Page,opener:Locator,id:string,example?:string){
  await opener.click();
  const dialog=page.locator('dialog[open][aria-labelledby="screen-walkthrough-title"]');
  await expect(dialog.locator('.screen-tour')).toHaveAttribute('data-tour',id);
  const art=dialog.locator('.workspace-art-stage');
  await expect(art).toBeVisible();
  if(example)await expect(art).toHaveAttribute('aria-description',new RegExp(example));
  await dialog.getByRole('button',{name:'Close walkthrough',exact:true}).click();
  await expect(opener).toBeFocused();
}

test('each model availability view and catalog dialog teaches its own task without checking or downloading weights',async({page})=>{
  test.setTimeout(90000);
  const heart=await mockModelCatalog(page);
  await page.goto(live+'/models/');
  const launch=page.locator('main').getByRole('button',{name:'Show me how',exact:true});
  const availability=page.getByRole('group',{name:'Model availability'});
  await checkGuide(page,launch,'speech-models');
  for(const [name,id] of [
    ['All weights','all'],['Ready choices','usable'],['On this device','installed'],['Ready to download','downloadable'],
    ['Needs review','review'],['Unavailable','unavailable'],
  ]){
    await availability.getByRole('button',{name:new RegExp('^'+name)}).click();
    await checkGuide(page,launch,'models-availability-'+id);
  }
  await availability.getByRole('button',{name:/^All weights/}).click();
  await checkGuide(page,launch,'models-availability-all');

  for(const [button,dialogName,id] of [
    ['Browse languages','Browse languages','models-browse-languages'],
    ['Add model','Add a model from a link','models-add-link'],
    ['Catalog tools','Catalog tools','models-catalog-tools'],
    ['Model details','Model details · OmniVoice','models-weight-details'],
  ]){
    const open=button==='Model details'
      ?page.getByRole('article',{name:'Weight OmniVoice',exact:true}).getByRole('button',{name:/Model details/i})
      :page.getByRole('button',{name:button,exact:true});
    await open.click();
    const editor=page.getByRole('dialog',{name:dialogName,exact:true});
    await checkGuide(page,editor.getByRole('button',{name:'Show me how',exact:true}),id);
    await editor.getByRole('button',{name:'Close dialog',exact:true}).click();
    await expect(editor).toHaveCount(0);
  }
  expect(heart.downloads).toEqual([]);
  expect(heart.refreshes).toEqual([]);
  expect(heart.verifications).toEqual([]);
});

test('training route selection follows record, upload, aligned import and the four wizard stages',async({page})=>{
  test.setTimeout(90000);
  const heart=await mockHeart(page,{interfaceMode:'advanced'});
  await page.goto(live+'/fine-tuning/');
  const launch=page.locator('main').getByRole('button',{name:'Show me how',exact:true});
  await checkGuide(page,launch,'training-recordings');
  const routes=page.getByRole('group',{name:'Add training recordings'});
  await routes.getByRole('button',{name:'Record short clips'}).click();
  await checkGuide(page,launch,'training-record','English');
  await routes.getByRole('button',{name:'Upload WAV files'}).click();
  await checkGuide(page,launch,'training-upload','Alex / English');
  const aligned=page.locator('.training-aligned-route');
  await aligned.locator('summary').first().click();
  await checkGuide(page,launch,'training-aligned-import','morning.wav');
  await routes.getByRole('button',{name:'Record short clips'}).click();
  await checkGuide(page,launch,'training-record');
  await expect(aligned).toHaveAttribute('open','');
  for(const [name,id] of [['Training setup','setup'],['Training sessions','sessions'],['Evaluate voice','evaluate']]){
    await page.getByRole('navigation',{name:'Fine-tuning steps'}).getByRole('button',{name:new RegExp(name)}).click();
    await checkGuide(page,launch,'training-'+id);
  }
  expect(heart.requests).toEqual([]);
});

test('Studio task links and project dialogs keep distinct animations and the real project draft',async({page})=>{
  test.setTimeout(90000);
  const heart=await mockHeart(page,{interfaceMode:'advanced'});
  await page.goto(studio+'?tool=voiceover');
  const launch=page.locator('main > .interface-view-bar').getByRole('button',{name:'Show me how',exact:true});
  const script=page.getByRole('textbox',{name:'Script',exact:true});
  await checkGuide(page,launch,'studio-edit-advanced');
  await page.getByRole('button',{name:'Script editor',exact:true}).click();
  await checkGuide(page,launch,'studio-script-editor','The city is waking up.');
  await script.fill('Miasto powoli się budzi.');
  await page.getByRole('button',{name:'Next: choose your voice',exact:true}).click();
  await checkGuide(page,launch,'studio-choose-project-voice','Alex · Everyday');
  await page.getByRole('button',{name:/Subtitle blocks/}).click();
  await checkGuide(page,launch,'studio-blocks');
  for(const [name,id] of [['Project settings','studio-project-settings'],['Speaking styles','studio-speaking-styles']]){
    await page.getByRole('button',{name,exact:true}).click();
    const editor=page.getByRole('dialog',{name,exact:true});
    await checkGuide(page,editor.getByRole('button',{name:'Show me how',exact:true}),id);
    await editor.getByRole('button',{name:'Close dialog',exact:true}).click();
  }
  await page.getByRole('button',{name:'Script editor',exact:true}).click();
  await checkGuide(page,launch,'studio-script-editor');
  await expect(script).toHaveValue('Miasto powoli się budzi.');
  expect(heart.requests).toEqual([]);
});
