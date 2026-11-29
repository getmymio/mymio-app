import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';
import {test,expect,type Page,type Route} from '@playwright/test';
import {HEART,mockHeart,reference} from './heart-fixture';
import {splitDeliverySection} from '../src/lib/expressive-speech';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET, POST, OPTIONS'};
const script='Thank you for joining us. We can take our time.';
const joyful={...reference,id:'ref-joyful',name:'Joyful conversation take',emotion:'happy',speech_type:'conversation'};
const sad={...reference,id:'ref-sad',name:'Sad conversation take',emotion:'sad',speech_type:'conversation'};
const neutralNarration={...reference,id:'ref-narration',name:'Neutral narration take',emotion:'neutral',speech_type:'narration'};
const savedVoice={id:'voice-expressive',name:'Storyteller',reference_id:reference.id,checkpoint_id:'omnivoice',speed:1.15,
  samples:[{reference_id:reference.id,emotion:'neutral',speech_type:'normal'},{reference_id:joyful.id,emotion:'happy',speech_type:'conversation'},{reference_id:sad.id,emotion:'sad',speech_type:'conversation'},{reference_id:neutralNarration.id,emotion:'neutral',speech_type:'narration'}],
  generation:{...NATIVE_GENERATION_DEFAULTS,num_step:48,seed:7,postprocess_output:false,guidance_scale:2}};
type Seen={path:string;body:Record<string,unknown>};
async function fixture(page:Page){
  const heart=await mockHeart(page);heart.profiles.push(savedVoice);
  await page.route(`${HEART}/api/references`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify([reference,joyful,sad,neutralNarration])}));
  const seen:Seen[]=[];
  const responsePlan=(body:Record<string,unknown>)=>({source:body.mode==='automatic'?'llm':body.mode==='natural'?'natural':'manual',available:true,reason:null,model_id:body.mode==='automatic'?'qwen3-0.6b-q8':null,language:'en',text_sha256:'fixture',profile_id:savedVoice.id,
    segments:body.mode==='automatic'?[{index:0,start_char:0,end_char:25,text:'Thank you for joining us. ',emotion:'happy',speech_type:'conversation',pace:'brisk',reference_id:joyful.id,reference_fallback:false},{index:1,start_char:25,end_char:script.length,text:'We can take our time.',emotion:'calm',speech_type:'normal',pace:'slow',reference_id:reference.id,reference_fallback:true}]:body.segments??[],
    readiness:{renderable:true,reasons:[],missing_references:[],missing_transcripts:[]},matched_count:1,fallback_count:1});
  await page.route(`${HEART}/api/speech-expression/*`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const path=new URL(route.request().url()).pathname;
    if(!['/api/speech-expression/plan','/api/speech-expression/render','/api/speech-expression/timeline'].includes(path)){await route.fallback();return;}
    const body=route.request().postDataJSON() as Record<string,unknown>;seen.push({path,body});
    const plan=responsePlan(body);
    if(path.endsWith('/plan')){await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(plan)});return;}
    const audio={id:path.endsWith('/timeline')?'expressive-timeline':'expressive-preview',audio_url:path.endsWith('/timeline')?'/api/audio/expressive-timeline.wav':'/api/audio/expressive-preview.wav',duration:2.5,sample_rate:24000,delivery_plan:plan};
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(path.endsWith('/timeline')?{...audio,blocks:(body.blocks as Array<{id:string;text:string}>).map((block,index)=>({...block,start:index*1.25,end:(index+1)*1.25})),srt_url:'/api/audio/expressive-timeline.srt',vtt_url:'/api/audio/expressive-timeline.vtt'}:audio)});
  });
  await page.goto(`/studio/?voice=${savedVoice.id}`);
  await expect(page.getByRole('combobox',{name:'Saved voice profile',exact:true})).toHaveValue(savedVoice.id);
  await page.getByRole('textbox',{name:'Script',exact:true}).fill(script);
  await openStyles(page);
  return {heart,seen};
}
function editor(page:Page){return page.getByRole('region',{name:'Speaking styles',exact:true});}
async function openStyles(page:Page){await page.getByRole('button',{name:'Speaking styles',exact:true}).click();}
async function closeStyles(page:Page){await page.getByRole('dialog',{name:'Speaking styles',exact:true}).getByRole('button',{name:'Done',exact:true}).click();}
async function postGate(route:Route,gate:Promise<void>,id:string){
  if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
  await gate;
  await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({id,audio_url:`/api/audio/${id}.wav`,duration:1,sample_rate:24000})}).catch(()=>{});
}

test('manual styles preserve exact words, show actual recording matches, preview real audio and compile',async({page})=>{
  const {seen,heart}=await fixture(page),panel=editor(page);
  await panel.getByRole('radio',{name:/^Choose styles/}).check();
  await expect(panel.getByRole('article')).toHaveCount(2);
  await panel.getByRole('combobox',{name:'Emotion for section 1',exact:true}).selectOption('happy');
  await panel.getByRole('combobox',{name:'Speech style for section 1',exact:true}).selectOption('conversation');
  await panel.getByRole('combobox',{name:'Emotion for section 2',exact:true}).selectOption('angry');
  await panel.getByRole('combobox',{name:'Speech style for section 2',exact:true}).selectOption('whisper');
  await panel.getByRole('combobox',{name:'Pace for section 2',exact:true}).selectOption('slow');
  expect((await panel.locator('.speech-delivery-exact-text').allTextContents()).join('')).toBe(script);
  await expect(panel.getByText('Matching recording: Joyful conversation take',{exact:true})).toBeVisible();
  await expect(panel.getByText('Closest available recording: My calm reference',{exact:true})).toBeVisible();
  await expect(panel.getByRole('link',{name:'Add this style in My Voices'})).toHaveAttribute('href','/voices/?emotion=angry&speech_type=whisper#your-voice');
  expect(seen).toHaveLength(0);
  await panel.getByRole('button',{name:'Hear preview',exact:true}).click();
  await expect(panel.getByLabel('Speaking styles audio preview')).toHaveAttribute('src',/expressive-preview/);
  expect(await panel.getByLabel('Speaking styles audio preview').evaluate(node=>(node as HTMLAudioElement).paused)).toBe(true);
  expect(seen[0].path).toBe('/api/speech-expression/render');
  expect(seen[0].body).toMatchObject({profile_id:savedVoice.id,mode:'manual',quality:'profile'});
  expect((seen[0].body.segments as Array<{text:string}>).map(section=>section.text).join('')).toBe(script);
  expect(heart.requests.filter(request=>request.path==='/api/synthesize')).toHaveLength(0);
  await closeStyles(page);
  await page.getByRole('button',{name:'Compile timeline',exact:true}).click();
  await page.getByRole('tab',{name:/^Preview & export/}).click();
  await expect(page.locator('.timeline-status')).toHaveText('Timings from generated speech');
  expect(seen.at(-1)).toMatchObject({path:'/api/speech-expression/timeline',body:{profile_id:savedVoice.id,mode:'manual',text:script}});
  expect(seen.at(-1)!.body.segments).toEqual(seen[0].body.segments);
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('mymio-draft')!).version)).toBe(4);
});

test('suggestions run only on request and prepared choices survive reload without another analysis',async({page})=>{
  const {seen}=await fixture(page),panel=editor(page);
  await panel.getByRole('radio',{name:/^Suggest delivery/}).check();
  expect(seen).toHaveLength(0);
  await closeStyles(page);
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeDisabled();
  await openStyles(page);
  await panel.getByRole('button',{name:'Analyse speaking styles',exact:true}).click();
  await expect(panel.getByText('Suggested by your local model',{exact:true})).toBeVisible();
  await expect(panel.getByRole('article')).toHaveCount(2);
  await closeStyles(page);
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeEnabled();
  await page.reload();
  await openStyles(page);
  await expect(panel.getByRole('radio',{name:/^Suggest delivery/})).toBeChecked();
  await expect(panel.getByRole('combobox',{name:'Emotion for section 1',exact:true})).toHaveValue('happy');
  await closeStyles(page);
  await page.getByRole('button',{name:'Quick test',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'Your quick test is ready.'})).toBeVisible();
  expect(seen.filter(item=>item.path.endsWith('/plan'))).toHaveLength(1);
  expect(seen.at(-1)).toMatchObject({path:'/api/speech-expression/render',body:{mode:'manual',quality:'profile',profile_id:savedVoice.id}});
  expect((seen.at(-1)!.body.segments as Array<{text:string}>).map(item=>item.text).join('')).toBe(script);
});

test('script edits keep prior manual choices and discard a late speech preview until explicitly rebuilt',async({page})=>{
  await fixture(page);const panel=editor(page);
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/speech-expression/render`,route=>postGate(route,gate,'stale-style-audio'));
  await panel.getByRole('radio',{name:/^Choose styles/}).check();
  await panel.getByRole('combobox',{name:'Emotion for section 1',exact:true}).selectOption('happy');
  const pending=page.waitForRequest(request=>request.url().endsWith('/speech-expression/render')&&request.method()==='POST');
  await panel.getByRole('button',{name:'Hear preview',exact:true}).click();await pending;
  await closeStyles(page);
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('A new script deserves its own sections.');
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeDisabled();
  release();
  await openStyles(page);
  await expect(panel.getByRole('alert')).toContainText('The script has changed.');
  await expect(panel.getByRole('combobox',{name:'Emotion for section 1',exact:true})).toHaveValue('happy');
  await expect(panel.getByRole('button',{name:'Hear preview',exact:true})).toBeDisabled();
  await expect(panel.getByLabel('Speaking styles audio preview')).toHaveCount(0);
  await expect(page.locator('audio[aria-label="Voiceover playback"]')).not.toHaveAttribute('src',/stale-style-audio/);
  await panel.getByRole('button',{name:'Rebuild sections for current script',exact:true}).click();
  await expect(panel.locator('.speech-delivery-exact-text')).toHaveText('A new script deserves its own sections.');
  await expect(panel.getByRole('button',{name:'Hear preview',exact:true})).toBeEnabled();
  await closeStyles(page);
  // The rebuilt choices allow a fresh main preview; the stale one was ignored.
  await expect(page.locator('audio[aria-label="Voiceover playback"]')).not.toHaveAttribute('src',/stale-style-audio/);
});

test('stopping preview waiting keeps styles and never exposes a late audio result',async({page})=>{
  await fixture(page);const panel=editor(page);
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route(`${HEART}/api/speech-expression/render`,route=>postGate(route,gate,'cancelled-style-audio'));
  await panel.getByRole('radio',{name:/^Choose styles/}).check();
  await panel.getByRole('combobox',{name:'Pace for section 1',exact:true}).selectOption('slow');
  const pending=page.waitForRequest(request=>request.url().endsWith('/speech-expression/render')&&request.method()==='POST');
  await panel.getByRole('button',{name:'Hear preview',exact:true}).click();await pending;
  await expect(panel.locator('.speech-delivery-waiting')).toContainText('CPU generation can take several minutes.');
  await expect(panel.locator('.speech-delivery-waiting')).not.toContainText('Waiting 0s.');
  await panel.getByRole('button',{name:'Stop waiting for speaking styles',exact:true}).click();release();
  await expect(panel.getByRole('status').filter({hasText:'Stopped waiting.'})).toBeVisible();
  await expect(panel.getByRole('combobox',{name:'Pace for section 1',exact:true})).toHaveValue('slow');
  await expect(panel.getByLabel('Speaking styles audio preview')).toHaveCount(0);
  await expect(page.locator('audio[aria-label="Voiceover playback"]')).not.toHaveAttribute('src',/cancelled-style-audio/);
});

test('ordinary delivery prefers the same emotion and long projects keep compilation available',async({page})=>{
  const {seen}=await fixture(page),panel=editor(page);
  await panel.getByRole('radio',{name:/^Choose styles/}).check();
  await panel.getByRole('combobox',{name:'Emotion for section 1',exact:true}).selectOption('sad');
  await panel.getByRole('combobox',{name:'Speech style for section 1',exact:true}).selectOption('narration');
  await expect(panel.getByText('Closest available recording: Sad conversation take',{exact:true})).toBeVisible();
  await expect(panel.getByText('Closest available recording: Neutral narration take',{exact:true})).toHaveCount(0);
  await closeStyles(page);
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('A long sentence with clear words. '.repeat(175));
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Project settings',exact:true});
  await settings.getByRole('combobox',{name:'Split script by',exact:true}).selectOption('lines');
  await settings.getByRole('button',{name:'Done',exact:true}).click();
  await openStyles(page);
  await panel.getByRole('button',{name:'Rebuild sections for current script',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Hear preview',exact:true})).toBeDisabled();
  await expect(panel.getByText(/A speech preview supports up to 5,000 characters/)).toBeVisible();
  await closeStyles(page);
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeEnabled();
  expect(seen).toHaveLength(0);
});

test('section splitting keeps combining punctuation and whitespace graphemes intact',()=>{
  expect(splitDeliverySection('A.\u0301B')).toBeNull();
  expect(splitDeliverySection('A \u0301B')).toBeNull();
  const text='Hello.\u0301Next word. Another thought.',parts=splitDeliverySection(text);
  expect(parts).not.toBeNull();
  expect(parts!.join('')).toBe(text);
  const starts=Array.from(new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(text),part=>part.index);
  expect(starts).toContain(parts![0].length);
  expect(parts![1]).not.toMatch(/^\p{M}/u);
});
