import {expect,test,type Page} from '@playwright/test';
import {silentWav} from './heart-fixture';
import {mockVoiceImport} from './voice-import-fixture';
import {voice} from './voice-import-completion-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const library=app+'/voices/';
const sources=(page:Page)=>page.locator('#add-voice-sources');
const mediaTab=(page:Page)=>sources(page).getByRole('tab',{name:'YouTube / media',exact:true});
const wavTab=(page:Page)=>sources(page).getByRole('tab',{name:'Upload WAV',exact:true});

test('Add voice offers three keyboard-accessible sources and loads import tools only when opened',async({page})=>{
  const fixture=await mockVoiceImport(page);
  fixture.heart.profiles.push({id:'returning',name:'Existing narrator',checkpoint_id:'omnivoice',reference_id:'ref-test',speed:1});
  const reads:string[]=[];
  page.on('request',request=>{if(request.method()==='GET'&&request.url().includes('/api/voice-import/'))reads.push(request.url());});
  await page.goto(library);
  await expect(page.getByRole('article',{name:'Voice profile Existing narrator'})).toBeVisible();
  await expect(page.getByRole('link',{name:'Import YouTube / media'})).toHaveCount(0);
  await page.locator('#voice-library-tab-create').click();
  const tabs=sources(page);
  const record=tabs.getByRole('tab',{name:'Record microphone',exact:true});
  await expect(record).toHaveAttribute('aria-selected','true');
  await expect(tabs.getByRole('tab')).toHaveCount(3);
  await expect(page.getByRole('button',{name:'Record your voice',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Choose WAV file',exact:true})).toBeHidden();
  await record.focus();
  await record.press('ArrowRight');
  await expect(wavTab(page)).toBeFocused();
  await expect(wavTab(page)).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('button',{name:'Choose WAV file',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Record your voice',exact:true})).toBeHidden();
  expect(reads).toEqual([]);
  await wavTab(page).press('ArrowRight');
  await expect(mediaTab(page)).toBeFocused();
  await expect(mediaTab(page)).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('textbox',{name:'YouTube video link'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Record your voice',exact:true})).toBeHidden();
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toBeHidden();
  await expect.poll(()=>reads.some(url=>url.endsWith('/config'))).toBe(true);
  await mediaTab(page).press('Home');
  await expect(record).toBeFocused();
  await expect(record).toHaveAttribute('aria-selected','true');
  expect(fixture.requests).toEqual([]);
  expect(fixture.heart.profiles.map(profile=>profile.name)).toEqual(['Existing narrator']);
});

test('switching between an unsaved WAV and a media import preserves the selected file, transcript and link',async({page})=>{
  const fixture=await mockVoiceImport(page);
  await page.goto(library+'?section=create&source=upload');
  await expect(wavTab(page)).toHaveAttribute('aria-selected','true');
  const choose=page.waitForEvent('filechooser');
  await page.getByRole('button',{name:'Choose WAV file',exact:true}).click();
  await (await choose).setFiles({name:'saved-take.wav',mimeType:'audio/wav',buffer:silentWav()});
  const transcript=page.getByRole('textbox',{name:'What does the recording say?',exact:true});
  await transcript.fill('Moja pierwsza próbka.');
  await mediaTab(page).click();
  const link=page.getByRole('textbox',{name:'YouTube video link',exact:true});
  await link.fill(fixture.source.url);
  const local=page.getByRole('button',{name:'Upload audio or video',exact:true});
  await local.click();
  await page.getByLabel('Import audio or video file',{exact:true}).setInputFiles({name:'interview.wav',mimeType:'audio/wav',buffer:silentWav()});
  await page.getByRole('button',{name:'YouTube link',exact:true}).click();
  await expect(link).toHaveValue(fixture.source.url);
  await wavTab(page).click();
  await expect(transcript).toHaveValue('Moja pierwsza próbka.');
  await expect(page.getByText('saved-take.wav',{exact:true})).toBeVisible();
  await mediaTab(page).click();
  await expect(link).toHaveValue(fixture.source.url);
  await local.click();
  await expect(page.getByLabel('Selected import target')).toContainText('interview.wav');
  expect(fixture.requests).toEqual([]);
  expect(fixture.heart.requests).toEqual([]);
});

test('an older saved speaker link opens the matching Add voice review with its language and anchor',async({page})=>{
  const fixture=await mockVoiceImport(page);
  fixture.record.assessment!.per_voice=[voice()];
  await page.goto(library+'import/?import=import-1&persona=persona-1&language=pl#voice-extraction-persona-1-pl',{waitUntil:'commit'});
  await expect.poll(()=>{
    const url=new URL(page.url());
    return url.pathname===library&&url.searchParams.get('section')==='create'&&url.searchParams.get('source')==='media'
      &&url.searchParams.get('import')==='import-1'&&url.searchParams.get('persona')==='persona-1'&&url.searchParams.get('language')==='pl'
      &&url.hash==='#voice-extraction-persona-1-pl';
  }).toBe(true);
  await expect(page.locator('#voice-library-tab-create')).toHaveAttribute('aria-selected','true');
  await expect(mediaTab(page)).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('listitem',{name:'Completion for Persona 1 · Polish'})).toBeVisible();
  expect(fixture.prepareCount).toBe(0);
  expect(fixture.publicationCount).toBe(0);
});

test('returning to media shows the same in-progress job and its eventual review',async({page})=>{
  const fixture=await mockVoiceImport(page,{status:'running'});
  fixture.completeOnPoll=false;
  await page.goto(library+'?section=create&source=media');
  await page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks'}).uncheck();
  await page.getByRole('textbox',{name:'YouTube video link'}).fill(fixture.source.url);
  await page.getByRole('button',{name:'Find voice samples',exact:true}).click();
  await expect.poll(()=>fixture.prepareCount).toBe(1);
  await expect(page.getByRole('button',{name:'Cancel analysis',exact:true})).toBeVisible();
  await wavTab(page).click();
  await expect(page.getByRole('button',{name:'Choose WAV file',exact:true})).toBeVisible();
  await mediaTab(page).click();
  await expect(page.getByRole('button',{name:'Cancel analysis',exact:true})).toBeVisible();
  fixture.completeOnPoll=true;
  await expect(page.getByRole('heading',{name:'Review samples by persona and language'})).toBeVisible({timeout:15000});
  expect(fixture.prepareCount).toBe(1);
  expect(fixture.publicationCount).toBe(0);
});
