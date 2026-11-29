import {test,expect,type Page} from '@playwright/test';
import type {ChatModel} from '../src/lib/live-chat';
import {HEART,mockHeart} from './heart-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};
async function expression(page:Page){
  const heart=await mockHeart(page),codes=['en','pl','de','fr','it','sv','es'];
  heart.profiles.push({id:'neutral-voice',name:'Neutral-only voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  const models:ChatModel[]=[{id:'multi',name:'Small multilingual planner',parameters:'.6B',quantization:'Q8_0',size_bytes:600000000,license:'Apache-2.0',languages:['English','Polish','German','French','Italian','Swedish','Spanish'],language_codes:codes,source_url:'https://huggingface.co/example/multi',status:'ready',speed_hint:'A local fixture model.',recommended:false},{id:'tiny-en',name:'Tiny English planner',parameters:'.135B',quantization:'Q4_K_M',size_bytes:100000000,license:'Apache-2.0',languages:['English'],language_codes:['en'],source_url:'https://huggingface.co/example/tiny',status:'available',speed_hint:'English only; test intended messages.',recommended:false}];
  let settings={enabled:true,model_selection:'auto',model_id:'multi',donation_language:'auto',max_segments:4,timeout_seconds:8},jobs:unknown[]=[];
  const requests=heart.requests,control={saveError:'',previewSource:'llm',previewReason:'',available:true};
  await page.route(`${HEART}/api/speech-expression/**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname,json=(value:unknown,status=200)=>route.fulfill({headers,status,contentType:'application/json',body:JSON.stringify(value)});
    if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(request.method()==='GET'){
      if(path.endsWith('/settings'))await json(settings);
      else if(path.endsWith('/models'))await json(models);
      else await json({enabled:settings.enabled,available:control.available&&settings.enabled,model_selection:settings.model_selection,automatic_model_id:'multi',model_id:control.available?(settings.model_selection==='manual'?settings.model_id:'multi'):null,model_name:settings.model_selection==='manual'?models.find(model=>model.id===settings.model_id)?.name:'Small multilingual planner',message:control.available?null:'Words and punctuation guide this reading.'});return;
    }
    const body=request.postDataJSON();requests.push({path,body});
    if(path.endsWith('/render')){
      expect(new URL(request.url()).searchParams.get('cancel_on_disconnect')).toBe('true');
      expect(body.align_words).toBe(false);
    }
    if(path.endsWith('/settings')){if(control.saveError){await json({detail:control.saveError},503);return;}settings={...body};await json(settings);return;}
    const text=String(body.text),split=text.indexOf(' But '),segments=control.previewSource==='llm'&&split>0?[{index:0,start_char:0,end_char:split,text:text.slice(0,split),emotion:'excited',speech_type:'conversation',pace:'brisk'},{index:1,start_char:split,end_char:text.length,text:text.slice(split),emotion:'calm',speech_type:'whisper',pace:'slow'}]:[{index:0,start_char:0,end_char:text.length,text,emotion:'neutral',speech_type:'normal',pace:'normal'}];
    const chosen=body.mode==='manual'?body.segments:segments;
    const plan={source:body.mode==='manual'?'manual':settings.enabled?control.previewSource:'off',available:true,reason:control.previewReason||(!settings.enabled?'Automatic expression is off.':null),model_id:'multi',language:body.language,text_sha256:'fixture-sha',segments:chosen.map((segment:Record<string,unknown>,index:number)=>({...segment,index,reference_id:'ref-test',reference_match:'primary',reference_fallback:true,reference_emotion:'neutral',reference_speech_type:'normal'})),readiness:{renderable:true,reasons:[]},timings:{analysis_seconds:.3}};
    await json(path.endsWith('/render')?{id:'private-style',audio_url:'/api/audio/private-style.wav',duration:1,sample_rate:24000,delivery_plan:plan}:plan);
  });
  await page.route(`${HEART}/api/jobs`,async route=>{if(route.request().method()==='GET')await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(jobs)});else await route.fallback();});
  await page.route(`${HEART}/api/chat/models/*/download`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    const path=new URL(route.request().url()).pathname,id=path.split('/').at(-2)!;requests.push({path,body:{}});models.find(model=>model.id===id)!.status='ready';const job={id:'download-1',kind:`chat:model:${id}`,status:'complete',progress:100,message:'The model is ready.',eta_seconds:null,result:null};jobs=[job];await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(job)});
  });
  return {...heart,models,requests,control,get settings(){return settings;}};
}


const panel=(page:Page)=>page.getByRole('region',{name:'Voice expression and delivery',exact:true});
const editor=(page:Page)=>panel(page).getByRole('region',{name:'Speaking styles',exact:true});
const message="I'm excited! But I need a quiet moment.";
async function openPreview(page:Page){
  await page.goto('/settings/#voice-expression');
  await panel(page).getByRole('combobox',{name:'Delivery preview voice',exact:true}).selectOption('neutral-voice');
  await panel(page).getByRole('textbox',{name:'Delivery preview message',exact:true}).fill(message);
}

test('automatic phrasing defaults to fluent and preserves an explicitly saved separate choice',async({page})=>{
  const heart=await expression(page);await page.goto('/settings/#voice-expression');
  const settings=panel(page);await settings.getByText('Advanced delivery settings',{exact:true}).click();
  const grouping=settings.getByRole('combobox',{name:'Automatic style phrasing',exact:true});
  await expect(grouping).toHaveValue('fluent');expect(heart.requests).toHaveLength(0);
  await expect(settings.getByRole('button',{name:'Save voice expression',exact:true})).toBeDisabled();
  await grouping.selectOption('precise');expect(heart.requests).toHaveLength(0);
  await settings.getByRole('button',{name:'Save voice expression',exact:true}).click();
  await expect.poll(()=>heart.requests.filter(request=>request.path.endsWith('/settings')).length).toBe(1);
  expect(heart.requests.find(request=>request.path.endsWith('/settings'))?.body).toMatchObject({render_grouping:'precise'});
  await page.reload();await settings.getByText('Advanced delivery settings',{exact:true}).click();
  await expect(grouping).toHaveValue('precise');
  expect(heart.requests.some(request=>/render|plan|download/.test(request.path))).toBe(false);
});

test('offers the recommended Polish model while automatic style uses an installed multilingual fallback',async({page})=>{
  const heart=await expression(page);
  const preferred={...heart.models[1],id:'bielik-1.5b-v3-q4',name:'Bielik 1.5B',language_codes:['pl']};
  heart.models.push(preferred);
  await page.route(`${HEART}/api/speech-expression/status`,route=>route.fulfill({headers,contentType:'application/json',
    body:JSON.stringify({enabled:true,available:true,model_selection:'auto',automatic_model_id:preferred.id,model_id:'multi',model_name:'Small multilingual planner'})}));
  await page.goto('/settings/#voice-expression');
  const settings=panel(page);
  await expect(settings.getByText('Automatic speaking styles are ready',{exact:true})).toBeVisible();
  await settings.getByText('Advanced delivery settings',{exact:true}).click();
  await expect(settings.getByRole('heading',{name:'Recommended model: Bielik 1.5B'})).toBeVisible();
  const download=settings.getByRole('button',{name:'Download recommended style model',exact:true});
  await expect(download).toBeVisible();expect(heart.requests).toHaveLength(0);
  await download.click();
  await expect.poll(()=>heart.requests.filter(item=>item.path.endsWith('/bielik-1.5b-v3-q4/download')).length).toBe(1);
  expect(heart.settings.model_selection).toBe('auto');
});

test('keeps model choices advanced and downloads only the explicitly selected compatible model',async({page})=>{
  const heart=await expression(page);await page.goto('/settings/#voice-expression');const settings=panel(page);
  await expect(settings.getByText('Advanced delivery settings',{exact:true})).toBeVisible();
  await expect(settings.getByRole('combobox',{name:'Delivery model selection',exact:true})).toBeHidden();
  expect(heart.requests).toHaveLength(0);
  await settings.getByText('Advanced delivery settings',{exact:true}).click();
  await expect(settings.getByRole('combobox',{name:'Delivery model selection',exact:true})).toHaveValue('auto');
  await expect(settings).toContainText('Small multilingual planner');
  await settings.getByRole('combobox',{name:'Delivery model selection',exact:true}).selectOption('manual');
  await expect(settings.getByRole('combobox',{name:'Delivery model',exact:true}).getByRole('option',{name:/Tiny English/})).toHaveCount(0);
  await settings.getByRole('combobox',{name:'Donation delivery language',exact:true}).selectOption('en');
  await settings.getByRole('combobox',{name:'Delivery model',exact:true}).selectOption('tiny-en');
  expect(heart.requests).toHaveLength(0);
  await settings.getByRole('button',{name:'Download selected delivery model',exact:true}).click();
  await expect.poll(()=>heart.requests.filter(request=>request.path.endsWith('/download')).length).toBe(1);
  await expect(settings).toContainText('Tiny English planner');
  await settings.getByRole('spinbutton',{name:'Maximum delivery segments',exact:true}).fill('2');
  await settings.getByRole('button',{name:'Save voice expression',exact:true}).click();
  await expect.poll(()=>heart.settings).toMatchObject({model_selection:'manual',model_id:'tiny-en',donation_language:'en',max_segments:2});
  await page.reload();await settings.getByText('Advanced delivery settings',{exact:true}).click();
  await expect(settings.getByRole('combobox',{name:'Delivery model',exact:true})).toHaveValue('tiny-en');
  await expect(settings.getByRole('spinbutton',{name:'Maximum delivery segments',exact:true})).toHaveValue('2');
});

test('explicit suggestions preserve every word and show per-section style and pace without generating audio',async({page})=>{
  const heart=await expression(page);await openPreview(page);
  await editor(page).getByRole('combobox',{name:'Speaking styles language',exact:true}).selectOption('pl');
  expect(heart.requests).toHaveLength(0);
  await editor(page).getByRole('button',{name:'Analyse speaking styles',exact:true}).click();
  await expect(editor(page)).toContainText('Suggested by your local model');
  await expect(editor(page).getByRole('article')).toHaveCount(2);
  await expect(editor(page).getByRole('combobox',{name:'Emotion for section 1',exact:true})).toHaveValue('excited');
  await expect(editor(page).getByRole('combobox',{name:'Pace for section 1',exact:true})).toHaveValue('brisk');
  await expect(editor(page).getByRole('combobox',{name:'Speech style for section 2',exact:true})).toHaveValue('whisper');
  await expect(panel(page).getByRole('textbox',{name:'Delivery preview message',exact:true})).toHaveValue(message);
  expect((await editor(page).locator('.speech-delivery-exact-text').allTextContents()).join('')).toBe(message);
  expect(heart.requests.find(request=>request.path.endsWith('/plan'))?.body).toMatchObject({text:message,language:'pl',profile_id:'neutral-voice',mode:'automatic'});
  expect(heart.requests.some(request=>request.path.endsWith('/render')||request.path==='/api/synthesize'||request.path.endsWith('/download'))).toBe(false);
});

test('keeps failed settings and gives an honest editable fallback when local suggestions are unavailable',async({page})=>{
  const heart=await expression(page);heart.control.saveError='The local model is busy. Your saved expression settings are kept.';
  await openPreview(page);const settings=panel(page);
  await settings.getByRole('checkbox',{name:'Analyse donations and AI replies',exact:true}).uncheck();
  await settings.getByRole('button',{name:'Save voice expression',exact:true}).click();
  await expect(settings.getByRole('alert')).toContainText('Your saved expression settings are kept');
  expect(heart.settings.enabled).toBe(true);
  await expect(settings.getByRole('checkbox',{name:'Analyse donations and AI replies',exact:true})).not.toBeChecked();
  await expect(settings).toContainText('Unsaved voice expression changes');
  await expect(editor(page).getByRole('button',{name:'Analyse speaking styles',exact:true})).toBeDisabled();
  await settings.getByRole('button',{name:'Discard expression draft',exact:true}).click();
  heart.control.previewSource='neutral';heart.control.previewReason='The local planner is busy. A neutral delivery is used.';
  await editor(page).getByRole('button',{name:'Analyse speaking styles',exact:true}).click();
  await expect(editor(page)).toContainText('Natural fallback prepared');
  await expect(editor(page)).toContainText('The local planner is busy');
  await expect(editor(page).getByRole('combobox',{name:'Emotion for section 1',exact:true})).toHaveValue('neutral');
  await expect(editor(page)).not.toContainText('Suggested by your local model');
  await settings.getByRole('checkbox',{name:'Analyse donations and AI replies',exact:true}).uncheck();
  await settings.getByRole('button',{name:'Discard expression draft',exact:true}).click();
  await editor(page).getByRole('radio',{name:/^Choose styles/}).check();
  await expect(editor(page).getByRole('button',{name:'Hear preview',exact:true})).toBeEnabled();
  await expect(editor(page).getByRole('combobox',{name:'Emotion for section 1',exact:true})).toHaveValue('neutral');
});

test('names the actual fallback take and deep-links the precise missing style to the recording coach',async({page})=>{
  const heart=await expression(page);await openPreview(page);
  await editor(page).getByRole('button',{name:'Analyse speaking styles',exact:true}).click();
  const section=editor(page).getByRole('article').last();
  await expect(section.getByRole('combobox',{name:'Speech style for section 2',exact:true})).toHaveValue('whisper');
  await expect(section).toContainText('Closest available recording: My calm reference');
  await expect(section).toContainText('using neutral / normal');
  await expect(section).not.toContainText('ref-test');
  await expect(section.getByRole('link',{name:'Add this style in My Voices',exact:true})).toHaveAttribute('href',`${process.env.MYMIO_LIVE_TEST_PREFIX??''}/voices/?emotion=calm&speech_type=whisper#your-voice`);
  expect(heart.requests.some(request=>request.path.endsWith('/render'))).toBe(false);
});

test('hears private real PCM only on request and restores manual choices without restoring stale audio',async({page})=>{
  const heart=await expression(page);await page.setViewportSize({width:320,height:900});await openPreview(page);
  await editor(page).getByRole('radio',{name:/^Choose styles/}).check();
  await expect(editor(page).getByRole('article')).toHaveCount(2);
  await editor(page).getByRole('combobox',{name:'Emotion for section 2',exact:true}).selectOption('calm');
  await editor(page).getByRole('combobox',{name:'Speech style for section 2',exact:true}).selectOption('whisper');
  expect(heart.requests).toHaveLength(0);
  await editor(page).getByRole('button',{name:'Hear preview',exact:true}).click();
  const audio=editor(page).getByLabel('Speaking styles audio preview');
  await expect(audio).toHaveAttribute('src',/private-style/);
  expect(await audio.evaluate(node=>(node as HTMLAudioElement).paused)).toBe(true);
  expect(heart.requests.find(request=>request.path.endsWith('/render'))?.body).toMatchObject({mode:'manual',quality:'profile',profile_id:'neutral-voice'});
  expect(heart.requests.some(request=>/donation|queue|download/.test(request.path))).toBe(false);
  await page.reload();
  await expect(panel(page).getByRole('textbox',{name:'Delivery preview message',exact:true})).toHaveValue(message);
  await expect(panel(page).getByRole('combobox',{name:'Delivery preview voice',exact:true})).toHaveValue('neutral-voice');
  await expect(editor(page).getByRole('combobox',{name:'Speech style for section 2',exact:true})).toHaveValue('whisper');
  await expect(editor(page).getByLabel('Speaking styles audio preview')).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1)).toBe(false);
});

test('guides a user with no saved voices and never analyses or downloads automatically',async({page})=>{
  const heart=await expression(page);heart.profiles.splice(0);await page.goto('/settings/#voice-expression');
  await expect(panel(page).getByRole('link',{name:'Create your first voice',exact:true})).toHaveAttribute('href',`${process.env.MYMIO_LIVE_TEST_PREFIX??''}/voices/`);
  await expect(editor(page)).toHaveCount(0);
  await expect(editor(page).getByRole('button',{name:'Hear preview',exact:true})).toHaveCount(0);
  expect(heart.requests).toHaveLength(0);
});

test('Simple private voice testing hides phrase editors while preserving automatic delivery and playback',async({page})=>{
  const heart=await expression(page);await page.goto('/settings/#voice-expression');
  await panel(page).getByRole('combobox',{name:'Delivery preview voice',exact:true}).selectOption('neutral-voice');
  const message='Keep this private preview exactly as written.';
  await panel(page).getByRole('textbox',{name:'Delivery preview message',exact:true}).fill(message);
  const view=page.getByRole('group',{name:'Interface view',exact:true});
  await view.getByRole('button',{name:'Simple',exact:true}).click();
  await expect(editor(page).locator('.speech-delivery-modes')).toBeHidden();
  // Simple Settings keeps this optional private test behind its disclosure.
  await panel(page).getByText('Try these saved settings',{exact:true}).click();
  await editor(page).getByRole('button',{name:'Analyse speaking styles',exact:true}).click();
  await expect(editor(page).locator('.speech-delivery-sections')).toBeHidden();
  await editor(page).getByRole('button',{name:'Hear preview',exact:true}).click();
  await expect(editor(page).getByLabel('Speaking styles audio preview')).toBeVisible();
  // Prepared automatic suggestions are sent as explicit sections, so rendering
  // reuses the analysis rather than asking the model to classify the text again.
  expect(heart.requests.find(request=>request.path.endsWith('/render'))?.body).toMatchObject({mode:'manual',text:message,quality:'profile',segments:[{text:message}]});
  expect(heart.requests.filter(request=>request.path.endsWith('/plan'))).toHaveLength(1);
  await view.getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(editor(page).getByRole('radio',{name:/Suggest delivery/})).toBeChecked();
  await expect(editor(page).locator('.speech-delivery-sections')).toBeVisible();
});
