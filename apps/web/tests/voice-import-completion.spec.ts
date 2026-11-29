import {test,expect} from '@playwright/test';
import type {Profile} from '../src/lib/api';
import {API} from '../src/lib/api';
import {copyImport} from '../src/lib/voice-import';
import {mockVoiceImport} from './voice-import-fixture';
import {completion,readiness,voice} from './voice-import-completion-fixture';
const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('measures selected private comparisons and reports evidence for each take',async({page})=>{
  const fixture=await mockVoiceImport(page);
  Object.assign(fixture.record.candidates[1],{persona_id:'persona-1',language_id:'pl',rank:75});
  fixture.record.candidates.push({...fixture.record.candidates[0],id:'clip-c',rank:20,selected:false});
  fixture.record.assessment!.ready_to_test_ids.push('clip-c');
  fixture.record.assessment!.per_voice=[voice({candidate_ids:['clip-a','clip-b','clip-c']})];
  const requests:Array<Record<string,unknown>>=[];
  await page.route(`${API}/api/voice-import/imports/import-1/preview`,async route=>{
    requests.push(route.request().postDataJSON());
    const first=requests.length===1;
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{id:first?'sample-a':'sample-b',audio_url:'/api/audio/private.wav',measurement:{
      status:'complete',recognition:{text:'Dzisiaj gramy razem.',expected_word_count:3,insertions:0,deletions:first?0:1,substitutions:0,exact_normalized_match:first},
      speaker:{available:true,cosine_similarity:.78},signal:{longest_internal_silence_seconds:.6},
      flags:first?[]:[{code:'possible_missing_end',reason:'Check the final words.'}],
    }}});
  });
  await page.goto(prefix+'/voices/import/?import=import-1');
  await page.getByText('Compare the two leading recordings',{exact:true}).click();
  expect(requests).toHaveLength(0);
  await page.getByRole('checkbox',{name:/Include local checks/}).check();
  await page.getByRole('button',{name:'Generate both private tests'}).click();
  await expect(page.getByText('Recognizer heard the expected words',{exact:true})).toBeVisible();
  await expect(page.getByText('1 word difference in the automatic transcript',{exact:true})).toBeVisible();
  await expect(page.getByText('Check the final words.',{exact:true})).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({candidate_id:'clip-a',seed:672031,measure:true});
  expect(requests[1]).toMatchObject({candidate_id:'clip-b',seed:672031,measure:true,text:requests[0].text});
});


test('persona and language scores keep high-scoring blocked voices distinct from listening approval',async({page})=>{
  const fixture=await mockVoiceImport(page);fixture.record.assessment!.completion=completion();
  fixture.record.assessment!.per_voice=[voice({completion:completion('needs_attention'),readiness_score:readiness(95),blockers:[{code:'voice_effects',message:'An optional vocal effect was detected.',action:'compare_audio',action_label:'Compare recording',blocking_for_auto:false},{code:'words',message:'A recognized word may be missing.',action:'edit_transcript',action_label:'Check transcript',blocking_for_auto:true}]}),voice({language_id:'en',completion:completion('ready_to_use'),candidate_ids:['clip-b'],recommended_candidate_id:'clip-b'})];
  await page.goto(prefix+'/voices/import/?import=import-1');
  const panel=page.getByRole('region',{name:'Voice completion and scores',exact:true});await expect(panel).toBeVisible();
  const polish=panel.getByRole('listitem',{name:'Completion for Persona 1 · Polish',exact:true});
  await expect(polish.getByText('95/100',{exact:true})).toBeVisible();await expect(polish.locator('.voice-extraction-status')).toHaveText('Needs attention');await expect(polish.getByText('A recognized word may be missing.',{exact:false})).toBeVisible();
  await expect(polish.getByRole('meter')).toHaveAttribute('value','95');
  const english=panel.getByRole('listitem',{name:'Completion for Persona 1 · English',exact:true});await expect(english.locator('.voice-extraction-status')).toHaveText('Reference checked');
  await expect(polish.getByText('How this score was calculated',{exact:true})).toBeHidden();
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Advanced',exact:true}).click();
  await polish.locator('.voice-extraction-evidence > summary').click();await expect(polish.getByText('Recognized words match the recording',{exact:true})).toBeVisible();
  expect(fixture.prepareCount).toBe(0);expect(fixture.publicationCount).toBe(0);expect(fixture.requests).toEqual([]);
});

test('edits suppress previous completion scores until the review is saved',async({page})=>{
  const fixture=await mockVoiceImport(page);fixture.record.assessment!.completion=completion();fixture.record.assessment!.per_voice=[voice()];
  await page.goto(prefix+'/voices/import/?import=import-1');
  const panel=page.getByRole('region',{name:'Voice completion and scores',exact:true});await expect(panel.getByText('100/100',{exact:true})).toBeVisible();
  await page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true}).fill('Nowe słowa w roboczej transkrypcji.');
  await expect(panel.getByText('Not current',{exact:true})).toBeVisible();await expect(panel.getByText('Needs recheck',{exact:true})).toBeVisible();await expect(panel.getByRole('meter')).toHaveCount(0);
  await expect(panel.getByText('100/100',{exact:true})).toHaveCount(0);expect(fixture.publicationCount).toBe(0);
});

test('automatically saved voices show pending review in My Voices and link to their own source',async({page})=>{
  const fixture=await mockVoiceImport(page);const row=voice({profile_ids:['imported-profile']});
  fixture.record.assessment!.completion=row.completion;fixture.record.assessment!.per_voice=[row];fixture.record.publication={request_id:'a'.repeat(32),profile_ids:['imported-profile'],human_reviewed:false};
  const profile:Profile={id:'imported-profile',name:'Imported narrator',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,import_completion:{import_id:fixture.record.id,persona_id:row.persona_id,language_id:row.language_id,completion:row.completion,readiness_score:row.readiness_score,next_action:row.next_action,blockers:[],profile_ids:row.profile_ids}};
  fixture.heart.profiles.push(profile);
  await page.setViewportSize({width:320,height:900});await page.goto(prefix+'/voices/?voice=imported-profile');
  const card=page.getByRole('article',{name:'Voice profile Imported narrator',exact:true}),status=card.getByRole('complementary',{name:'Imported voice completion',exact:true});
  await expect(status.getByText('Voice completed — pending review',{exact:true})).toBeVisible();await expect(status.getByText('Polish · Extraction readiness: 100/100',{exact:true})).toBeVisible();
  await status.getByRole('link',{name:'Review source and checks',exact:false}).click();
  await expect(page).toHaveURL(url=>url.pathname===prefix+'/voices/'&&url.searchParams.get('source')==='media'&&url.searchParams.get('section')==='create'
    &&url.searchParams.get('import')==='import-1'&&url.searchParams.get('persona')==='persona-1'&&url.searchParams.get('language')==='pl');
  await expect(page.getByRole('tab',{name:'YouTube / media',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('listitem',{name:'Completion for Persona 1 · Polish',exact:true})).toBeFocused();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);expect(fixture.publicationCount).toBe(0);expect(fixture.prepareCount).toBe(0);
});

test('opening another source keeps an unfinished existing review until the user discards it',async({page})=>{
  const fixture=await mockVoiceImport(page);fixture.record.assessment!.per_voice=[voice()];
  const other=copyImport(fixture.record);other.id='other-import';other.personas[0].name='Another speaker';
  await page.route(`${API}/api/voice-import/imports/other-import`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:other}));
  await page.goto(prefix+'/voices/import/?import=import-1');await page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true}).fill('Keep this unfinished transcript.');
  await page.goto(prefix+'/voices/import/?import=other-import&persona=persona-1&language=pl');
  const source=page.getByRole('complementary',{name:'Requested voice source',exact:true});await expect(source).toBeVisible();await expect(source.getByRole('button',{name:'Open voice source',exact:true})).toBeDisabled();
  await expect(page.getByRole('textbox',{name:'Transcript for sample clip-a',exact:true})).toHaveValue('Keep this unfinished transcript.');
  await page.getByRole('button',{name:'Discard review draft',exact:true}).click();await expect(source.getByRole('button',{name:'Open voice source',exact:true})).toBeEnabled();
  await source.getByRole('button',{name:'Open voice source',exact:true}).click();await expect(source).toHaveCount(0);expect(fixture.publicationCount).toBe(0);expect(fixture.prepareCount).toBe(0);
});

for(const sourceAvailable of [true,false])test(`listening approval requires all checks and supports withdrawal with ${sourceAvailable?'an available':'a deleted'} source`,async({page})=>{
  const fixture=await mockVoiceImport(page),row=voice();
  const profile:Profile={id:'imported-profile',name:'Imported narrator',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,import_completion:{import_id:fixture.record.id,persona_id:row.persona_id,language_id:row.language_id,completion:row.completion,readiness_score:row.readiness_score,next_action:row.next_action,blockers:[],profile_ids:['imported-profile'],source_available:sourceAvailable,review_token:'snapshot-one',review_revision:1,review:{reviewed:false,valid:false}}};
  fixture.heart.profiles.push(profile);const submissions:Record<string,unknown>[]=[];
  await page.route(`${API}/api/voice-import/imports/import-1/voice-review`,async route=>{
    const body=route.request().postDataJSON();submissions.push(body);const reviewed=body.reviewed===true;
    profile.import_completion={...profile.import_completion!,completion:completion(reviewed?'ready_to_use':'completed_pending_review'),review:{reviewed,valid:reviewed,confirmed_at:'2026-11-13T11:00:00Z'}};
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:profile});
  });
  await page.setViewportSize({width:320,height:900});await page.goto(prefix+'/voices/');
  const card=page.getByRole('article',{name:'Voice profile Imported narrator',exact:true});if(!sourceAvailable){await expect(card.getByText(/import workspace was removed/)).toBeVisible();await expect(card.getByRole('link',{name:'Review source and checks'})).toHaveCount(0);}await card.getByRole('button',{name:'Review this voice',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Review Imported narrator',exact:true});await expect(dialog).toBeVisible();await expect(dialog.getByRole('checkbox')).toHaveCount(3);
  await expect(dialog.getByRole('button',{name:'Confirm reference',exact:true})).toBeDisabled();
  for(const box of await dialog.getByRole('checkbox').all())await expect(box).not.toBeChecked();expect(submissions).toEqual([]);
  await expect(dialog.getByText('Audition generated speech',{exact:true})).toBeVisible();await expect(dialog.getByText('A clear reference for this voice.',{exact:true})).toBeVisible();
  for(const box of await dialog.getByRole('checkbox').all())await box.check();
  await dialog.getByRole('button',{name:'Confirm reference',exact:true}).click();await expect(dialog).toHaveCount(0);
  await expect(card.getByRole('complementary',{name:'Imported voice completion',exact:true}).getByText('Reference checked',{exact:true})).toBeVisible();
  expect(submissions[0]).toEqual({revision:1,profile_id:profile.id,review_token:'snapshot-one',reviewed:true,listened_reference:true,checked_transcript:true,checked_language:true,clone_preview_id:null});
  await card.getByRole('button',{name:'Review listening approval',exact:true}).click();await dialog.getByRole('button',{name:'Withdraw listening approval',exact:true}).click();
  await expect(dialog).toHaveCount(0);await expect(card.getByText('Voice completed — pending review',{exact:true})).toBeVisible();expect(submissions[1]).toMatchObject({reviewed:false,listened_reference:false,checked_transcript:false,checked_language:false});
  expect(fixture.publicationCount).toBe(0);expect(fixture.prepareCount).toBe(0);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('a changed saved voice requires refresh and fresh listening checks before approval retries',async({page})=>{
  const fixture=await mockVoiceImport(page),row=voice();
  const profile:Profile={id:'imported-profile',name:'Imported narrator',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,import_completion:{import_id:fixture.record.id,persona_id:row.persona_id,language_id:row.language_id,completion:row.completion,readiness_score:row.readiness_score,next_action:row.next_action,blockers:[],profile_ids:['imported-profile'],review_token:'snapshot-one',review_revision:1,review:{reviewed:false,valid:false}}};
  fixture.heart.profiles.push(profile);const submissions:Record<string,unknown>[]=[];
  await page.route(`${API}/api/voice-import/imports/import-1/voice-review`,async route=>{
    const body=route.request().postDataJSON();submissions.push(body);
    if(submissions.length===1){profile.import_completion={...profile.import_completion!,review_token:'snapshot-two',review_revision:2};await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},status:409,json:{detail:'The saved voice changed. Refresh before confirming.'}});return;}
    profile.import_completion={...profile.import_completion!,completion:completion('ready_to_use'),review:{reviewed:true,valid:true}};
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:profile});
  });
  await page.goto(prefix+'/voices/');await page.getByRole('article',{name:'Voice profile Imported narrator',exact:true}).getByRole('button',{name:'Review this voice',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Review Imported narrator',exact:true});for(const box of await dialog.getByRole('checkbox').all())await box.check();await dialog.getByRole('button',{name:'Confirm reference',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('The saved voice changed.');await expect(dialog.getByRole('button',{name:'Confirm reference',exact:true})).toBeDisabled();
  await dialog.getByRole('button',{name:'Refresh saved voice review',exact:true}).click();
  for(const box of await dialog.getByRole('checkbox').all())await expect(box).not.toBeChecked();expect(submissions).toHaveLength(1);
  for(const box of await dialog.getByRole('checkbox').all())await box.check();await dialog.getByRole('button',{name:'Confirm reference',exact:true}).click();
  await expect(dialog).toHaveCount(0);expect(submissions[1]).toMatchObject({revision:2,review_token:'snapshot-two'});expect(fixture.publicationCount).toBe(0);
});

test('a private clone audition is explicit and its playback is confirmed separately',async({page})=>{
  const fixture=await mockVoiceImport(page),row=voice();
  const profile:Profile={id:'imported-profile',name:'Imported narrator',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,
    import_completion:{import_id:fixture.record.id,persona_id:row.persona_id,language_id:row.language_id,completion:row.completion,
      readiness_score:row.readiness_score,next_action:row.next_action,blockers:[],profile_ids:['imported-profile'],
      review_token:'snapshot-one',review_revision:1}};
  fixture.heart.profiles.push(profile);
  const renderRequests:unknown[]=[];
  await page.route(`${API}/api/voice-import/imports/import-1/saved-voice-preview`,async route=>{
    renderRequests.push(route.request().postDataJSON());
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},
      json:{audio_url:'/api/audio/preview.wav',id:'preview',clone_preview_id:'clone-receipt'}});
  });
  await page.route(`${API}/api/voice-import/imports/import-1/voice-review`,async route=>{
    expect(route.request().postDataJSON()).toMatchObject({clone_preview_id:'clone-receipt',listened_reference:true,checked_transcript:true,checked_language:true});
    profile.import_completion={...profile.import_completion!,completion:completion('ready_to_use'),clone_review:{auditioned:true}};
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:profile});
  });
  await page.goto(prefix+'/voices/');
  const card=page.getByRole('article',{name:'Voice profile Imported narrator',exact:true});
  await card.getByRole('button',{name:'Review this voice',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Review Imported narrator',exact:true});
  for(const box of await dialog.getByRole('checkbox').all())await box.check();
  await dialog.getByText('Audition generated speech',{exact:true}).click();
  expect(renderRequests).toHaveLength(0);
  await dialog.getByRole('button',{name:'Generate private audition',exact:true}).click();
  const listened=dialog.getByRole('checkbox',{name:'I listened to the generated speech and am happy with this voice.'});
  await expect(listened).toBeDisabled();
  await dialog.locator('audio[aria-label="Generated clone audition"]').dispatchEvent('ended');
  await listened.check();
  await dialog.getByRole('button',{name:'Save reference and audition',exact:true}).click();
  await expect(card.getByText('Clone auditioned',{exact:true})).toBeVisible();
  expect(renderRequests).toHaveLength(1);
});
