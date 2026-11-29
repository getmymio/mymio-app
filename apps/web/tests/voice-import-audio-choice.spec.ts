import {expect,test} from '@playwright/test';
import {mockVoiceImport} from './voice-import-fixture';
import {silentWav} from './heart-fixture';
const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('the reference editor shows the possible language change on both time scales',async({page})=>{
  const fixture=await mockVoiceImport(page);
  Object.assign(fixture.record.candidates[0],{
    language_id:null,language_mixed:true,language_spans:[
      {start:.60,end:3.72,language_id:'pl',resolution:'speech-supported window'},
      {start:4.10,end:8.55,language_id:'en',resolution:'speech-supported window'},
    ],
  });
  await page.goto(prefix+'/voices/import/?import=import-1');
  const fullResults=page.locator('.voice-import-full-results');
  await fullResults.locator(':scope > summary').click();
  const candidate=fullResults.getByRole('article',{name:'Imported sample clip-a',exact:true});
  await candidate.getByText('Possible language change',{exact:true}).click();
  await expect(candidate.getByText('Polish · 0.60–3.72 seconds in this import (2:00.60–2:03.72 in the source)',{exact:true})).toBeVisible();
  await expect(candidate.getByText('English · 4.10–8.55 seconds in this import (2:04.10–2:08.55 in the source)',{exact:true})).toBeVisible();
});


for(const mode of ['simple','advanced'] as const){
  test(`returns to source selection after removing a published workspace in ${mode} view`,async({page})=>{
    const fixture=await mockVoiceImport(page);
    await page.addInitScript(value=>localStorage.setItem('mymio-interface-mode',value),mode);
    await page.goto(prefix+'/voices/import/');
    await page.getByRole('textbox',{name:'YouTube video link'}).fill(fixture.source.url);
    await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
    await expect.poll(()=>fixture.publicationCount).toBe(1);
    await page.getByText(/^Saved imports on this computer/).click();
    await page.getByRole('button',{name:'Remove import import-1',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'Remove this import workspace?'});
    await dialog.getByRole('button',{name:'Remove import workspace',exact:true}).click();
    await expect(page.getByRole('region',{name:'Choose a recording'})).toBeVisible();
    await expect(page.getByRole('textbox',{name:'YouTube video link'})).toHaveValue('');
    expect(fixture.removeCount).toBe(1);
  });
}

test('listens to one microphone and submits that exact selection and range',async({page})=>{
  const fixture=await mockVoiceImport(page);
  Object.assign(fixture.source,{audio_tracks:[{index:0,channels:1,language:'pl',format_id:'pl-audio'},{index:1,channels:2,language:'en',format_id:'en-audio'}]});
  let audition='';
  await page.route('**/sources/*/audition?**',route=>{
    audition=route.request().url();
    return route.fulfill({contentType:'audio/wav',body:silentWav(1)});
  });
  await page.goto(prefix+'/voices/import/');
  await page.getByRole('textbox',{name:'YouTube video link'}).fill(fixture.source.url);
  await page.getByRole('button',{name:'Check audio tracks and microphones'}).click();
  await expect(page.getByRole('combobox',{name:'Audio track',exact:true})).toHaveValue('');
  await expect(page.getByRole('button',{name:'Find and create voices',exact:true})).toBeDisabled();
  await page.getByRole('combobox',{name:'Audio track',exact:true}).selectOption('1');
  await page.getByRole('combobox',{name:'Microphone channel',exact:false}).selectOption('right');
  await page.getByRole('region',{name:'Choose a recording',exact:true}).getByText('Choose a different range (optional)',{exact:true}).click();
  await page.getByRole('spinbutton',{name:'Import end seconds',exact:true}).fill('2');
  await page.getByRole('button',{name:'Listen from',exact:false}).click();
  await expect.poll(()=>audition).toContain('end=2&audio_track=1&audio_channel=right&audio_format=en-audio');
  await page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks'}).uncheck();
  await page.getByRole('button',{name:'Find voice samples',exact:true}).click();
  await expect.poll(()=>fixture.requests.find(row=>row.path.endsWith('/prepare'))?.body)
    .toMatchObject({source_id:fixture.source.id,audio_track:1,audio_channel:'right',audio_format:'en-audio',start:0,end:2});
});

test('previews a single mono audio track before analysing',async({page})=>{
  const fixture=await mockVoiceImport(page);
  Object.assign(fixture.source,{audio_tracks:[{index:0,channels:1,language:'pl',format_id:'mono-pl'}]});
  let previewRequested=false;
  await page.route('**/sources/*/audition?**',route=>{
    previewRequested=true;
    return route.fulfill({contentType:'audio/wav',body:silentWav(1)});
  });
  await page.goto(prefix+'/voices/import/');
  await page.getByRole('textbox',{name:'YouTube video link'}).fill(fixture.source.url);
  await page.getByRole('button',{name:'Check audio tracks and microphones'}).click();
  await page.getByRole('button',{name:'Listen from',exact:false}).click();
  await expect.poll(()=>previewRequested).toBe(true);
  expect(fixture.requests.some(row=>row.path.endsWith('/prepare'))).toBe(false);
});

test('reopens a retained passage without transcription and stages an excerpt for listening review',async({page})=>{
  const fixture=await mockVoiceImport(page);
  fixture.record.candidates=[];
  fixture.record.passages=[{id:'kept',start:0,end:12,audio_url:'/api/voice-import/imports/import-1/audio?kind=passage&id=kept'}];
  let submitted:Record<string,unknown>|null=null;
  await page.route('**/passages/kept/excerpt',route=>{
    submitted=route.request().postDataJSON();
    return route.fulfill({status:201,headers:{'Access-Control-Allow-Origin':'*'},json:{...fixture.record,revision:2}});
  });
  await page.goto(prefix+'/voices/import/');
  await page.getByRole('textbox',{name:'YouTube video link'}).fill(fixture.source.url);
  await page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks'}).uncheck();
  await page.getByRole('button',{name:'Find voice samples',exact:true}).click();
  const form=page.getByRole('region',{name:'Recover retained speech'});
  await expect(form.getByLabel('Listen to retained passage')).toBeVisible();
  await form.getByLabel('Words in this excerpt').fill('Cześć wszystkim.');
  await form.getByRole('combobox',{name:'Speech language',exact:true}).selectOption('pl');
  await form.getByRole('button',{name:'Add my transcribed excerpt'}).click();
  await expect.poll(()=>submitted).toMatchObject({language_id:'pl',transcript:'Cześć wszystkim.',start:0,end:8,retry_transcription:false});
  await expect(form.getByRole('status')).toContainText('Excerpt added');
  expect(fixture.publicationCount).toBe(0);
});
