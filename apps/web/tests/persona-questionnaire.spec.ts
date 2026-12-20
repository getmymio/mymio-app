import {readFile} from 'node:fs/promises';
import {test,expect,type Page} from '@playwright/test';
import type {Job} from '../src/lib/api';
import type {PersonaAssistanceResult,PersonaAssistanceStatus,PersonaDraft} from '../src/lib/persona-questionnaire';
import {HEART} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';
import {openPersona} from './chat-dialog-helpers';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,OPTIONS'};
const ids=Array.from({length:20},(_,index)=>`q${index+1}`);
const draft=(count=20):PersonaDraft=>({name:'Polski przyjaciel',language:'pl',answers:Object.fromEntries(ids.map((id,index)=>[id,index<count?`Spokojny komentarz numer ${index+1}.`:''])),answer_languages:Object.fromEntries(ids.map(id=>[id,'pl']))});
const doc=(value:PersonaDraft)=>({format:'mymio.persona-questionnaire',version:1,persona:value});

async function fixture(page:Page,pickerMode:'unavailable'|'hold'|'cancel'|'fail'='unavailable'){
  const heart=await mockLiveExtras(page),requests:Array<{path:string;body:Record<string,unknown>}>=[];
  await page.addInitScript(mode=>{
    const events:unknown[]=[];Object.assign(window,{personaSaveEvents:events});
    Object.defineProperty(window,'showSaveFilePicker',{configurable:true,value:mode==='unavailable'?undefined:async(options:unknown)=>{
      events.push({event:'picker',options});if(mode==='cancel')throw new DOMException('Cancelled','AbortError');
      return {name:'personality-backup.json',createWritable:async()=>{events.push({event:'writer'});return {
        write:async(bytes:Uint8Array)=>events.push({event:'write',bytes:Array.from(bytes)}),
        close:async()=>{if(mode==='fail')throw new DOMException('The directory is read-only','NoModificationAllowedError');await new Promise<void>(resolve=>Object.assign(window,{releasePersonaSave:()=>{events.push({event:'closed'});resolve();}}));},
        abort:async()=>events.push({event:'aborted'}),
      };}};
    }});
  },pickerMode);
  const status:PersonaAssistanceStatus={model_id:'gemma3-4b-it-q4_k_m',model_name:'Gemma 3 4B Instruct',model_ready:true,runtime_available:true,busy:false,downloadable:true,size_bytes:2490000000,message:'Gemma is ready. Your answers stay on this computer.'};
  const guideStatus:PersonaAssistanceStatus={...status,model_id:'gemma4-e4b-it-q4_0',model_name:'Gemma 4 E4B Instruct',size_bytes:4590807392};
  const polishGuideStatus={...guideStatus,requested_model_id:'bielik-4.5b-v3-q4',requested_model_name:'Bielik 4.5B v3.0 Instruct',requested_model_downloadable:true,fallback_used:true};
  const jobs:Job[]=[],guideJobs:Job[]=[],control={importError:'',generationError:'',setupReady:false,setupMissing:false},jobChecks:string[]=[];
  await page.route(`${HEART}/api/chat/persona-assistance/**`,async route=>{
    const request=route.request(),url=new URL(request.url()),path=url.pathname,json=(value:unknown,code=200)=>route.fulfill({headers,status:code,contentType:'application/json',body:JSON.stringify(value)});
    if(request.method()==='OPTIONS'){await json(null,204);return;}
    if(request.method()==='GET'){
      const language=url.searchParams.get('language');
      requests.push({path,body:{language}});
      await json(path.endsWith('/speaking-guide/status')?language==='pl'?polishGuideStatus:guideStatus:status);return;
    }
    const body=request.postData()?request.postDataJSON() as Record<string,unknown>:{};requests.push({path,body});
    if(path.endsWith('/import')){
      if(control.importError){await json({detail:control.importError},422);return;}
      const raw=body.document as {persona?:PersonaDraft}&PersonaDraft,value=raw.persona??raw;
      const normalized={name:value.name??'',language:value.language??'en',answers:Object.fromEntries(ids.map(id=>[id,value.answers?.[id]??''])),answer_languages:Object.fromEntries(ids.map(id=>[id,value.answer_languages?.[id]??value.language??'en']))};
      await json({draft:normalized,answered_count:Object.values(normalized.answers).filter(Boolean).length});return;
    }
    if(path.endsWith('/export')){await json(doc(body as unknown as PersonaDraft));return;}
    if(path.endsWith('/speaking-guide')){
      const task:Job={id:'a'.repeat(32),kind:'persona:guide',status:'running',progress:null,eta_seconds:null,message:'Gemma is reading your answers.',result:null};
      guideJobs.push(task);heart.jobs.push(task);await json(task,202);return;
    }
    if(path.endsWith('/prompt')||path.endsWith('/improve')){
      const value=body as unknown as PersonaDraft,qualified=ids.filter(id=>/(?:^|[^\p{L}\p{M}\p{N}_])\p{L}[\p{L}\p{M}]{4,}(?=$|[^\p{L}\p{M}\p{N}_])/u.test(value.answers[id]??'')).length;
      if(qualified<12){await json({detail:{message:`Answer at least 12 of the 20 questions (60%). Each of those answers needs a word longer than four letters. Currently ${qualified} qualify.`}},422);return;}
      if(path.endsWith('/prompt')){await json({prompt:`Improve these answers without translating them. Return JSON only.\n${JSON.stringify(doc(value),null,2)}`,document:doc(value),draft:value});return;}
      if(control.generationError){await json({detail:control.generationError},503);return;}
      const task:Job={id:`persona-improve-${jobs.length+1}`,request_id:body.request_id as string,kind:'persona:improve',status:'running',progress:20,message:'Improving answer group 1 of 5. Your original answers are kept.',eta_seconds:null,result:null};jobs.push(task);heart.jobs.push(task);await json(task,202);return;
    }
    if(path.endsWith('/cancel')){const job=jobs.find(item=>item.id===path.split('/').at(-2))!;job.status='cancelled';job.message='Answer generation stopped. Your original answers are kept.';await json(job);return;}
    await json({detail:'Unexpected questionnaire request.'},404);
  });
  await page.route(`${HEART}/api/jobs/*`,async route=>{const path=new URL(route.request().url()).pathname;jobChecks.push(path);const found=jobs.find(job=>job.id===path.split('/').at(-1))??heart.jobs.find(job=>job.id===path.split('/').at(-1)),value=control.setupMissing&&found?.kind.startsWith('chat:')?undefined:found;await route.fulfill({headers,status:value?200:404,contentType:'application/json',body:JSON.stringify(value??{detail:'Task not found.'})});});
  return {...heart,assistanceRequests:requests,status,guideStatus,guideJobs,generationJobs:jobs,assistanceControl:control,jobChecks,complete(index=0){
    const job=jobs[index],request=requests.filter(item=>item.path.endsWith('/improve'))[index].body;
    const source=request as unknown as PersonaDraft;
    const inferred=ids.filter(id=>!source.answers[id]?.trim()&&request.include_unanswered===true);
    const answers=Object.fromEntries(ids.map(id=>[id,source.answers[id]?`Ulepszona odpowiedź: ${source.answers[id]}`:inferred.includes(id)?'Proponuję spokojne, przyjazne podejście.':'']));
    const improved={...source,answers};
    Object.assign(job,{status:'complete',progress:100,message:'Suggestions are ready to review.',result:{draft:improved,document:doc(improved),original_draft:source,inferred_question_ids:inferred}});
  }};
}

async function upload(page:Page,value:PersonaDraft,bom=false){await page.getByLabel('Persona questionnaire JSON',{exact:true}).setInputFiles({name:'persona.json',mimeType:'application/json',buffer:Buffer.from(`${bom?'\uFEFF':''}${JSON.stringify(doc(value))}`,'utf8')});}

test('reviews a local speaking guide and saves only the chosen guide with the persona',async({page})=>{
  const heart=await fixture(page);
  heart.runtime.persona_speaking_guide_available=true;
  await page.goto('/streamer/?tab=chat');
  const setup=await openPersona(page);
  await setup.getByRole('textbox',{name:'Persona name',exact:true}).fill('Workshop host');
  await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Speak like a friendly workshop host.');
  const disclosure=setup.getByText('Create speaking guide',{exact:true});
  await expect(disclosure).toBeVisible();
  expect(heart.assistanceRequests.filter(item=>item.path.includes('/speaking-guide'))).toHaveLength(0);
  await disclosure.click();
  const generate=setup.getByRole('button',{name:'Generate speaking guide',exact:true});
  await expect(generate).toBeEnabled();
  expect(heart.guideJobs).toHaveLength(0);
  await generate.click();
  await expect(setup.getByRole('progressbar',{name:'Speaking guide progress'})).toBeVisible();
  const job=heart.guideJobs[0];
  Object.assign(job,{status:'complete',progress:100,message:'Your speaking guide is ready to review.',result:{
    guide:{voice:'Use dry workshop banter.',perspective:'Try before committing.',reply_habits:'Give one clear next step.',boundaries:'',question_ids:['q1']},
    model_id:heart.guideStatus.model_id,source_fingerprint:'test-guide',
  }});
  const review=setup.getByRole('region',{name:'Review speaking guide',exact:true});
  await expect(review).toContainText('Use dry workshop banter.');
  await review.getByText('Answers used (1)',{exact:true}).click();
  await expect(review.getByText('What should guide preference 1?',{exact:true})).toBeVisible();
  expect(heart.personas).toHaveLength(0);
  await review.getByRole('button',{name:'Use this guide',exact:true}).click();
  expect(heart.personas).toHaveLength(0);
  await setup.getByRole('button',{name:'Save AI persona',exact:true}).click();
  await expect(setup).toBeHidden();
  const saved=heart.requests.find(item=>item.path==='/api/chat/personas')?.body;
  expect(saved).toMatchObject({speaking_guide_job_id:job.id,answers:{q1:'Speak like a friendly workshop host.'}});
  expect(saved).not.toHaveProperty('speaking_guide');
  expect(heart.requests.some(item=>item.path.endsWith('/download'))).toBe(false);
});

test('offers an explicit download while keeping persona creation available',async({page})=>{
  const heart=await fixture(page);
  heart.runtime.persona_speaking_guide_available=true;
  heart.guideStatus.model_ready=false;
  await page.goto('/streamer/?tab=chat');
  const setup=await openPersona(page);
  await setup.getByRole('textbox',{name:'Persona name',exact:true}).fill('A simple persona');
  await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Friendly and direct.');
  await setup.getByText('Create speaking guide',{exact:true}).click();
  await expect(setup.getByRole('button',{name:'Download Gemma 4 E4B Instruct',exact:true})).toBeVisible();
  await expect(setup.getByRole('button',{name:'Generate speaking guide',exact:true})).toBeDisabled();
  expect(heart.requests.some(item=>item.path.endsWith('/download'))).toBe(false);
  await setup.getByRole('button',{name:'Save AI persona',exact:true}).click();
  await expect(setup).toBeHidden();
  expect(heart.guideJobs).toHaveLength(0);
  expect(heart.requests.find(item=>item.path==='/api/chat/personas')?.body).not.toHaveProperty('speaking_guide_job_id');
});

test('speaking guide follows the draft language and offers its recommended model',async({page})=>{
  const heart=await fixture(page);
  heart.runtime.persona_speaking_guide_available=true;
  await page.goto('/streamer/?tab=chat');
  const setup=await openPersona(page);
  await setup.getByRole('textbox',{name:'Persona name',exact:true}).fill('Polski gospodarz');
  await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Witaj nowych widzów po polsku.');
  await setup.getByText('Create speaking guide',{exact:true}).click();
  await expect(setup.getByText('Gemma 4 E4B Instruct · Downloaded', {exact:true})).toBeVisible();
  await setup.getByRole('combobox',{name:'Persona language',exact:true}).selectOption('pl');
  await expect(setup.getByRole('button',{name:'Download Bielik 4.5B v3.0 Instruct',exact:true})).toBeVisible();
  expect(heart.assistanceRequests.filter(item=>item.path.endsWith('/speaking-guide/status')).map(item=>item.body.language)).toEqual(['en','pl']);
  expect(heart.requests.some(item=>item.path.endsWith('/download'))).toBe(false);
  await setup.getByRole('button',{name:'Generate speaking guide',exact:true}).click();
  await expect.poll(()=>heart.assistanceRequests.find(item=>item.path.endsWith('/speaking-guide'))?.body.language).toBe('pl');
});

test('reopens a busy speaking guide and drops a reviewed guide after an answer changes',async({page})=>{
  const heart=await fixture(page);
  heart.runtime.persona_speaking_guide_available=true;
  await page.goto('/streamer/?tab=chat');
  const setup=await openPersona(page);
  await setup.getByRole('textbox',{name:'Persona name',exact:true}).fill('Quiet host');
  const answer=setup.getByRole('textbox',{name:'Persona question 1',exact:true});
  await answer.fill('Welcome newcomers quietly.');
  const disclosure=setup.getByText('Create speaking guide',{exact:true});
  await disclosure.click();
  await setup.getByRole('button',{name:'Generate speaking guide',exact:true}).click();
  await expect(setup.getByRole('progressbar',{name:'Speaking guide progress'})).toBeVisible();
  await page.getByRole('button',{name:'Close persona setup',exact:true}).click();
  heart.guideStatus.busy=true;
  await openPersona(page);
  await disclosure.click();
  await expect(setup.getByRole('progressbar',{name:'Speaking guide progress'})).toBeVisible();
  await expect.poll(()=>heart.assistanceRequests.filter(r=>r.path.endsWith('/speaking-guide/status')).length).toBe(2);
  heart.guideStatus.busy=false;
  Object.assign(heart.guideJobs[0],{status:'complete',message:'Guide ready',result:{
    guide:{voice:'Quiet and reassuring.',perspective:'',reply_habits:'',boundaries:'',question_ids:['q1']},
    model_id:heart.guideStatus.model_id,source_fingerprint:'guide-input',
  }});
  await expect(setup.getByRole('button',{name:'Generate new guide'})).toBeEnabled();
  await setup.getByRole('button',{name:'Use this guide'}).click();
  await answer.fill('Introduce yourself with a loud cheer.');
  await expect(setup.getByText('The questionnaire has changed.',{exact:false})).toBeVisible();
  await expect(setup.getByRole('button',{name:'Use this guide'})).toHaveCount(0);
  await setup.getByRole('button',{name:'Save AI persona',exact:true}).click();
  await expect(setup).toBeHidden();
  expect(heart.requests.find(item=>item.path==='/api/chat/personas')?.body).not.toHaveProperty('speaking_guide_job_id');
  expect(heart.guideJobs).toHaveLength(1);
});

test('imports and lists every answered question, preserves mixed answer languages and exports the visible draft',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft();value.answer_languages.q20='sv';value.answers.q20='Välkommen till vår gemenskap.';
  await upload(page,value,true);const preview=setup.getByRole('region',{name:'Imported questionnaire answers',exact:true});
  await expect(preview.locator('li')).toHaveCount(20);await expect(preview).toContainText('Välkommen till vår gemenskap.');await expect(preview).toContainText('Swedish');
  await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue('');
  await preview.getByRole('button',{name:'Use imported answers',exact:true}).click();await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue(value.answers.q1);
  await setup.getByRole('combobox',{name:'Persona language',exact:true}).selectOption('en');await expect(setup.getByRole('combobox',{name:'Answer language for question 1',exact:true})).toHaveValue('pl');
  const download=page.waitForEvent('download');await setup.getByRole('button',{name:'Export answers JSON',exact:true}).click();const saved=await download,content=JSON.parse(await readFile((await saved.path())!,'utf8'));
  expect(content.persona.language).toBe('en');expect(content.persona.answers).toEqual(value.answers);expect(content.persona.answer_languages.q1).toBe('pl');expect(content.persona.answer_languages.q20).toBe('sv');
  expect(heart.personas).toHaveLength(0);expect(heart.chatSettings.enabled).toBe(false);expect(heart.assistanceRequests.some(item=>item.path.endsWith('/status')||item.path.endsWith('/improve'))).toBe(false);
});

test('shows the meaningful-answer minimum only after the AI action is clicked',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft(12);value.answers.q12='tiny 12345 lol';
  await upload(page,value);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();
  await expect(setup).not.toContainText('60%');await expect(setup).not.toContainText('12 of the 20');
  await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();await expect(setup.getByRole('alert')).toContainText('12 of the 20 questions (60%)');
  expect(heart.assistanceRequests.filter(item=>item.path.endsWith('/status')||item.path.endsWith('/improve'))).toHaveLength(0);
  for(let step=0;step<2;step++)await setup.getByRole('button',{name:'Next questions',exact:true}).click();
  const finalAnswer=setup.getByRole('textbox',{name:'Persona question 12',exact:true});
  await finalAnswer.fill('Spokojniejszy komentarz.');
  await expect(finalAnswer).toHaveValue('Spokojniejszy komentarz.');
  await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();
  await expect(setup.getByRole('region',{name:'Improve persona answers',exact:true})).toBeVisible();expect(heart.assistanceRequests.filter(item=>item.path.endsWith('/status'))).toHaveLength(0);
});

test('offers an external prompt and reviews pasted AI JSON before applying it',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft(12);
  await upload(page,value);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();await setup.getByRole('button',{name:'Prompt for ChatGPT / Gemini',exact:true}).click();
  await expect(setup.getByRole('textbox',{name:'Answer improvement prompt',exact:true})).toHaveValue(/Spokojny komentarz numer 1\./);
  const result=draft();result.answers.q1='Poprawiona, ale nadal moja odpowiedź.';
  await setup.getByRole('textbox',{name:'AI questionnaire JSON response',exact:true}).fill('```json\n'+JSON.stringify(doc(result))+'\n```');await setup.getByRole('button',{name:'Review AI JSON response',exact:true}).click();
  await expect(setup.getByRole('region',{name:'Imported questionnaire answers',exact:true}).locator('li')).toHaveCount(20);await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue(value.answers.q1);
  await setup.getByRole('button',{name:'Use selected suggestions',exact:true}).click();await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue(result.answers.q1);
  expect(heart.personas).toHaveLength(0);expect(heart.assistanceRequests.some(item=>item.path.endsWith('/status')||item.path.endsWith('/improve'))).toBe(false);
});

test('downloads Gemma only after the local option and its explicit download are selected',async({page})=>{
  const heart=await fixture(page);heart.status.model_ready=false;await page.goto('/streamer/?tab=chat');const setup=await openPersona(page);
  await upload(page,draft(12));await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();
  expect(heart.requests.filter(item=>item.path.endsWith('/download'))).toHaveLength(0);await setup.getByRole('button',{name:'Local Gemma 3 4B Instruct',exact:true}).click();
  const download=setup.getByRole('button',{name:'Download Gemma 3 4B Instruct',exact:true});await expect(download).toBeVisible();expect(heart.requests.filter(item=>item.path.endsWith('/download'))).toHaveLength(0);
  await download.click();await expect.poll(()=>heart.requests.filter(item=>item.path.endsWith('/download')).length).toBe(1);expect(heart.requests.find(item=>item.path.endsWith('/download'))!.path).toBe('/api/chat/models/gemma3-4b-it-q4_k_m/download');await expect(setup.getByRole('progressbar',{name:'Persona improvement model setup progress',exact:true})).toBeVisible();
});

test('reviews all local AI changes and inferred answers without replacing edits until Apply',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft(12);
  await upload(page,value);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();await setup.getByRole('button',{name:'Local Gemma 3 4B Instruct',exact:true}).click();
  await setup.getByRole('checkbox',{name:'Also suggest answers for blank questions'}).check();
  await setup.getByRole('button',{name:'Generate improved answers locally',exact:true}).click();
  await expect(setup.getByRole('progressbar',{name:'Persona answer generation progress',exact:true})).toBeVisible();await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Moja nowsza odpowiedź.');heart.complete();
  expect(heart.assistanceRequests.find(item=>item.path.endsWith('/improve'))?.body.include_unanswered).toBe(true);
  const review=setup.getByRole('region',{name:'AI answer suggestions',exact:true});await expect(review.locator('li')).toHaveCount(20);await expect(review).toContainText('You edited the questionnaire');await expect(review.getByText(/Suggested from your other preferences/)).toHaveCount(8);await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue('Moja nowsza odpowiedź.');
  await expect(review.locator('li').first().getByRole('checkbox',{name:'Use this suggestion'})).not.toBeChecked();
  const inferred=review.locator('li').nth(12).getByRole('checkbox',{name:'Use this suggestion'});
  await expect(inferred).not.toBeChecked();
  await inferred.check();
  await review.getByRole('button',{name:'Use AI suggestions',exact:true}).click();await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue('Moja nowsza odpowiedź.');await expect(setup.getByRole('combobox',{name:'Answer language for question 1',exact:true})).toHaveValue('pl');expect(heart.personas).toHaveLength(0);
});

test('keeps a flagged translation by default and offers an explicit retry',async({page})=>{
  const heart=await fixture(page);
  await page.goto('/streamer/?tab=chat');
  const setup=await openPersona(page),value=draft(12);
  await upload(page,value);
  await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();
  await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();
  await setup.getByRole('button',{name:'Local Gemma 3 4B Instruct',exact:true}).click();
  await setup.getByRole('button',{name:'Generate improved answers locally',exact:true}).click();
  await expect(setup.getByRole('progressbar',{name:'Persona answer generation progress'})).toBeVisible();
  expect(heart.assistanceRequests.find(item=>item.path.endsWith('/improve'))?.body.include_unanswered).toBe(false);
  heart.complete();
  const result=heart.generationJobs[0].result as PersonaAssistanceResult;
  result.language_reviews={q1:{expected:['pl'],detected:'en'}};
  result.draft.answers.q1='I usually keep my answers short.';
  const review=setup.getByRole('region',{name:'AI answer suggestions'}),first=review.locator('li').first();
  await expect(first).toContainText('Check the language');
  await expect(first.getByRole('checkbox')).not.toBeChecked();
  await expect(review.getByRole('button',{name:'Try again from my answers'})).toBeVisible();
  await review.getByRole('button',{name:'Use AI suggestions',exact:true}).click();
  await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue(value.answers.q1);
  await expect(setup.getByRole('textbox',{name:'Persona question 2',exact:true})).toHaveValue(result.draft.answers.q2);
});

test('cancels a local generation and keeps the source answers',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft(12);
  await upload(page,value);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();await setup.getByRole('button',{name:'Local Gemma 3 4B Instruct',exact:true}).click();await setup.getByRole('button',{name:'Generate improved answers locally',exact:true}).click();await setup.getByRole('button',{name:'Stop answer generation',exact:true}).click();
  await expect(setup).toContainText('Answer generation stopped.');await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue(value.answers.q1);expect(heart.personas).toHaveLength(0);
});

test('saves a partial questionnaire from the first step and preserves concurrent live settings',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page);await setup.getByRole('textbox',{name:'Persona name',exact:true}).fill('Partial host');await setup.getByRole('combobox',{name:'Default answer language',exact:true}).selectOption('pl');await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Spokojny, ciekawski prowadzący.');
  heart.chatSettings.enabled=true;heart.chatSettings.max_tokens=91;
  await expect(setup).not.toContainText('60%');await setup.getByRole('button',{name:'Save AI persona',exact:true}).click();await expect(setup).toBeHidden();
  expect(heart.personas).toHaveLength(1);expect(heart.personas[0].language).toBe('en');expect(heart.personas[0].answers.q1).toBe('Spokojny, ciekawski prowadzący.');expect(heart.personas[0].answer_languages?.q1).toBe('pl');expect(heart.personas[0].answers.q20).toBe('');
  expect(heart.chatSettings).toMatchObject({enabled:true,max_tokens:91,persona_id:heart.personas[0].id});expect(heart.requests.find(request=>request.path.endsWith('/settings/persona'))?.body).toEqual({persona_id:heart.personas[0].id});
});

test('keeps edits and answer languages made after preparing an external prompt',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),original=draft(12);
  await upload(page,original);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();
  await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();await setup.getByRole('button',{name:'Prompt for ChatGPT / Gemini',exact:true}).click();
  const first=setup.getByRole('textbox',{name:'Persona question 1',exact:true}),secondLanguage=setup.getByRole('combobox',{name:'Answer language for question 2'});
  await first.fill('Zmieniona przeze mnie odpowiedź.');await secondLanguage.selectOption('sv');
  const returned=draft(3);returned.answers.q1='Sugestia sprzed edycji.';returned.answers.q2='Poprzedni język.';returned.answers.q3='Nieoczekiwany żart.';
  await setup.getByRole('textbox',{name:'AI questionnaire JSON response'}).fill(JSON.stringify(doc(returned)));
  await setup.getByRole('button',{name:'Review AI JSON response'}).click();
  const review=setup.getByRole('region',{name:'Imported questionnaire answers'});
  await expect(review.locator('li').nth(0).getByRole('checkbox')).not.toBeChecked();await expect(review.locator('li').nth(1).getByRole('checkbox')).not.toBeChecked();
  await review.getByRole('button',{name:'Use selected suggestions'}).click();
  await expect(first).toHaveValue('Zmieniona przeze mnie odpowiedź.');await expect(secondLanguage).toHaveValue('sv');
  await expect(setup.getByRole('textbox',{name:'Persona question 2',exact:true})).toHaveValue(original.answers.q2);
  await expect(setup.getByRole('textbox',{name:'Persona question 3',exact:true})).toHaveValue(returned.answers.q3);
  await expect(setup.getByRole('textbox',{name:'Persona question 4',exact:true})).toHaveValue(original.answers.q4);
  expect(heart.assistanceRequests.at(-1)?.body.original_draft).toMatchObject({answers:{q1:original.answers.q1},answer_languages:{q2:'pl'}});
});

test('a stale edit keeps the original intact and can be saved as a separate persona',async({page})=>{
  const heart=await fixture(page),stamp='2026-11-20T11:22:33.456789+00:00';
  heart.personas.push({...draft(2),id:'other-tab',created_at:stamp,updated_at:stamp,personalization:'prompt',is_ai:true});
  let conditionalVersion='';
  await page.route(`${HEART}/api/chat/personas/other-tab?**`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    conditionalVersion=new URL(route.request().url()).searchParams.get('expected_updated_at')??'';
    await route.fulfill({headers,status:409,contentType:'application/json',body:JSON.stringify({detail:'Another window saved a newer version.'})});
  });
  await page.goto('/streamer/?tab=chat');
  let setup=await openPersona(page);
  await setup.getByRole('combobox',{name:'Edit a saved persona'}).selectOption('other-tab');
  await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Moje nowe słowa.');
  await page.reload();
  setup=await openPersona(page);
  await setup.getByRole('button',{name:'Save AI persona',exact:true}).click();
  await setup.getByRole('button',{name:'Keep my edits as a new draft'}).click();
  expect(conditionalVersion).toBe(stamp);
  await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue('Moje nowe słowa.');
  await setup.getByRole('button',{name:'Save AI persona',exact:true}).click();
  await expect.poll(()=>heart.personas.length).toBe(2);
  expect(heart.personas[0].answers.q1).toBe(draft(2).answers.q1);
  expect(heart.personas[1].name).toContain('(copy)');
});

test('switching personas protects dirty answers and clears the previous improvement preview',async({page})=>{
  const heart=await fixture(page);
  heart.personas.push({...draft(12),id:'saved-host',created_at:'',updated_at:'',personalization:'prompt',is_ai:true});
  await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),select=setup.getByRole('combobox',{name:'Edit a saved persona'});
  await upload(page,draft(12));await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();
  await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();await setup.getByRole('button',{name:'Prompt for ChatGPT / Gemini',exact:true}).click();
  const first=setup.getByRole('textbox',{name:'Persona question 1',exact:true});await first.fill('Edited in this draft.');
  await select.selectOption('saved-host');await setup.getByRole('button',{name:'Keep editing'}).click();await expect(select).toHaveValue('');await expect(first).toHaveValue('Edited in this draft.');
  await select.selectOption('saved-host');await setup.getByRole('button',{name:'Discard edits and switch'}).click();
  await expect(first).toHaveValue(heart.personas[0].answers.q1);await expect(setup.getByRole('textbox',{name:'Answer improvement prompt'})).toHaveCount(0);
  expect(heart.assistanceRequests.filter(item=>item.path.endsWith('/improve'))).toHaveLength(0);
});

test('editing, choosing and removing personas are separate Live actions',async({page})=>{
  const heart=await fixture(page),stamp='2026-11-04T12:00:00Z';
  heart.personas.push({...draft(2),name:'Live host',id:'live-host',created_at:stamp,updated_at:stamp,personalization:'prompt',is_ai:true},
    {...draft(2),name:'Backup host',id:'backup-host',created_at:stamp,updated_at:stamp,personalization:'prompt',is_ai:true});
  Object.assign(heart.chatSettings,{persona_id:'live-host',language:'en',enabled:true});
  await page.goto('/streamer/?tab=chat');
  let setup=await openPersona(page);
  const select=()=>setup.getByRole('combobox',{name:'Edit a saved persona'});
  await expect(select()).toHaveValue('live-host');
  await select().selectOption('backup-host');
  await setup.getByRole('textbox',{name:'Persona name',exact:true}).fill('Edited backup host');
  await expect(setup.getByRole('button',{name:'Use this persona for Live'})).toBeDisabled();
  await setup.getByRole('button',{name:'Save AI persona',exact:true}).click();
  await expect(setup).toBeHidden();
  expect(heart.chatSettings).toMatchObject({persona_id:'live-host',language:'en',enabled:true});
  expect(heart.requests.filter(request=>request.path.endsWith('/settings/persona'))).toHaveLength(0);

  setup=await openPersona(page);
  await select().selectOption('backup-host');
  await setup.getByRole('button',{name:'Use this persona for Live'}).click();
  await expect(setup).toBeHidden();
  expect(heart.chatSettings).toMatchObject({persona_id:'backup-host',language:'pl',enabled:true});

  setup=await openPersona(page);
  await setup.getByRole('button',{name:'Remove persona',exact:true}).click();
  const confirmation=setup.getByRole('group',{name:'Confirm persona removal'});
  await expect(confirmation).toContainText('This will turn off the Live companion.');
  await confirmation.getByRole('button',{name:'Keep persona'}).click();
  await expect(confirmation).toHaveCount(0);
  expect(heart.personas).toHaveLength(2);
  await setup.getByRole('button',{name:'Remove persona',exact:true}).click();
  await confirmation.getByRole('button',{name:'Confirm removal'}).click();
  await expect(setup).toBeHidden();
  expect(heart.personas.map(item=>item.id)).toEqual(['live-host']);
  expect(heart.chatSettings).toMatchObject({persona_id:null,enabled:false});
});

test('JSON and the external AI prompt remain available in Simple without a local AI engine',async({page})=>{
  const heart=await fixture(page);heart.runtime.runtime_available=false;
  await page.goto('/streamer/?tab=chat');await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Simple',exact:true}).click();
  await page.getByRole('region',{name:'Chat companion setup',exact:true}).getByRole('button',{name:'Create / import persona',exact:true}).click();const setup=page.getByRole('region',{name:'Twenty-question persona setup',exact:true});
  await upload(page,draft(12));await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();await setup.getByRole('button',{name:'Prompt for ChatGPT / Gemini',exact:true}).click();
  await expect(setup.getByRole('textbox',{name:'Answer improvement prompt',exact:true})).toHaveValue(/Spokojny komentarz/);
  expect(heart.requests.some(item=>item.path.endsWith('/download')||item.path.endsWith('/runtime/install'))).toBe(false);expect(heart.assistanceRequests.some(item=>item.path.endsWith('/status')||item.path.endsWith('/improve'))).toBe(false);
});

test('retries a first save with the same receipt after reloading the tab',async({page})=>{
  const heart=await fixture(page),receipts:string[]=[];
  await page.route(url=>url.pathname==='/api/chat/personas'&&url.searchParams.has('request_id'),async route=>{
    if(route.request().method()!=='POST')return route.fallback();
    receipts.push(new URL(route.request().url()).searchParams.get('request_id')!);
    if(receipts.length===1)return route.fulfill({headers,status:503,json:{detail:'Save response interrupted.'}});
    await route.fallback();
  });
  await page.goto('/streamer/?tab=chat');let setup=await openPersona(page);
  await setup.getByRole('textbox',{name:'Persona name',exact:true}).fill('Save once');await setup.getByRole('textbox',{name:'Persona question 1',exact:true}).fill('Be friendly.');
  await setup.getByRole('button',{name:'Save AI persona'}).click();await expect(setup.getByRole('alert')).toContainText('Save response interrupted');
  await page.reload();setup=await openPersona(page);await setup.getByRole('button',{name:'Save AI persona'}).click();
  await expect(setup).toBeHidden();expect(receipts).toHaveLength(2);expect(receipts[1]).toMatch(/^[a-f0-9]{32}$/);expect(receipts[1]).toBe(receipts[0]);expect(heart.personas).toHaveLength(1);
});

test('a local improvement started before first save follows the saved persona only',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');let setup=await openPersona(page);
  await upload(page,draft(12));await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();
  await setup.getByRole('button',{name:'Improve answers with AI'}).click();await setup.getByRole('button',{name:'Local Gemma 3 4B Instruct'}).click();await setup.getByRole('button',{name:'Generate improved answers locally'}).click();
  await expect(setup.getByRole('button',{name:'Stop answer generation'})).toBeVisible();
  await setup.getByRole('button',{name:'Save AI persona'}).click();await expect(setup).toBeHidden();heart.complete();
  setup=await openPersona(page);await expect(setup.getByRole('region',{name:'AI answer suggestions'})).toBeVisible();
  await setup.getByRole('combobox',{name:'Edit a saved persona'}).selectOption('');
  await expect(setup.getByRole('region',{name:'AI answer suggestions'})).toHaveCount(0);await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue('');
  expect(heart.generationJobs).toHaveLength(1);
});

test('catches over-budget combinations before applying individually valid AI suggestions',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),original=draft();
  for(const id of ids)original.answers[id]='g'.repeat(300);
  await upload(page,original);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Improve answers with AI'}).click();
  await setup.getByRole('button',{name:'Local Gemma 3 4B Instruct'}).click();await setup.getByRole('button',{name:'Generate improved answers locally'}).click();
  await expect(setup.getByRole('button',{name:'Stop answer generation'})).toBeVisible();heart.complete();
  const result=heart.generationJobs[0].result as PersonaAssistanceResult;
  result.draft.answers={...original.answers,q1:'s'.repeat(200),q2:'L'.repeat(400)};
  result.message='Reviewed selected answers. Some questions kept their original text.';
  const review=setup.getByRole('region',{name:'AI answer suggestions'}),apply=review.getByRole('button',{name:'Use AI suggestions'});
  await expect(review).toContainText(result.message);await expect(apply).toBeEnabled();
  await review.locator('li').nth(0).getByRole('checkbox').uncheck();await expect(review).toContainText('exceed the questionnaire limit by 100 characters');await expect(apply).toBeDisabled();
  await review.locator('li').nth(1).getByRole('checkbox').uncheck();await expect(apply).toBeEnabled();
  await apply.click();await expect(setup.getByRole('textbox',{name:'Persona question 2',exact:true})).toHaveValue(original.answers.q2);
});

test('ignores malformed improvement history without breaking the questionnaire',async({page})=>{
  await fixture(page);const key=`mymio:persona-answer-assistance:v1:${HEART}`;
  await page.addInitScript(({key})=>sessionStorage.setItem(key,JSON.stringify({request_id:'a'.repeat(32),source:{name:'Broken history',language:'pl',answers:{q1:'Spokojny głos.'}}})),{key});
  await page.goto('/streamer/?tab=chat');const setup=await openPersona(page);await expect(setup.getByRole('button',{name:'Improve answers with AI',exact:true})).toBeVisible();await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue('');
  expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).toBeNull();
});

test('a deleted model setup task stops polling and allows rechecking without losing answers',async({page})=>{
  const heart=await fixture(page);heart.status.model_ready=false;await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft(12);
  await upload(page,value);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Improve answers with AI',exact:true}).click();await setup.getByRole('button',{name:'Local Gemma 3 4B Instruct',exact:true}).click();await setup.getByRole('button',{name:'Download Gemma 3 4B Instruct',exact:true}).click();await expect.poll(()=>heart.jobs.length).toBe(1);heart.assistanceControl.setupMissing=true;
  await expect(setup.getByRole('alert')).toContainText('setup task is no longer available');await expect(setup.getByRole('button',{name:'Check local model',exact:true})).toBeEnabled();await expect(setup.getByRole('progressbar',{name:'Persona improvement model setup progress',exact:true})).toHaveCount(0);await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue(value.answers.q1);
  const checks=heart.jobChecks.length;await page.waitForTimeout(1200);expect(heart.jobChecks).toHaveLength(checks);
});

test('default answer language changes only blank questions after import',async({page})=>{
  const heart=await fixture(page);await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft(12);value.answers.q2='Friendly but concise replies.';value.answer_languages.q2='en';
  await upload(page,value);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('combobox',{name:'Persona language',exact:true}).selectOption('sv');await setup.getByRole('combobox',{name:'Default answer language',exact:true}).selectOption('de');
  await expect(setup.getByRole('combobox',{name:'Answer language for question 1',exact:true})).toHaveValue('pl');await expect(setup.getByRole('combobox',{name:'Answer language for question 2',exact:true})).toHaveValue('en');
  for(let step=0;step<3;step++)await setup.getByRole('button',{name:'Next questions',exact:true}).click();await expect(setup.getByRole('combobox',{name:'Answer language for question 13',exact:true})).toHaveValue('de');await setup.getByRole('textbox',{name:'Persona question 13',exact:true}).fill('Freundliche, respektvolle Antworten.');await setup.getByRole('combobox',{name:'Persona language',exact:true}).selectOption('it');await expect(setup.getByRole('combobox',{name:'Answer language for question 13',exact:true})).toHaveValue('de');
  const download=page.waitForEvent('download');await setup.getByRole('button',{name:'Export answers JSON',exact:true}).click();await download;const exported=heart.assistanceRequests.find(item=>item.path.endsWith('/export'))!.body as unknown as PersonaDraft;
  expect(exported.language).toBe('it');expect(exported.answer_languages).toMatchObject({q1:'pl',q2:'en',q12:'pl',q13:'de',q20:'de'});expect(exported.answers.q1).toBe(value.answers.q1);expect(exported.answers.q2).toBe(value.answers.q2);
});

test('JSON export opens the chosen save location first and confirms saved only after file commit',async({page})=>{
  const heart=await fixture(page,'hold');await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft();value.answer_languages.q20='sv';value.answers.q20='Välkommen till vår gemenskap.';
  await upload(page,value);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Export answers JSON',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>Boolean((window as unknown as {releasePersonaSave?:()=>void}).releasePersonaSave))).toBe(true);await expect(setup).not.toContainText('Saved personality-backup.json');
  const events=await page.evaluate(()=>(window as unknown as {personaSaveEvents:Array<{event:string;options?:{types:Array<{accept:Record<string,string[]>}>};bytes?:number[]}>}).personaSaveEvents);
  expect(events[0].event).toBe('picker');expect(events[0].options?.types[0].accept).toEqual({'application/json':['.json']});const written=JSON.parse(Buffer.from(events.find(event=>event.event==='write')!.bytes!).toString('utf8'));
  expect(written.persona.answers.q1).toBe(value.answers.q1);expect(written.persona.answer_languages).toMatchObject({q1:'pl',q20:'sv'});expect(heart.assistanceRequests.filter(item=>item.path.endsWith('/export'))).toHaveLength(1);
  await page.evaluate(()=>(window as unknown as {releasePersonaSave:()=>void}).releasePersonaSave());await expect(setup).toContainText('Saved personality-backup.json');
});

test('cancelling the JSON save picker makes no export request and keeps the questionnaire',async({page})=>{
  const heart=await fixture(page,'cancel');await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft(12);await upload(page,value);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Export answers JSON',exact:true}).click();
  await expect(setup).toContainText('Export was not started or saved.');expect(heart.assistanceRequests.filter(item=>item.path.endsWith('/export'))).toHaveLength(0);await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue(value.answers.q1);
});

test('a JSON file write failure is explained clearly without claiming it was saved',async({page})=>{
  await fixture(page,'fail');await page.goto('/streamer/?tab=chat');const setup=await openPersona(page),value=draft(12);await upload(page,value);await setup.getByRole('button',{name:'Use imported answers',exact:true}).click();await setup.getByRole('button',{name:'Export answers JSON',exact:true}).click();
  await expect(setup.getByRole('alert')).toContainText('read-only');await expect(setup).not.toContainText('Saved personality-backup.json');await expect(setup.getByRole('textbox',{name:'Persona question 1',exact:true})).toHaveValue(value.answers.q1);expect(await page.evaluate(()=>(window as unknown as {personaSaveEvents:Array<{event:string}>}).personaSaveEvents.some(event=>event.event==='aborted'))).toBe(true);
});
