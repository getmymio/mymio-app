import {test,expect,type Page} from '@playwright/test';
import {mockVoiceImport} from './voice-import-fixture';
import {silentWav} from './heart-fixture';
import {copyImport,type ImportCandidate} from '../src/lib/voice-import';

test('continues the second speaker after automatic publication and auditions voice defaults',async({page})=>{
  const fixture=await mockVoiceImport(page);
  await open(page,{automatic:true});
  await page.getByRole('textbox',{name:'YouTube video link'}).fill(fixture.source.url);
  await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
  await page.getByRole('button',{name:'Continue reviewing 1 speaker',exact:true}).click();
  const focused=page.getByRole('region',{name:'Focused reference',exact:true});
  await expect(focused).toContainText('Persona 2');
  await focused.getByRole('checkbox',{name:'Select sample clip-b'}).check();
  await focused.getByRole('checkbox',{name:'Confirm sample clip-b was reviewed'}).check();
  await page.getByRole('button',{name:'Save review changes',exact:true}).click();
  await expect(page.getByRole('button',{name:'Save review changes',exact:true})).toBeDisabled();
  await focused.getByRole('button',{name:'Test this reference privately'}).click();
  await page.getByRole('button',{name:'Generate private voice test'}).click();
  await expect(page.locator('audio[aria-label="Private imported voice test"]')).toBeVisible();
  await page.getByRole('combobox',{name:'Test quality'}).selectOption('voice');
  await page.getByRole('button',{name:'Generate private voice test'}).click();
  const comparison=page.getByRole('group',{name:'Compare voice tests'});
  await expect(comparison.locator('audio')).toHaveCount(3);
  await expect(comparison.locator('audio[aria-label="Voice generation settings"]')).toBeVisible();
  expect(fixture.requests.filter(r=>r.path.endsWith('/preview')).at(-1)?.body).toMatchObject({candidate_id:'clip-b',quality:'voice',default_language:'en'});
  await page.getByRole('button',{name:'Create selected voices',exact:true}).click();
  await expect(page.getByRole('heading',{name:'2 voices saved'})).toBeVisible();
  expect(fixture.requests.find(r=>r.path.endsWith('/publish'))?.body?.selected_ids).toEqual(['clip-b']);
  await expect(page.getByRole('button',{name:'Continue reviewing 1 speaker'})).toHaveCount(0);
});

test.setTimeout(45000);

test('compares a media reference before saving its recording level with the review',async({page})=>{
  const fixture=await mockVoiceImport(page);
  let auditionCount=0;
  await page.route('**/candidates/clip-a/loudness-audition',route=>{
    auditionCount++;
    return route.fulfill({contentType:'audio/wav',headers:{'Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'X-Mymio-Gain-Db','X-Mymio-Gain-Db':'6'},body:silentWav()});
  });
  await open(page);await analyse(page);
  const panel=page.getByRole('region',{name:'Focused reference',exact:true});
  await panel.getByText('Recording level',{exact:true}).click();
  expect(auditionCount).toBe(0);
  await panel.getByRole('button',{name:'Compare recording levels'}).click();
  const choice=panel.getByRole('checkbox',{name:'Use the louder recording for this voice'});
  await expect(choice).not.toBeChecked();await choice.check();
  await page.getByRole('button',{name:'Save review changes',exact:true}).click();
  await expect(page.getByRole('button',{name:'Save review changes',exact:true})).toBeDisabled();
  const review=fixture.requests.filter(row=>row.path.endsWith('/review')).at(-1);
  expect(review?.body).toMatchObject({candidates:expect.arrayContaining([expect.objectContaining({id:'clip-a',louder_reference:true})])});
  expect(fixture.publicationCount).toBe(0);
});
async function open(page:Page,{automatic=false}:{automatic?:boolean}={}){await page.goto('/voices/import/');await expect(page.getByRole('heading',{name:'Create voices from media',exact:true})).toBeVisible();if(!automatic)await page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks',exact:true}).uncheck();}
async function inspect(page:Page){await page.getByRole('textbox',{name:'YouTube video link',exact:true}).fill('https://www.youtube.com/watch?v=abcdefghijk');await page.getByRole('region',{name:'Choose a recording',exact:true}).getByText('Choose a different range (optional)',{exact:true}).click();await page.getByRole('button',{name:'Check recording and choose range',exact:true}).click();await expect(page.getByRole('spinbutton',{name:'Import end seconds',exact:true})).toHaveValue('90');}
async function analyse(page:Page){await inspect(page);await page.getByRole('spinbutton',{name:'Import start seconds',exact:true}).fill('120');await page.getByRole('spinbutton',{name:'Import end seconds',exact:true}).fill('150');await page.getByRole('button',{name:'Find voice samples',exact:true}).click();await expect(page.getByRole('heading',{name:'Review samples by persona and language',exact:true})).toBeVisible();}
async function reviewFirst(page:Page){await page.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true}).check();await page.getByRole('button',{name:'Save review changes',exact:true}).click();await expect(page.getByRole('button',{name:'Save review changes',exact:true})).toBeDisabled();}

test('does not download tools or media until asked, validates range and groups measured results',async({page})=>{
  const fixture=await mockVoiceImport(page);await page.goto('/voices/');expect(fixture.requests).toEqual([]);await page.locator('#voice-library-tab-create').click();await page.getByRole('tab',{name:'YouTube / media',exact:true}).click();await page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks',exact:true}).uncheck();await inspect(page);
  expect(fixture.inspectCount).toBe(1);expect(fixture.installCount).toBe(0);expect(fixture.publicationCount).toBe(0);
  const rangeEnd=page.getByRole('spinbutton',{name:'Import end seconds',exact:true});
  const submit=page.getByRole('button',{name:'Find voice samples',exact:true});
  await rangeEnd.fill('361');await expect(submit).toBeDisabled();
  await expect(rangeEnd.or(submit).first()).toHaveAccessibleName('Import end seconds');
  await expect(page.locator('.voice-import-source-card [role="status"]')).toContainText('Select up to 6 minutes.');
  await page.getByRole('spinbutton',{name:'Import start seconds',exact:true}).fill('120');await page.getByRole('spinbutton',{name:'Import end seconds',exact:true}).fill('330');
  await expect(page.getByText('This longer clip may take considerably longer to analyse on your computer.',{exact:true})).toBeVisible();
  await page.getByRole('spinbutton',{name:'Import end seconds',exact:true}).fill('150');await page.getByRole('button',{name:'Find voice samples',exact:true}).click();
  await expect(page.getByRole('region',{name:'Review inbox',exact:true})).toContainText('Persona 1');await expect(page.getByRole('region',{name:'Review inbox',exact:true})).toContainText('Persona 2');await expect(page.getByRole('region',{name:'Focused reference',exact:true}).getByRole('article')).toHaveCount(1);
  await page.locator('.voice-import-full-results > summary').click();await expect(page.getByRole('checkbox',{name:'Select sample crowd',exact:true})).toBeDisabled();await expect(page.getByRole('button',{name:'Create selected voices',exact:true})).toBeDisabled();
  await page.locator('.voice-import-source-evidence > summary').click();await expect(page.getByRole('region',{name:'Imported audio timeline',exact:true})).toBeVisible();
  const start=fixture.requests.find(row=>row.path.endsWith('/prepare')&&row.method==='POST')!.body!;expect(start).toMatchObject({source_id:'source-1',start:120,end:150,options:{asr_model:'base',language:'auto'}});expect(String(start.request_id)).toMatch(/^[a-f0-9]{32}$/);
  expect(await page.locator('audio[autoplay]').count()).toBe(0);expect(fixture.publicationCount).toBe(0);
});

test('exact transcript review and private preview precede explicit idempotent voice creation',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page);await analyse(page);
  await page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true}).fill('Cześć wszystkim! Dziękuję za super stream.');
  await page.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true}).check();
  fixture.saveError='Another tab changed this review. Your draft stays here.';await page.getByRole('button',{name:'Save review changes',exact:true}).click();await expect(page.getByRole('alert').filter({hasText:'Another tab'})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true})).toHaveValue('Cześć wszystkim! Dziękuję za super stream.');
  fixture.saveError='';await page.getByRole('button',{name:'Save review changes',exact:true}).click();await expect(page.getByRole('button',{name:'Save review changes',exact:true})).toBeDisabled();
  const body=fixture.requests.filter(row=>row.path.endsWith('/review')).at(-1)!.body!;expect(JSON.stringify(body)).not.toContain('quality');expect(JSON.stringify(body)).not.toContain('classification');
  await page.locator('.voice-import-preview > summary').click();await page.getByRole('combobox',{name:'Imported reference to test',exact:true}).selectOption('clip-a');await page.getByRole('textbox',{name:'Imported voice private test text',exact:true}).fill('To jest prywatna próba mojego głosu.');
  await page.getByRole('button',{name:'Generate private voice test',exact:true}).click();
  await expect(page.locator('audio[aria-label="Private imported voice test"]')).toBeVisible();expect(fixture.publicationCount).toBe(0);
  await page.getByRole('textbox',{name:'Voice name for persona-1',exact:true}).fill('Głos z nagrania');await page.getByRole('button',{name:'Create selected voices',exact:true}).click();
  await expect(page.getByRole('heading',{name:'1 voice saved',exact:true})).toBeVisible();expect(fixture.publicationCount).toBe(1);
  const request=fixture.requests.find(row=>row.path.endsWith('/publish'))!.body!;expect(request).toMatchObject({selected_ids:['clip-a'],profile_names:{'persona-1':'Głos z nagrania'},default_languages:{'persona-1':'pl'}});expect(String(request.request_id)).toMatch(/^[a-f0-9]{32}$/);
  expect(fixture.requests.some(row=>row.path.includes('/training'))).toBe(false);expect(await page.locator('audio[autoplay]').count()).toBe(0);
});

test('Unknown and mixed language cannot be published and persona edits retain immutable acoustic warnings',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page);await analyse(page);
  await page.getByRole('combobox',{name:'Language for sample clip-a',exact:true}).selectOption('mixed');await page.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true}).check();await page.getByRole('button',{name:'Save review changes',exact:true}).click();
  await expect(page.getByRole('button',{name:'Create selected voices',exact:true})).toBeDisabled();await expect(page.getByText('Confirm the language of every selected sample.',{exact:true})).toBeVisible();
  await page.getByRole('combobox',{name:'Language for sample clip-a',exact:true}).selectOption('pl');
  await page.getByRole('button',{name:'Check sample clip-b',exact:true}).click();await page.locator('.voice-import-speaker-options > summary').click();await page.getByRole('combobox',{name:'Merge focused speaker into',exact:true}).selectOption('persona-1');await expect(page.getByRole('region',{name:'Imported Persona 2',exact:true})).toHaveCount(0);
  await page.getByRole('article',{name:'Imported sample clip-b',exact:true}).locator('.voice-import-sample-options > summary').click();await page.getByRole('article',{name:'Imported sample clip-b',exact:true}).getByRole('button',{name:'Assign this phrase to a new persona',exact:true}).click();
  await expect(page.getByRole('region',{name:'Focused reference',exact:true})).toContainText('Persona 2');await page.getByRole('button',{name:'Save review changes',exact:true}).click();
  expect(fixture.record.candidates.find(row=>row.id==='crowd')!.classification).toBe('mixed');expect(fixture.record.personas).toHaveLength(2);expect(fixture.publicationCount).toBe(0);
});

test('one explicit start uploads the file, installs only required tools and keeps cancellation recoverable',async({page})=>{
  const fixture=await mockVoiceImport(page,{ready:false,status:'running'});fixture.completeOnPoll=false;await open(page);
  expect(fixture.installCount).toBe(0);expect(fixture.prepareCount).toBe(0);
  await page.getByRole('button',{name:'Upload audio or video',exact:true}).click();
  await page.locator('input[aria-label="Import audio or video file"]').setInputFiles({name:'Local Polish recording.wav',mimeType:'audio/wav',buffer:silentWav(2)});
  const start=page.getByRole('button',{name:'Install tools and find samples',exact:true});await expect(start).toBeDisabled();
  const consent=page.getByRole('checkbox',{name:'Install the required tools and continue',exact:true});
  const inspectTracks=page.getByRole('button',{name:'Check audio tracks and microphones',exact:true});
  await expect(consent.or(start).first()).toHaveAccessibleName('Install the required tools and continue');
  await expect(start.or(inspectTracks)).toHaveText([/Install tools and find samples/,/Check audio tracks and microphones/]);
  await consent.check();await start.click();
  await expect(page.getByRole('progressbar',{name:'Voice import analysis progress',exact:true})).toBeVisible();await expect(page.getByText('30% of this step complete',{exact:false})).toBeVisible();await expect(page.getByText('Time remaining is not available yet.',{exact:false})).toBeVisible();
  expect(fixture.uploadCount).toBe(1);expect(fixture.prepareCount).toBe(1);expect(fixture.inspectCount).toBe(0);
  expect(fixture.requests.find(row=>row.path.endsWith('/prepare'))!.body).toMatchObject({source_id:'source-1',start:0,end:90,install_missing:true,options:{asr_model:'base'}});
  expect(fixture.requests.some(row=>row.path.endsWith('/runtime/install'))).toBe(false);
  await page.getByRole('button',{name:'Cancel analysis',exact:true}).click();await expect(page.getByRole('button',{name:'Retry this import',exact:true})).toBeVisible();expect(fixture.publicationCount).toBe(0);
  fixture.completeOnPoll=true;await page.getByRole('button',{name:'Retry this import',exact:true}).click();await expect(page.getByRole('heading',{name:'Review samples by persona and language',exact:true})).toBeVisible();
});

test('an unconfirmed committed publication recovers after refresh without duplicating profiles',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page);await analyse(page);await reviewFirst(page);fixture.abortPublishAfterCommit=true;
  await page.getByRole('button',{name:'Create selected voices',exact:true}).click();await expect(page.getByText('The previous create request is unconfirmed.',{exact:false})).toBeVisible();
  expect(fixture.publicationCount).toBe(1);await expect(page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Refresh saved import',exact:true}).click();await expect(page.getByRole('heading',{name:'1 voice saved',exact:true})).toBeVisible();expect(fixture.publicationCount).toBe(1);
});

test('mobile review draft restores and source workspace removal requires explicit confirmation',async({page})=>{
  const fixture=await mockVoiceImport(page);await page.setViewportSize({width:320,height:900});await open(page);await analyse(page);
  await page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true}).fill('Zażółć gęślą jaźń.');await page.reload();
  await expect(page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true})).toHaveValue('Zażółć gęślą jaźń.');await expect(page.getByText('Your unfinished review draft was restored.',{exact:false})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await page.getByRole('button',{name:'Discard review draft',exact:true}).click();await page.getByText(/^Saved imports on this computer/).click();await page.getByRole('button',{name:'Remove import import-1',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Remove this import workspace?',exact:true});await expect(dialog).toBeVisible();expect(fixture.removeCount).toBe(0);await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();
  await page.getByRole('button',{name:'Remove import import-1',exact:true}).click();await dialog.getByRole('button',{name:'Remove import workspace',exact:true}).click();await expect(dialog).not.toBeVisible();expect(fixture.removeCount).toBe(1);expect(fixture.publicationCount).toBe(0);
});

test('cleanup stays a derivative with matched-level playback and an explicit original/enhanced choice',async({page})=>{
  const fixture=await mockVoiceImport(page);fixture.config.runtime.models.find(row=>row.id==='dpdfnet')!.ready=true;
  await open(page);await analyse(page);
  const sample=page.getByRole('article',{name:'Imported sample clip-a',exact:true});await sample.locator('.voice-import-sample-options > summary').click();await sample.getByRole('button',{name:'Create light-cleanup version',exact:true}).click();
  const original=sample.locator('audio[aria-label="Listen to imported sample clip-a"]'),enhanced=sample.locator('audio[aria-label="Enhanced version of sample clip-a"]');
  await expect(enhanced).toBeVisible();expect(await original.evaluate((element:HTMLAudioElement)=>element.volume)).toBe(1);expect(await enhanced.evaluate((element:HTMLAudioElement)=>element.volume)).toBe(.5);
  const levels=sample.getByRole('checkbox',{name:'Match playback levels for comparison'});
  await levels.uncheck();await expect.poll(()=>enhanced.evaluate((element:HTMLAudioElement)=>element.volume)).toBe(1);
  await levels.check();await expect.poll(()=>enhanced.evaluate((element:HTMLAudioElement)=>element.volume)).toBe(.5);
  expect(fixture.publicationCount).toBe(0);await expect(sample.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true})).not.toBeChecked();
  await sample.getByRole('combobox',{name:'Version for sample clip-a',exact:true}).selectOption('original');await sample.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true}).check();
  await page.getByRole('button',{name:'Save review changes',exact:true}).click();await expect(page.getByRole('button',{name:'Save review changes',exact:true})).toBeDisabled();
  expect(fixture.record.candidates.find(row=>row.id==='clip-a')!.variant).toBe('original');expect(fixture.requests.find(row=>row.path.endsWith('/enhance'))!.body).toEqual({candidate_id:'clip-a',strength:12});
});

test('adjusted boundaries require another listening check after the saved audio is recut',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page);await analyse(page);
  await page.getByRole('article',{name:'Imported sample clip-a',exact:true}).locator('.voice-import-sample-options > summary').click();await page.getByRole('spinbutton',{name:'Start for sample clip-a',exact:true}).fill('1');
  await page.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true}).check();await page.getByRole('button',{name:'Save review changes',exact:true}).click();
  await expect(page.getByText('New sample boundaries saved.',{exact:false})).toBeVisible();
  await expect(page.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true})).not.toBeChecked();await expect(page.getByRole('button',{name:'Create selected voices',exact:true})).toBeDisabled();
  await reviewFirst(page);await expect(page.getByRole('button',{name:'Create selected voices',exact:true})).toBeEnabled();
  expect(fixture.record.candidates[0].source_start).toBe(121);expect(fixture.publicationCount).toBe(0);
});

test('unused inspected sources can be reused or explicitly discarded without creating a voice',async({page})=>{
  const fixture=await mockVoiceImport(page);await page.setViewportSize({width:320,height:900});await open(page);
  await page.locator('.voice-import-sources-history > summary').click();
  await page.getByRole('button',{name:'Use source',exact:true}).click();await expect(page.locator('.voice-import-source-card > strong')).toHaveText('Local interview fixture');expect(fixture.inspectCount).toBe(0);
  await page.getByRole('button',{name:'Remove unused source source-1',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Discard this unused source?',exact:true});await expect(dialog).toBeVisible();expect(fixture.removeSourceCount).toBe(0);
  await dialog.getByRole('button',{name:'Keep source',exact:true}).click();await expect(dialog).not.toBeVisible();expect(fixture.removeSourceCount).toBe(0);
  await page.getByRole('button',{name:'Remove unused source source-1',exact:true}).click();await dialog.getByRole('button',{name:'Discard unused source',exact:true}).click();
  await expect(dialog).not.toBeVisible();expect(fixture.removeSourceCount).toBe(1);expect(fixture.publicationCount).toBe(0);expect(fixture.sources).toEqual([]);
  await expect(page.getByRole('button',{name:'Find voice samples',exact:true})).toBeEnabled();expect(fixture.prepareCount).toBe(0);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('the legacy media bookmark opens inside Add voice without downloading or saving',async({page})=>{
  const fixture=await mockVoiceImport(page);
  await page.goto('/voices/#create-voices-from-video');
  await expect(page).toHaveURL(url=>url.pathname==='/voices/'&&url.searchParams.get('section')==='create'&&url.searchParams.get('source')==='media');
  await expect(page.locator('#voice-library-tab-create')).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('tab',{name:'YouTube / media',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('heading',{name:'Create voices from media',exact:true})).toBeVisible();
  await page.locator('#voice-library-tab-voices').click();
  await expect(page.locator('#voice-library-tab-voices')).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('textbox',{name:'YouTube video link'})).toBeHidden();
  expect(fixture.prepareCount).toBe(0);expect(fixture.inspectCount).toBe(0);expect(fixture.uploadCount).toBe(0);expect(fixture.installCount).toBe(0);expect(fixture.publicationCount).toBe(0);expect(fixture.requests).toEqual([]);
});

test('pasting a link requires only Find voice samples before the guided final check',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page);await page.getByRole('textbox',{name:'YouTube video link',exact:true}).fill(fixture.source.url);
  await page.getByRole('button',{name:'Find voice samples',exact:true}).click();await expect(page.getByRole('region',{name:'Import outcome and next step',exact:true})).toBeVisible();
  expect(fixture.inspectCount).toBe(0);expect(fixture.prepareCount).toBe(1);expect(fixture.publicationCount).toBe(0);expect(fixture.requests.find(row=>row.path.endsWith('/prepare'))!.body).toMatchObject({url:fixture.source.url,install_missing:false,options:{asr_model:'base'}});
  await expect(page.getByRole('button',{name:'Create selected voices',exact:true})).toBeDisabled();await page.getByRole('button',{name:'Check sample clip-a',exact:true}).click();await expect(page.getByRole('article',{name:'Imported sample clip-a',exact:true})).toBeFocused();
  expect(await page.locator('audio[autoplay]').count()).toBe(0);
});

test('final automatic-check consent creates only server-recommended references without falsifying listening review',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page);await page.getByRole('textbox',{name:'YouTube video link',exact:true}).fill(fixture.source.url);await page.getByRole('button',{name:'Find voice samples',exact:true}).click();
  await page.getByRole('button',{name:'Continue to create voices',exact:true}).click();await expect(page.getByRole('button',{name:'Create selected voices',exact:true})).toBeDisabled();
  await page.getByRole('checkbox',{name:'Use automatic checks for the recommended samples',exact:true}).check();await page.getByRole('button',{name:'Create selected voices',exact:true}).click();
  await expect(page.getByRole('heading',{name:'1 voice saved',exact:true})).toBeVisible();expect(fixture.record.candidates[0].reviewed).toBe(false);expect(fixture.requests.find(row=>row.path.endsWith('/publish'))!.body).toMatchObject({accept_automated:true,selected_ids:['clip-a']});
  await expect(page.getByText('Saved using automatic checks.',{exact:false})).toBeVisible();
});
test('the default one-start flow saves only technically ready voices and never claims human listening',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page,{automatic:true});const automatic=page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks',exact:true});await expect(automatic).toBeChecked();
  await page.getByRole('textbox',{name:'YouTube video link',exact:true}).fill(fixture.source.url);await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
  await expect(page.getByRole('heading',{name:'1 voice saved',exact:true})).toBeVisible();expect(fixture.requests.find(row=>row.path.endsWith('/prepare'))!.body!.create_automatically).toBe(true);expect(fixture.record.candidates.every(row=>!row.reviewed)).toBe(true);expect(fixture.record.candidates.find(row=>row.id==='crowd')!.selected).toBe(false);await page.locator('.voice-import-retained > summary').click();await expect(page.getByRole('link',{name:'Export audio, transcripts and results',exact:true})).toBeVisible();await expect(page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true})).toBeDisabled();await page.locator('.voice-import-fragments > summary').click();await expect(page.getByRole('checkbox',{name:'Select sample crowd',exact:true})).toBeDisabled();
});
test('a failed import retains stage history, diagnostic export and a direct retry action',async({page})=>{
  const fixture=await mockVoiceImport(page,{status:'failed'});fixture.record.error='The local analysis worker stopped.';await open(page);await page.getByRole('textbox',{name:'YouTube video link',exact:true}).fill(fixture.source.url);await page.getByRole('button',{name:'Find voice samples',exact:true}).click();
  await expect(page.getByRole('button',{name:'Retry this import',exact:true})).toBeVisible();await page.locator('.voice-import-activity > summary').click();await expect(page.getByRole('link',{name:'Download diagnostic report',exact:true})).toHaveAttribute('href',/\/imports\/import-1\/diagnostics$/);await expect(page.locator('.voice-import-activity')).toContainText('The local analysis worker stopped.');expect(fixture.publicationCount).toBe(0);
});

test('an automatically saved publication receipt resolves real library names and recovers failed reads without creating twice',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page,{automatic:true});let failProfiles=true;
  await page.route('**/api/profiles',async route=>{if(failProfiles&&route.request().method()==='GET'){await route.fulfill({status:503,headers:{'Access-Control-Allow-Origin':'*'},json:{detail:'Saved profile names could not be loaded.'}});return;}await route.fallback();});
  await page.getByRole('textbox',{name:'YouTube video link',exact:true}).fill(fixture.source.url);await page.getByRole('button',{name:'Find and create voices',exact:true}).click();
  await expect(page.getByRole('region',{name:'Saved voice result',exact:true})).toContainText('Voices were saved to your library');await expect(page.getByRole('button',{name:'Retry loading saved result',exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Create selected voices',exact:true})).toBeDisabled();
  expect(fixture.record.publication?.profile_ids).toEqual(['imported-profile']);expect(fixture.record.published).toBeUndefined();failProfiles=false;await page.getByRole('button',{name:'Retry loading saved result',exact:true}).click();
  await expect(page.getByRole('heading',{name:'1 voice saved',exact:true})).toBeVisible();expect(fixture.prepareCount).toBe(1);expect(fixture.publicationCount).toBe(1);expect(fixture.requests.some(row=>row.path.endsWith('/publish'))).toBe(false);
});

test('speech setup returns to Add voice with the media source selected',async({page})=>{
  await mockVoiceImport(page);let engineReady=false;
  await page.route('**/api/health',async route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{status:'ok',engine_available:engineReady,device:'cpu',training_available:false}}));
  await page.goto('/voices/import/');const repair=page.getByRole('link',{name:'Review setup',exact:true});await expect(repair).toHaveAttribute('href','/settings/?returnTo=%2Fvoices%2F%3Fsection%3Dcreate%26source%3Dmedia#workspace-status');engineReady=true;await repair.click();
  const back=page.getByRole('link',{name:'Return to your task',exact:true});await expect(back).toHaveAttribute('href','/voices/?section=create&source=media');await back.click();await expect(page.getByRole('heading',{name:'Create voices from media',exact:true})).toBeVisible();
});

test('changing media source clears unrelated URL errors and keeps desktop source choices on one row',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page,{automatic:true});
  const link=page.getByRole('textbox',{name:'YouTube video link',exact:true});await link.fill('https://example.com/video');await link.press('Tab');
  await expect(link).toHaveAttribute('aria-invalid','true');await expect(link).toHaveAccessibleDescription(/Open one video or Short and copy its link/);
  await expect(page.getByRole('button',{name:'Find and create voices',exact:true})).toBeDisabled();
  const choices=page.getByRole('group',{name:'Import source type',exact:true});const positions=await choices.getByRole('button').evaluateAll(elements=>elements.map(element=>element.getBoundingClientRect().top));expect(Math.abs(positions[0]-positions[1])).toBeLessThan(2);
  await page.getByRole('button',{name:'Upload audio or video',exact:true}).click();await expect(link).toBeHidden();
  const file=page.getByLabel('Import audio or video file',{exact:true});await expect(file).toBeVisible();await expect(file).not.toHaveAttribute('aria-invalid','true');
  await expect(page.getByText('Open one video or Short and copy its link.',{exact:false})).toBeHidden();expect(fixture.requests).toEqual([]);
});


test('34 speaker groups keep all draft data while the inbox hides tiny fragments and publication sends only the selected group',async({page})=>{
  const fixture=await mockVoiceImport(page);const record=fixture.record,template=copyImport(record.candidates[0]);record.personas=Array.from({length:34},(_,index)=>({id:`persona-${index+1}`,name:`Persona ${index+1}`}));
  record.candidates[0].classification='needs_review';record.candidates[0].selected=false;record.assessment!.summary='Two full-length samples need your check. Tiny speech remains in the source and full results.';record.assessment!.ready_ids=[];record.assessment!.ready_to_test_ids=['clip-a','clip-b'];record.assessment!.next_action={code:'edit_transcript',message:'Check uncertain words in this reference.',candidate_id:'clip-a'};
  record.assessment!.candidates=[{id:'clip-a',ready:false,ready_to_test:true,issues:[{code:'transcript_uncertain',message:'Speech recognition was uncertain; check the words by listening.',action:'edit_transcript',action_label:'Check transcript',blocking_for_auto:true}],next_action:{code:'edit_transcript',message:'Check uncertain words.',candidate_id:'clip-a'}},{id:'clip-b',ready:false,ready_to_test:true,issues:[]}];
  record.candidates.push(...Array.from({length:208},(_,index):ImportCandidate=>({...copyImport(template),id:`tiny-${index}`,persona_id:`persona-${index%34+1}`,start:index%29,end:index%29+1,duration:1,parent_start:index%29,parent_end:index%29+2,source_start:120+index%29,source_end:121+index%29,transcript:'Short.',language_id:null,selected:false,reviewed:false,automatic_reviewability:'unused'})));
  await page.setViewportSize({width:320,height:900});await open(page);await analyse(page);
  const inbox=page.getByRole('region',{name:'Review inbox',exact:true});await expect(inbox).toContainText('2 references to check');expect(await page.locator('textarea[aria-label^="Transcript for sample tiny-"]').count()).toBe(0);await expect(page.getByRole('region',{name:'Focused reference',exact:true}).getByRole('article')).toHaveCount(1);await page.locator('.voice-import-outcome').evaluate(element=>element.scrollIntoView({block:'start'}));await page.screenshot({path:'artifacts/youtube-import-tests-2026-11-13/ux-outcome-mobile.png',animations:'disabled'});
  await page.getByRole('region',{name:'Import outcome and next step',exact:true}).getByRole('button',{name:'Check transcript',exact:true}).click();await expect(page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true})).toBeFocused();await page.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true}).check();await page.getByRole('button',{name:'Save review changes',exact:true}).click();
  const saved=fixture.requests.filter(request=>request.path.endsWith('/review')).at(-1)!.body!;expect((saved.personas as unknown[]).length).toBe(34);expect((saved.candidates as unknown[]).length).toBe(211);expect(record.candidates.filter(candidate=>candidate.id.startsWith('tiny-')).every(candidate=>!candidate.reviewed)).toBe(true);
  await page.getByRole('region',{name:'Import outcome and next step',exact:true}).getByRole('button',{name:'Choose this checked sample',exact:true}).click();await expect(page.getByRole('region',{name:'Import outcome and next step',exact:true}).getByRole('button',{name:'Continue to create voices',exact:true})).toBeVisible();const selectedPayload=fixture.requests.filter(request=>request.path.endsWith('/review')).at(-1)!.body!;expect((selectedPayload.personas as unknown[]).length).toBe(34);expect((selectedPayload.candidates as unknown[]).length).toBe(211);expect(record.candidates[0].selected).toBe(true);expect(record.candidates[0].reviewed).toBe(true);expect(record.assessment!.ready_ids).toEqual([]);await page.getByRole('button',{name:'Create selected voices',exact:true}).click();await expect(page.getByRole('heading',{name:'1 voice saved',exact:true})).toBeVisible();
  const payload=fixture.requests.find(request=>request.path.endsWith('/publish'))!.body!;expect(Object.keys(payload.profile_names as object)).toEqual(['persona-1']);expect(Object.keys(payload.default_languages as object)).toEqual(['persona-1']);expect(payload.accept_automated).toBe(false);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

function speakerReviewFixture(fixture:Awaited<ReturnType<typeof mockVoiceImport>>){
  fixture.record.assessment!.ready_ids=[];fixture.record.assessment!.ready_to_test_ids=['clip-b'];fixture.record.assessment!.next_action={code:'review_group',message:'Compare the weak group with a group supported by more speech.',candidate_id:'clip-a'};fixture.record.candidates[0].speaker_support={adequate_support:false,support_seconds:8};fixture.record.candidates[1].speaker_support={adequate_support:true,support_seconds:42};
  fixture.record.assessment!.candidates=[{id:'clip-a',ready:false,ready_to_test:false,issues:[{code:'speaker_support',message:'This group has little source support. Compare its voice before merging.',action:'review_group',action_label:'Check speaker group',blocking_for_auto:true}],next_action:{code:'review_group',message:'Compare these groups.',candidate_id:'clip-a'}},{id:'clip-b',ready:false,ready_to_test:true,issues:[]}];
}

test('speaker comparison merges only the draft and preserves the need for listening confirmation',async({page})=>{
  const fixture=await mockVoiceImport(page);speakerReviewFixture(fixture);await open(page);await analyse(page);const comparison=page.getByRole('region',{name:'Compare suggested speaker groups',exact:true});await expect(comparison).toBeVisible();await expect(comparison.locator('audio')).toHaveCount(2);expect(await page.locator('audio[autoplay]').count()).toBe(0);
  await comparison.getByRole('button',{name:'Same voice: merge in draft',exact:true}).click();expect(fixture.record.personas).toHaveLength(2);await page.getByRole('button',{name:'Save review changes',exact:true}).click();expect(fixture.record.personas).toHaveLength(1);expect(fixture.record.candidates.find(candidate=>candidate.id==='clip-a')!.persona_id).toBe('persona-2');expect(fixture.record.candidates.every(candidate=>!candidate.reviewed)).toBe(true);expect(fixture.publicationCount).toBe(0);
});

test('keeping suggested groups separate does not forge a listening check or send a model request',async({page})=>{
  const fixture=await mockVoiceImport(page);speakerReviewFixture(fixture);await open(page);await analyse(page);const requests=fixture.requests.length;await page.getByRole('button',{name:'Keep separate',exact:true}).click();await expect(page.getByRole('region',{name:'Compare suggested speaker groups',exact:true})).toHaveCount(0);expect(fixture.requests).toHaveLength(requests);expect(fixture.record.candidates.every(candidate=>!candidate.reviewed)).toBe(true);await expect(page.getByRole('region',{name:'Import outcome and next step',exact:true})).toContainText('Listen and check');
});

test('saved results link directly to their voice and testing screen and make a fresh source obvious',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page,{automatic:true});await page.getByRole('textbox',{name:'YouTube video link',exact:true}).fill(fixture.source.url);await page.getByRole('button',{name:'Find and create voices',exact:true}).click();await expect(page.getByRole('heading',{name:'1 voice saved',exact:true})).toBeVisible();
  const outcome=page.getByRole('region',{name:'Import outcome and next step',exact:true});await outcome.evaluate(element=>element.scrollIntoView({block:'start'}));await page.screenshot({path:'artifacts/youtube-import-tests-2026-11-13/ux-outcome-desktop.png',animations:'disabled'});await expect(outcome.getByRole('link',{name:'Open in My Voices',exact:true})).toHaveAttribute('href','/voices/?voice=imported-profile');await expect(outcome.getByRole('link',{name:'Listen / test',exact:true})).toHaveAttribute('href','/sandbox/?voice=imported-profile');
  await outcome.getByRole('button',{name:'Create from another recording',exact:true}).click();await expect(page.getByRole('textbox',{name:'YouTube video link',exact:true})).toHaveValue('');await expect(page.getByRole('textbox',{name:'YouTube video link',exact:true})).toBeFocused();expect(fixture.prepareCount).toBe(1);expect(fixture.publicationCount).toBe(1);
});

test('editing an alternative in Full results keeps that editor in place and preserves the focused reference',async({page})=>{
  const fixture=await mockVoiceImport(page);await open(page);await analyse(page);await page.locator('.voice-import-full-results > summary').click();const alternate=page.getByRole('textbox',{name:'Transcript for sample clip-b',exact:true});await alternate.fill('Corrected words for the alternative recording.');await expect(alternate).toBeFocused();await expect(alternate).toHaveValue('Corrected words for the alternative recording.');await expect(page.getByRole('region',{name:'Focused reference',exact:true}).getByRole('article',{name:'Imported sample clip-a',exact:true})).toBeVisible();expect(fixture.record.candidates.find(row=>row.id==='clip-b')!.transcript).toBe('Thanks for joining the stream.');
});
