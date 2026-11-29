import {expect,test,type Page} from '@playwright/test';
import {mockVoiceImport} from './voice-import-fixture';
import {HEART} from './heart-fixture';
import type {ImportDeliverySuggestion} from '../src/lib/voice-import';

async function setup(page:Page){
  const fixture=await mockVoiceImport(page);
  const {record}=fixture;
  record.candidates[1].persona_id='persona-1';
  const [everyday,alternate,group]=record.candidates;
  const hints:ImportDeliverySuggestion[]=[
    {kind:'everyday',label:'Everyday candidate',status:'suggested',everyday_eligible:true,reasons:['The level is typical for this speaker.'],speech_type:'normal',emotion:null},
    {kind:'chant',label:'Possible solo chant',status:'suggested',everyday_eligible:false,reasons:['A repeated phrase has regularly spaced starts.'],speech_type:'chant',emotion:null,context_start:11,context_end:22},
    {kind:'group',label:'Group or overlapping voices',status:'excluded',everyday_eligible:false,reasons:['Several voices overlap.'],speech_type:null,emotion:null},
  ];
  record.assessment!.candidates=[everyday,alternate,group].map((candidate,index)=>({id:candidate.id,ready:index===0,ready_to_test:index<2,delivery_suggestion:hints[index]}));
  return fixture;
}

test('one Everyday reference per speaker leads across languages and held speakers get a reason',async({page})=>{
  const fixture=await setup(page),record=fixture.record;
  const original=record.candidates[0],checks=record.assessment!.candidates!;
  const alt={...original,id:'pl-alt',selected:false,language_id:'en'};
  record.candidates.push(alt);checks.push({...checks[0],id:alt.id});
  record.candidates[1].persona_id='new-speaker';
  record.personas.push({id:'new-speaker',name:'Second speaker'});
  checks[1].issues=[{code:'language_conflict',message:'Confirm which language was spoken.',action:'confirm_language',action_label:'Confirm language',blocking_for_auto:true}];
  await start(page,false);
  const inbox=page.getByRole('region',{name:'Review inbox'}),anchors=inbox.getByRole('list',{name:'Recommended Everyday references'});
  await expect(anchors.getByRole('listitem')).toHaveCount(1);
  await expect(anchors.getByRole('button',{name:'Check sample clip-a'})).toBeVisible();
  await inbox.getByText('More Everyday recordings (1)',{exact:true}).click();
  await expect(inbox.getByRole('button',{name:'Check sample pl-alt'})).toBeVisible();
  await inbox.getByText(/Speakers waiting for an Everyday reference/).click();
  await expect(inbox.getByText('Confirm which language was spoken.',{exact:true})).toBeVisible();
});

async function start(page:Page,automatic:boolean){
  await page.goto('/voices/import/');
  if(!automatic)await page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks',exact:true}).uncheck();
  await page.getByRole('textbox',{name:'YouTube video link'}).fill('https://youtu.be/abcdefghijk');
  await page.getByRole('button',{name:automatic?'Find and create voices':'Find voice samples',exact:true}).click();
}

test('Everyday leads review, a solo chant can be tagged explicitly, and group scenes stay source-only',async({page})=>{
  const fixture=await setup(page);
  await page.setViewportSize({width:390,height:844});
  await start(page,false);
  const inbox=page.getByRole('region',{name:'Review inbox',exact:true});
  await expect(inbox.getByRole('heading',{name:'Everyday voice'})).toBeVisible();
  await expect(inbox.getByRole('button',{name:'Check sample clip-a'})).toBeVisible();
  await inbox.getByText('Alternate deliveries (1)',{exact:true}).click();
  await inbox.getByRole('button',{name:'Check sample clip-b'}).click();
  const editor=page.getByRole('region',{name:'Focused reference'});
  const evidence=editor.getByRole('region',{name:'Delivery evidence'});
  await expect(evidence).toContainText('A repeated phrase has regularly spaced starts.');
  await evidence.getByText('Listen in context',{exact:false}).click();
  await expect(evidence.getByLabel('Surrounding passage for sample clip-b')).toHaveAttribute('src',/#t=11,22$/);
  await evidence.getByRole('button',{name:'Use Spoken chant speech type'}).click();
  await expect(editor.getByLabel('Confirm sample clip-b was reviewed')).not.toBeChecked();
  await expect(editor.getByLabel('Select sample clip-b')).not.toBeChecked();
  await page.getByRole('button',{name:'Save review changes',exact:true}).click();
  const saved=fixture.requests.findLast(row=>row.path.endsWith('/review'))?.body;
  expect(saved?.candidates).toEqual(expect.arrayContaining([expect.objectContaining({id:'clip-b',speech_type:'chant',emotion:'neutral',selected:false,reviewed:false})]));
  expect(JSON.stringify(saved)).not.toContain('delivery_suggestion');
  await inbox.getByText('Group scenes (1)',{exact:true}).click();
  await expect(inbox.getByLabel('Group scene 1')).toBeVisible();
  await expect(inbox.getByRole('button',{name:'Check sample crowd'})).toHaveCount(0);
  expect(fixture.publicationCount).toBe(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('a saved voice accepts an explicitly checked alternate from its own speaker, with the exact reviewed transcript',async({page})=>{
  const fixture=await setup(page);
  fixture.record.assessment!.profile_completions={'imported-profile':{persona_id:'persona-1',primary_candidate_id:'clip-a',sample_candidate_ids:['clip-a']}};
  const bodies:unknown[]=[];
  await page.route(`${HEART}/api/voice-import/imports/import-1/style-takes`,async route=>{
    const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST, OPTIONS'};
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    bodies.push(route.request().postDataJSON());
    await route.fulfill({headers,json:{profile_id:'imported-profile',reference_id:'ref-chant',reused:false}});
  });
  await start(page,true);
  const results=page.getByRole('region',{name:'Delivery results'});
  await expect(results.getByText('Saved as the Everyday reference')).toBeVisible();
  await results.getByText('Alternate deliveries (1)',{exact:true}).click();
  await results.getByText('Listen and add an alternate take',{exact:true}).click();
  const form=results.getByRole('form',{name:'Add alternate take from sample clip-b'});
  await expect(form.getByLabel('Speech type')).toHaveValue('chant');
  const submit=form.getByRole('button',{name:'Add alternate take',exact:true});
  await expect(submit).toBeDisabled();
  await form.getByRole('checkbox').check();
  await form.getByLabel('Exact words spoken').fill('Raz i dwa, raz i dwa.');
  await expect(form.getByRole('checkbox')).not.toBeChecked();
  await form.getByLabel('Recording language').selectOption('pl');
  await form.getByRole('checkbox').check();
  await submit.click();
  await expect(results.getByText('Alternate take saved to Persona 1.')).toBeVisible();
  expect(bodies).toEqual([{revision:1,profile_id:'imported-profile',candidate_id:'clip-b',emotion:'neutral',speech_type:'chant',transcript:'Raz i dwa, raz i dwa.',language_id:'pl',reviewed:true}]);
  expect(fixture.publicationCount).toBe(1);
});

test('a scene-only import retains original timestamps and auditions without offering a voice',async({page})=>{
  const fixture=await mockVoiceImport(page);
  const {record}=fixture;
  record.candidates=[];record.personas=[];record.overlaps=[];
  record.assessment!.ready_ids=[];record.assessment!.ready_to_test_ids=[];record.assessment!.review_ids=[];
  record.assessment!.delivery_scenes=[{kind:'cheering',label:'Crowd cheering',start:2,end:5,source_start:122,source_end:125,reasons:['Sustained cheering in the background.'],reference_allowed:false}];
  fixture.imports.push(record);
  await page.goto('/voices/import/');
  await page.getByText('Saved imports on this computer (1)',{exact:true}).click();
  await page.getByRole('button',{name:'Open import',exact:true}).click();
  const inbox=page.getByRole('region',{name:'Review inbox',exact:true});
  await inbox.getByText('Other moments in the source (1)',{exact:true}).click();
  await expect(inbox).toContainText('2:02.00 to 2:05.00');
  await expect(inbox.getByLabel('Listen to Crowd cheering at 2:02.00')).toHaveAttribute('src',/#t=2,5$/);
  await expect(inbox.getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Create selected voices'})).toBeDisabled();
  record.assessment!.delivery_scenes=[];
  await page.reload();
  await inbox.getByText('Listen to the original range',{exact:true}).click();
  await expect(inbox.getByLabel('Listen to the full original range')).toHaveAttribute('src',/kind=master$/);
  expect(fixture.publicationCount).toBe(0);
});

test('range shortcuts keep the chosen start, clamp to the source and preserve the long-range notice',async({page})=>{
  const fixture=await mockVoiceImport(page);
  await page.goto('/voices/import/');
  await page.getByRole('textbox',{name:'YouTube video link'}).fill(fixture.source.url);
  await page.getByRole('region',{name:'Choose a recording',exact:true}).getByText('Choose a different range (optional)',{exact:true}).click();
  await page.getByRole('button',{name:'Check recording and choose range'}).click();
  const start=page.getByRole('spinbutton',{name:'Import start seconds'});
  const end=page.getByRole('spinbutton',{name:'Import end seconds'});
  const long=page.getByRole('button',{name:'Use up to 6 minutes from start time'});
  await start.fill('10');
  await long.click();
  await expect(end).toHaveValue('370');
  await expect(page.getByText('This longer clip may take considerably longer to analyse on your computer.')).toBeVisible();
  await start.fill('300');
  await long.click();
  await expect(end).toHaveValue('480');
  await page.getByRole('button',{name:'Use up to 90 seconds from start time'}).click();
  await expect(start).toHaveValue('300');
  await expect(end).toHaveValue('390');
  expect(fixture.prepareCount).toBe(0);
});
