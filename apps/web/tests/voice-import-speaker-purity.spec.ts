import {test,expect,type Page} from '@playwright/test';
import {mockVoiceImport} from './voice-import-fixture';

async function analyse(page:Page){
  await page.goto('/voices/import/');
  await page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks',exact:true}).uncheck();
  await page.getByRole('textbox',{name:'YouTube video link',exact:true}).fill('https://www.youtube.com/watch?v=abcdefghijk');
  await page.getByRole('button',{name:'Find voice samples',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Review samples by persona and language',exact:true})).toBeVisible();
}

test('multiple voices explain the fix and cannot be accepted through a persona or review checkbox',async({page})=>{
  const fixture=await mockVoiceImport(page),row=fixture.record.candidates[0];
  row.speaker_purity={version:1,status:'multiple_speakers',verified_file_sha256:'a'.repeat(64)};
  row.classification='needs_review';row.reviewed=true;
  fixture.record.assessment!.ready_ids=[];
  fixture.record.assessment!.ready_to_test_ids=['clip-b'];
  fixture.record.assessment!.candidates=[{id:row.id,ready:false,ready_to_test:false,speaker_purity_required:true,speaker_purity_status:'multiple_speakers',speaker_purity_current:true}];
  await page.setViewportSize({width:320,height:900});await analyse(page);
  const article=page.getByRole('region',{name:'Focused reference',exact:true}).getByRole('article');
  await expect(article).toContainText('Different voices detected — choose one speaking turn');
  await expect(article.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true})).toBeDisabled();
  await expect(article.getByRole('combobox',{name:'Persona for sample clip-a',exact:true})).toBeDisabled();
  await expect(article.getByRole('spinbutton',{name:'Start for sample clip-a',exact:true})).toBeVisible();
  await expect(article).toContainText('save the trim to check it again');
  await expect(page.getByRole('button',{name:'Create selected voices',exact:true})).toBeDisabled();
  expect(fixture.publicationCount).toBe(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('stale speaker checks ask for rechecking the trim instead of offering confirmation bypass',async({page})=>{
  const fixture=await mockVoiceImport(page),row=fixture.record.candidates[0];
  row.speaker_purity={version:1,status:'single_speaker',verified_file_sha256:'a'.repeat(64)};
  row._speaker_evidence_stale=true;row.reviewed=true;
  fixture.record.assessment!.ready_ids=[];
  fixture.record.assessment!.ready_to_test_ids=['clip-b'];
  fixture.record.assessment!.candidates=[{id:row.id,ready:false,ready_to_test:false,speaker_purity_required:true,speaker_purity_status:'single_speaker',speaker_purity_current:false}];
  await analyse(page);
  const article=page.getByRole('region',{name:'Focused reference',exact:true}).getByRole('article');
  await expect(article).toContainText('Check this excerpt’s speaker again');
  await expect(article.getByRole('checkbox',{name:'Confirm sample clip-a was reviewed',exact:true})).toBeDisabled();
  await expect(article.getByRole('spinbutton',{name:'End for sample clip-a',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Create selected voices',exact:true})).toBeDisabled();
  expect(fixture.requests.filter(request=>request.path.endsWith('/publish')||request.path.endsWith('/preview'))).toEqual([]);
});
