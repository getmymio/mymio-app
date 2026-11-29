import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';
import {test,expect,type Page} from '@playwright/test';
import {deliveryReady,deliveryRequest,initialDeliveryDraft,MAX_DELIVERY_GROUPS,phraseDeliveryChoices,punctuationDelivery,readDeliveryDraft} from '../src/lib/expressive-speech';
import {HEART,mockHeart,silentWav} from './heart-fixture';

test('manual phrases keep the beginning, Unicode, punctuation, whitespace and final words exactly',()=>{
  const text='  Cześć wszystkim! Jak się macie? Dziękuję, to naprawdę wiele dla mnie znaczy... Do zobaczenia.  ';
  const choices=phraseDeliveryChoices(text);
  expect(choices.length).toBe(5);
  expect(choices.map(choice=>choice.text).join('')).toBe(text);
  expect(choices[0]).toMatchObject({emotion:'excited',intonation:'exclamation'});
  expect(choices[1]).toMatchObject({intonation:'question',speech_type:'conversation'});
  expect(choices[2].pause_after_ms).toBe(180);
  expect(choices[3].pause_after_ms).toBe(480);
  const draft=initialDeliveryDraft(text,'manual');
  expect(deliveryReady(text,draft)).toBe(true);
  expect(readDeliveryDraft(JSON.parse(JSON.stringify(draft)))).toEqual(draft);
  expect(deliveryRequest(text,'voice',draft).segments).toEqual(choices);
});

test('unpunctuated text gets small word groups and capped long messages retain their complete tail',()=>{
  const words=Array.from({length:41},(_,index)=>`word${index}`).join(' '),groups=phraseDeliveryChoices(words);
  expect(groups.length).toBe(5);
  expect(groups.every(group=>group.text.trim().split(/\s+/u).length<=12)).toBe(true);
  expect(groups.map(group=>group.text).join('')).toBe(words);
  const long=Array.from({length:81},(_,index)=>`Thought ${index}! `).join(''),bounded=phraseDeliveryChoices(long);
  expect(bounded).toHaveLength(MAX_DELIVERY_GROUPS);
  expect(bounded.map(group=>group.text).join('')).toBe(long);
  expect(bounded.at(-1)!.text).toContain('Thought 80!');
  expect(Math.max(...bounded.map(group=>group.text.length))).toBeLessThan(65);
});

test('punctuation cues survive quotes and draft validation rejects invalid pauses',()=>{
  expect(punctuationDelivery('“Are you there?” ')).toEqual({intonation:'question',pause_after_ms:240});
  expect(punctuationDelivery('Wait…')).toEqual({intonation:'statement',pause_after_ms:480});
  expect(punctuationDelivery('Well, ')).toEqual({intonation:'statement',pause_after_ms:180});
  expect(punctuationDelivery('Amazing!')).toEqual({intonation:'exclamation',pause_after_ms:200});
  expect(punctuationDelivery('Listen:')).toEqual({intonation:'statement',pause_after_ms:260});
  expect(punctuationDelivery('Really?!, ')).toEqual({intonation:'question',pause_after_ms:180});
  expect(punctuationDelivery('A new thought\n')).toEqual({intonation:'statement',pause_after_ms:240});
  expect(readDeliveryDraft({...initialDeliveryDraft('Hello.','manual'),segments:[{text:'Hello.',emotion:'neutral',speech_type:'normal',pace:'normal',pause_after_ms:1201}]})).toBeNull();
});

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
const text='First words! A question? A small pause, then wait... Happy to be here! Another phrase. Final words are kept.';
async function phrasePreview(page:Page,combinePasses=false){
  const heart=await mockHeart(page);
  const voice={id:'phrase-voice',name:'Phrase voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,
    generation:{...NATIVE_GENERATION_DEFAULTS,num_step:64,seed:7,postprocess_output:false,guidance_scale:2}};
  heart.profiles.push(voice);
  const seen:Array<{path:string;body:Record<string,unknown>}>=[];
  let generation=0;
  await page.route(`${HEART}/api/speech-expression/*`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(route.request().method()==='GET'){await route.fallback();return;}
    const path=new URL(route.request().url()).pathname,body=route.request().postDataJSON();seen.push({path,body});
    const message=String(body.text),choices=body.mode==='manual'?body.segments:phraseDeliveryChoices(message);
    let offset=0;
    const plan={source:body.mode==='manual'?'manual':'punctuation',planner_version:2,reason:'The local planner is unavailable. Punctuation guides the delivery; the message is unchanged.',model_id:null,available:true,language:'en',text_sha256:'fixture',
      segments:choices.map((choice:Record<string,unknown>,index:number)=>{
        const start_char=offset;offset+=String(choice.text).length;
        return {...choice,index,start_char,end_char:offset,label_source:'punctuation',reference_id:'ref-test',reference_fallback:choice.emotion!=='neutral'||choice.speech_type!=='normal',reference_emotion:'neutral',reference_speech_type:'normal'};
      }),readiness:{renderable:true,reasons:[]}};
    const midpoint=Math.floor(plan.segments.length/2),firstText=plan.segments.slice(0,midpoint).map((segment:{text:string})=>segment.text).join('');
    const prepared={...plan,render_segments:combinePasses&&midpoint>0?[
      {...plan.segments[0],text:firstText,end_char:firstText.length},
      {...plan.segments[midpoint],text:message.slice(firstText.length),start_char:firstText.length,end_char:message.length},
    ]:plan.segments};
    if(path.endsWith('/plan')){await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(prepared)});return;}
    generation++;
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({id:`phrases-${generation}`,audio_url:`/api/audio/phrases-${generation}.wav`,sample_rate:24000,duration:2,delivery_plan:prepared})});
  });
  await page.route(`${HEART}/api/audio/phrases-*.wav`,async route=>{
    const wav=silentWav(2),range=route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/u),mediaHeaders={...headers,'Accept-Ranges':'bytes'};
    if(range){const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),wav.length-1):wav.length-1;await route.fulfill({status:206,headers:{...mediaHeaders,'Content-Range':`bytes ${start}-${end}/${wav.length}`},contentType:'audio/wav',body:wav.subarray(start,end+1)});}
    else await route.fulfill({headers:mediaHeaders,contentType:'audio/wav',body:wav});
  });
  await page.goto('/settings/#voice-expression');
  const parent=page.getByRole('region',{name:'Voice expression and delivery',exact:true}),editor=parent.getByRole('region',{name:'Speaking styles',exact:true});
  await parent.getByRole('combobox',{name:'Delivery preview voice',exact:true}).selectOption('phrase-voice');
  await parent.getByRole('textbox',{name:'Delivery preview message',exact:true}).fill(text);
  return {heart,seen,parent,editor,voice};
}

test('punctuation fallback shows multiple phrases, question and pause cues, then preserves them through render and reload',async({page})=>{
  const {seen,parent,editor}=await phrasePreview(page);
  await page.setViewportSize({width:320,height:950});
  await expect(parent.getByText('Word and punctuation cues are ready',{exact:true})).toBeVisible();
  await editor.getByRole('button',{name:'Analyse speaking styles',exact:true}).click();
  await expect(editor.getByRole('article')).toHaveCount(7);
  await expect(editor.locator('.speech-delivery-note strong').filter({hasText:'Text and punctuation cues'})).toBeVisible();
  await expect(editor.locator('.speech-delivery-cues').first()).toContainText('Text and punctuation cues');
  await expect(editor).toContainText('The local planner is unavailable');
  await expect(editor.getByText('Question cue',{exact:true})).toBeVisible();
  await expect(editor.getByText('Pause after: 180 ms',{exact:true})).toBeVisible();
  await expect(editor.getByText('Pause after: 480 ms',{exact:true})).toBeVisible();
  expect((await editor.locator('.speech-delivery-exact-text').allTextContents()).join('')).toBe(text);
  await editor.getByRole('button',{name:'Hear preview',exact:true}).click();
  const rendered=seen.find(item=>item.path.endsWith('/render'))!.body;
  expect(rendered.quality).toBe('profile');
  expect((rendered.segments as Array<{text:string}>).map(group=>group.text).join('')).toBe(text);
  expect(rendered.segments).toContainEqual(expect.objectContaining({intonation:'question',pause_after_ms:240}));
  expect(rendered.segments).toContainEqual(expect.objectContaining({pause_after_ms:480}));
  await page.reload();
  await expect(parent.getByRole('textbox',{name:'Delivery preview message',exact:true})).toHaveValue(text);
  await expect(editor.getByRole('article')).toHaveCount(7);
  await expect(editor.locator('.speech-delivery-note strong').filter({hasText:'Text and punctuation cues'})).toBeVisible();
  await expect(editor.getByText('Question cue',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1)).toBe(false);
});

test('manual mode groups the complete message immediately and distinguishes requested style from an available take',async({page})=>{
  const {seen,editor}=await phrasePreview(page);
  await editor.getByRole('radio',{name:/^Choose styles/}).check();
  await expect(editor.getByRole('article')).toHaveCount(7);
  await expect(editor.getByRole('article').first()).toContainText('Requested excited / normal; using neutral / normal.');
  await expect(editor.getByRole('article').first()).toContainText('This voice has no exact take');
  await expect(editor.getByRole('article').nth(1)).toContainText('Question phrasing is a delivery cue');
  expect((await editor.locator('.speech-delivery-exact-text').allTextContents()).join('')).toBe(text);
  expect(seen).toHaveLength(0);
  await editor.getByRole('button',{name:'Split section 5',exact:true}).click();
  await expect(editor.getByRole('article')).toHaveCount(8);
  expect((await editor.locator('.speech-delivery-exact-text').allTextContents()).join('')).toBe(text);
  await editor.getByRole('article').nth(4).getByRole('button',{name:'Merge with next',exact:true}).click();
  await expect(editor.getByRole('article')).toHaveCount(7);
  expect((await editor.locator('.speech-delivery-exact-text').allTextContents()).join('')).toBe(text);
});

test('preview defaults to saved quality, warns before a fast render, and a fresh result begins at zero',async({page})=>{
  const {seen,editor}=await phrasePreview(page);
  await editor.getByRole('radio',{name:/^Choose styles/}).check();
  const detail=editor.getByRole('combobox',{name:'Speaking styles preview detail',exact:true});
  await expect(detail).toHaveValue('profile');
  await editor.getByRole('button',{name:'Hear preview',exact:true}).click();
  const audio=editor.getByLabel('Speaking styles audio preview');
  await expect.poll(()=>audio.evaluate(node=>(node as HTMLAudioElement).readyState)).toBeGreaterThan(0);
  await audio.evaluate(node=>{(node as HTMLAudioElement).currentTime=.7;});
  await expect.poll(()=>audio.evaluate(node=>(node as HTMLAudioElement).currentTime)).toBeGreaterThan(.6);
  await detail.selectOption('fast');
  await expect(editor).toContainText('may reduce speech clarity');
  await editor.getByRole('button',{name:'Hear preview',exact:true}).click();
  await expect(audio).toHaveAttribute('src',/phrases-2/);
  expect(await audio.evaluate(node=>(node as HTMLAudioElement).currentTime)).toBe(0);
  const requests=seen.filter(item=>item.path.endsWith('/render'));
  expect(requests.map(item=>item.body.quality)).toEqual(['profile','fast']);
  expect(requests.every(item=>item.body.text===text)).toBe(true);
});

test('balanced preview is an explicit request choice and keeps the displayed saved 64-step voice unchanged',async({page})=>{
  const {seen,heart,editor,voice}=await phrasePreview(page);
  await page.setViewportSize({width:320,height:950});
  await editor.getByRole('radio',{name:/^Choose styles/}).check();
  const detail=editor.getByRole('combobox',{name:'Speaking styles preview detail',exact:true});
  await expect(detail).toHaveValue('profile');
  await expect(detail.locator('option:checked')).toHaveText('Saved voice quality · 64 steps');
  await expect(detail.getByRole('option',{name:'Fast preview · 16 steps',exact:true})).toBeAttached();
  await detail.selectOption('balanced');
  await expect(editor).toContainText('Balanced preview uses 32 steps and leaves your saved voice settings unchanged.');
  await editor.getByRole('button',{name:'Hear preview',exact:true}).click();
  await expect(editor.getByLabel('Speaking styles audio preview')).toHaveAttribute('src',/phrases-1/);
  await detail.selectOption('profile');
  await expect(detail.locator('option:checked')).toHaveText('Saved voice quality · 64 steps');
  await editor.getByRole('button',{name:'Hear preview',exact:true}).click();
  await expect(editor.getByLabel('Speaking styles audio preview')).toHaveAttribute('src',/phrases-2/);
  expect(seen.filter(item=>item.path.endsWith('/render')).map(item=>item.body.quality)).toEqual(['balanced','profile']);
  expect(voice.generation.num_step).toBe(64);
  expect(heart.requests.some(item=>item.path.startsWith('/api/profiles'))).toBe(false);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1)).toBe(false);
});

test('rendering cost uses confirmed voice passes separately from editable phrase count and avoids stale counts after reload',async({page})=>{
  const {editor}=await phrasePreview(page,true);
  await editor.getByRole('radio',{name:/^Choose styles/}).check();
  const cost=editor.getByRole('status',{name:'Speech rendering plan',exact:true});
  await expect(cost).toContainText('7 phrases prepared');
  await expect(cost).toContainText('Heart confirms the number of voice passes');
  await editor.getByRole('radio',{name:/^Suggest delivery/}).check();
  await editor.getByRole('button',{name:'Analyse speaking styles',exact:true}).click();
  await expect(cost).toContainText('7 phrases · 2 planned voice passes');
  await expect(cost).toContainText('One speech model is reused.');
  await expect(editor.getByRole('article')).toHaveCount(7);
  expect((await editor.locator('.speech-delivery-exact-text').allTextContents()).join('')).toBe(text);
  await page.reload();
  await expect(editor.getByRole('article')).toHaveCount(7);
  await expect(cost).toContainText('7 phrases prepared');
  await expect(cost).not.toContainText('2 planned voice passes');
});

test('earlier neutral-only analysis stays recoverable and can be explicitly refreshed to new phrase suggestions',async({page})=>{
  await page.addInitScript(({text,heart})=>{
    sessionStorage.setItem(`mymio:private-style-draft:v1:${heart}`,JSON.stringify({version:1,updated_at:Date.now(),text,profileId:'phrase-voice',
      draft:{mode:'automatic',language:'en',text,prepared:true,segments:[{text,emotion:'neutral',speech_type:'normal',pace:'normal'}],analysis:{source:'llm',reason:null,model_id:'old-planner'}}}));
  },{text,heart:HEART});
  const {seen,editor}=await phrasePreview(page);
  await expect(editor).toContainText('These are earlier neutral-only suggestions.');
  await expect(editor.getByRole('article')).toHaveCount(1);
  expect((await editor.locator('.speech-delivery-exact-text').allTextContents()).join('')).toBe(text);
  expect(seen).toHaveLength(0);
  await editor.getByRole('button',{name:'Analyse speaking styles',exact:true}).click();
  await expect(editor.getByRole('article')).toHaveCount(7);
  await expect(editor).not.toContainText('These are earlier neutral-only suggestions.');
  expect((await editor.locator('.speech-delivery-exact-text').allTextContents()).join('')).toBe(text);
  expect(seen).toHaveLength(1);
});
