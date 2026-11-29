import {expect,test} from '@playwright/test';
import {checkpoint,HEART,mockHeart,reference,silentWav} from './heart-fixture';
import {mockVoiceImport} from './voice-import-fixture';

const voices=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/voices/';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET, PATCH, OPTIONS'};

test('a first recording takes a mobile user from the empty library through WAV review to a testable voice',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:360,height:800});
  await page.route(HEART+'/api/references',route=>{
    if(route.request().method()==='GET'&&!heart.requests.some(row=>row.path==='/api/references'))return route.fulfill({headers,json:[]});
    return route.fallback();
  });
  await page.goto(voices);
  const guide=page.getByRole('list',{name:'Create your first voice'});
  await expect(guide.locator('[aria-current=step]')).toContainText('Record or upload');
  await page.getByRole('link',{name:'Choose a voice source'}).click();
  const capture=page.getByRole('region',{name:'Record or upload a voice'});
  await expect(page.getByRole('tab',{name:'Record microphone',exact:true})).toBeFocused();
  await expect(capture.getByRole('button',{name:'Record your voice'})).toBeEnabled();
  const volume=capture.getByRole('slider',{name:'Microphone volume'});
  await expect(volume).toBeHidden();
  const volumeOptions=capture.locator('summary').filter({hasText:'Microphone volume'});
  await volumeOptions.press('Enter');
  await expect(volume).toBeVisible();
  await volume.fill('1.1');
  await volumeOptions.press('Enter');
  await page.getByRole('tab',{name:'Upload WAV',exact:true}).click();
  await capture.locator('input[type=file]').setInputFiles({name:'everyday.wav',mimeType:'audio/wav',buffer:silentWav()});
  await expect(capture.getByRole('heading',{name:/Listen and check the words/})).toBeFocused();
  await expect(guide.locator('[aria-current=step]')).toContainText('Check the words');
  await capture.getByRole('textbox',{name:'What does the recording say?'}).fill('Cześć wszystkim.');
  await capture.getByRole('button',{name:'Save recording',exact:true}).click();
  await expect(guide.locator('[aria-current=step]')).toContainText('Save your voice');
  await capture.getByRole('link',{name:'Continue to voice profile'}).click();
  await page.getByRole('textbox',{name:'Voice name',exact:true}).fill('Everyday Polish');
  await page.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Everyday Polish is saved'})).toBeVisible();
  await expect(guide).toHaveCount(0);
  await expect(page.getByRole('link',{name:'Test this voice',exact:true})).toHaveAttribute('href',/\/sandbox\/\?voice=/);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('a first profile can reuse an existing recording without making another take',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.goto(voices);
  const guide=page.getByRole('list',{name:'Create your first voice'});
  await expect(guide.locator('[aria-current=step]')).toContainText('Save your voice');
  await page.getByRole('link',{name:'Use a saved recording',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toBeFocused();
  await expect(page.getByRole('combobox',{name:'Reference recording',exact:true})).toHaveValue(reference.id);
  await expect(guide.locator('[aria-current=step]')).toContainText('Save your voice');
  expect(heart.requests).toEqual([]);
});

test('a returning user goes straight from a blocked voice to the missing transcript',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'advanced'});
  heart.profiles.push({id:'missing-transcript',name:'Interview voice',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1});
  const recording={...reference,transcript:''};
  await page.route(HEART+'/api/references',route=>route.fulfill({headers,json:[recording]}));
  await page.route(HEART+'/api/references/'+reference.id,route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    expect(route.request().method()).toBe('PATCH');
    recording.transcript=route.request().postDataJSON().transcript;
    return route.fulfill({headers,json:recording});
  });
  await page.goto(voices);
  const card=page.getByRole('article',{name:'Voice profile Interview voice'});
  await expect(page.getByRole('list',{name:'Create your first voice'})).toHaveCount(0);
  await expect(card.getByRole('link',{name:'Test voice',exact:true})).toHaveCount(0);
  await card.getByRole('button',{name:'Add recording transcript'}).click();
  await expect(page.getByRole('tab',{name:/Recordings/})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('textbox',{name:'Exact recording transcript'})).toBeEditable();
  await expect(page.getByRole('textbox',{name:'Recording display name'})).toHaveValue(reference.name);
  await page.getByRole('textbox',{name:'Exact recording transcript'}).fill('Słucham was.');
  await page.getByRole('button',{name:'Save recording changes'}).click();
  await expect(page.getByText(/Recording details saved\./)).toBeVisible();
  await page.getByRole('tab',{name:/^Voices/}).click();
  await expect(card.getByRole('link',{name:'Test voice',exact:true})).toHaveAttribute('href',/\/sandbox\/\?voice=missing-transcript$/);
  expect(heart.requests).toEqual([]);
});

test('media import explains source errors beside the input and offers start before tool settings',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  const fixture=await mockVoiceImport(page);
  await page.goto(voices+'import/');
  const guide=page.getByRole('list',{name:'Voice import progress'});
  const link=page.getByRole('textbox',{name:'YouTube video link'});
  await link.fill('https://www.youtube.com/@creator');
  await link.press('Tab');
  await expect(link).toHaveAttribute('aria-invalid','true');
  await expect(guide.locator('[aria-current=step]')).toContainText('Needs attention');
  await expect(link).toHaveAccessibleDescription(/Open one video or Short and copy its link/);
  const start=page.getByRole('button',{name:'Find and create voices'});
  await expect(start).toBeDisabled();
  expect(fixture.requests).toEqual([]);
  await page.getByRole('button',{name:'Upload audio or video'}).click();
  const file=page.getByLabel('Import audio or video file');
  await file.setInputFiles({name:'empty.wav',mimeType:'audio/wav',buffer:Buffer.alloc(0)});
  await expect(file).toHaveAccessibleDescription(/file is empty/);
  await expect(start).toBeDisabled();
  await page.getByRole('button',{name:'YouTube link',exact:true}).click();
  await link.fill(fixture.source.url);
  await expect(start).toBeEnabled();
  expect(await start.evaluate(button=>Boolean(button.compareDocumentPosition(document.querySelector('.voice-import-tools')!)&Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await start.click();
  await expect(page.getByRole('heading',{name:/voice saved/i}).first()).toBeVisible();
  await expect(guide.getByRole('listitem').filter({hasText:'Done'})).toHaveCount(4);
  await page.reload();
  await expect(page.getByRole('heading',{name:/voice saved/i}).first()).toBeVisible();
  await expect(guide.getByRole('listitem').filter({hasText:'Done'})).toHaveCount(4);
  expect(fixture.prepareCount).toBe(1);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('retrying an interrupted media import shows processing, then hands the clips back for review',async({page})=>{
  const fixture=await mockVoiceImport(page,{status:'failed'});
  fixture.completeOnPoll=false;
  fixture.record.error='The recording could not be read.';
  await page.goto(voices+'import/');
  await page.getByRole('textbox',{name:'YouTube video link'}).fill(fixture.source.url);
  await page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks'}).uncheck();
  await page.getByRole('button',{name:'Find voice samples',exact:true}).click();
  const step=page.getByRole('list',{name:'Voice import progress'}).locator('[aria-current=step]');
  await expect(step).toContainText('Needs attention');
  await expect(step).toContainText('Retry this import');
  await page.getByRole('button',{name:'Retry this import'}).click();
  await expect(step).toHaveClass(/pg-working/);
  await expect(step).toContainText('Find voice samples');
  fixture.completeOnPoll=true;
  await page.getByRole('button',{name:'Refresh saved import'}).click();
  await expect(step).toContainText('Check results');
  expect(fixture.publicationCount).toBe(0);
});
