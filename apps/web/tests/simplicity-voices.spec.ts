import {test,expect,type Page} from '@playwright/test';
import {mockHeart,reference,silentWav} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

async function mode(page:Page,value:'simple'|'advanced'){
  await page.addInitScript(value=>localStorage.setItem('mymio-interface-mode',value),value);
}
async function voiceTest(page:Page,language:'en'|'pl'='pl'){
  await mode(page,'simple');const heart=await mockSpeechSandbox(page);
  heart.config.profile_languages={'sandbox-voice':language};
  await page.addInitScript(()=>{
    const state=window as typeof window&{voicePreviewPlays:number};state.voicePreviewPlays=0;
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){state.voicePreviewPlays++;return play.call(this);};
  });
  await page.goto('/sandbox/?voice=sandbox-voice');
  await expect(page.getByRole('button',{name:'Generate preview',exact:true})).toBeEnabled();
  return heart;
}
const playCount=(page:Page)=>page.evaluate(()=>(window as typeof window&{voicePreviewPlays:number}).voicePreviewPlays);

for(const view of ['simple','advanced'] as const)for(const width of [1440,390]){
  test(`saved voice gives a focused persistent next step in ${view} at ${width}px`,async({page})=>{
    await mode(page,view);const heart=await mockHeart(page);await page.setViewportSize({width,height:900});await page.goto('/voices/');
    await page.getByRole('link',{name:'Use a saved recording',exact:true}).click();
    const form=page.locator('#create-voice-profile');await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('My new voice');
    await form.getByRole('combobox',{name:'Reference recording',exact:true}).selectOption(reference.id);
    await form.getByRole('button',{name:'Save voice profile',exact:true}).click();
    const success=page.getByRole('region',{name:'My new voice is saved',exact:true}),heading=success.getByRole('heading',{name:'My new voice is saved',exact:true});
    await expect(heading).toBeFocused();await expect(heading).toBeInViewport();
    await expect(success.getByRole('link',{name:'Test this voice',exact:true})).toBeInViewport();
    await expect(success.getByRole('link',{name:'Test this voice',exact:true})).toHaveAttribute('href','/sandbox/?voice=voice-1');
    await expect(success.getByRole('link',{name:'Use in Studio',exact:true})).toHaveAttribute('href','/studio/?voice=voice-1');
    await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:view==='simple'?'Advanced':'Simple',exact:true}).click();
    await expect(success).toBeVisible();expect(heart.profiles).toHaveLength(1);
    await success.getByRole('button',{name:'Add another voice',exact:true}).click();
    await expect(page.getByRole('tab',{name:'Record microphone',exact:true})).toBeFocused();await expect(success).toHaveCount(0);
    expect(heart.requests.filter(item=>item.path==='/api/profiles')).toHaveLength(1);
  });
}

test('Simple recording offers a neutral script in all seven languages and protects an existing clip',async({page})=>{
  await mode(page,'simple');const heart=await mockHeart(page);await page.setViewportSize({width:390,height:900});await page.goto('/voices/');
  await page.locator('#voice-library-tab-create').click();
  const capture=page.getByRole('region',{name:'Record or upload a voice',exact:true}),guide=capture.locator('.voice-simple-script');
  await guide.getByText('Need something to say?',{exact:true}).click();const languages=guide.getByRole('combobox',{name:'Recording script language',exact:true});
  await expect(languages.locator('option')).toHaveCount(7);
  for(const language of ['en','pl','de','fr','it','sv','es']){await languages.selectOption(language);await expect(guide.locator('blockquote')).toHaveAttribute('lang',language);expect((await guide.locator('blockquote').innerText()).length).toBeGreaterThan(30);}
  await languages.selectOption('pl');const script=await guide.locator('blockquote').innerText();
  await guide.getByRole('button',{name:'Use this script',exact:true}).click();
  await expect(capture.getByRole('button',{name:'Record your voice',exact:true})).toBeEnabled();
  expect(heart.requests).toEqual([]);
  await page.getByRole('tab',{name:'Upload WAV',exact:true}).click();
  await capture.locator('input[type=file]').setInputFiles({name:'keep-this-take.wav',mimeType:'audio/wav',buffer:silentWav()});
  const transcript=capture.getByRole('textbox',{name:'What does the recording say?',exact:true});await expect(transcript).toHaveValue(script);
  await transcript.fill('Keep my corrected Polish words.');
  await page.getByRole('tab',{name:'Record microphone',exact:true}).click();
  await languages.selectOption('en');
  await expect(guide.getByRole('button',{name:'Use this script',exact:true})).toBeDisabled();
  await expect(transcript).toHaveValue('Keep my corrected Polish words.');await expect(capture.getByText('keep-this-take.wav',{exact:true})).toBeVisible();
  await expect(capture.getByRole('combobox',{name:'Recording emotion',exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('fresh Polish voice audition generates in one action, waits for manual play and retains full inspection',async({page})=>{
  const heart=await voiceTest(page);await page.setViewportSize({width:390,height:900});
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Cześć! To jest mój głos. Miło cię słyszeć. Jak się dzisiaj masz?');
  await expect(page.getByRole('button',{name:'Run analysis',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Your voice preview',exact:true})).toBeFocused();
  const play=page.getByRole('button',{name:'Play preview',exact:true});await expect(play).toBeEnabled();await expect(play).toBeInViewport();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);
  expect(heart.requests[0].body).toMatchObject({kind:'tts',profile_id:'sandbox-voice',routing:false,chat:{enabled:false},review:heart.config.defaults.review,filters:heart.config.defaults.filters});
  expect(await playCount(page)).toBe(0);await play.click();await expect.poll(()=>playCount(page)).toBe(1);
  await page.getByRole('button',{name:'Inspect analysis & test overlay',exact:true}).click();
  await expect(page.getByRole('heading',{name:'3. Follow the pipeline',exact:true})).toBeFocused();
  await expect(page.getByRole('button',{name:'Play speech preview',exact:true})).toBeEnabled();
  await expect(page.getByRole('list',{name:'Test pipeline stages',exact:true})).toBeVisible();
  expect(heart.requests).toHaveLength(2);expect(heart.liveRequests).toEqual([]);
});

test('linked voice audition keeps a restored message and hidden overrides instead of replacing them with a script',async({page})=>{
  await mode(page,'simple');const heart=await mockSpeechSandbox(page);await page.goto('/sandbox/?tab=tts');
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Keep this exact personal audition text.');
  await page.getByRole('combobox',{name:'Sandbox language',exact:true}).selectOption('sv');
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Advanced',exact:true}).click();
  await page.getByText('Text cleanup & reading',{exact:true}).click();await page.getByLabel('Prepare text before speech',{exact:true}).check();await page.getByRole('spinbutton',{name:'Sandbox repair time limit',exact:true}).fill('7');
  await page.goto('/sandbox/?voice=sandbox-voice');
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Simple',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Keep this exact personal audition text.');
  await expect(page.getByRole('combobox',{name:'Sandbox language',exact:true})).toHaveValue('sv');
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  expect(heart.requests[0].body).toMatchObject({text:'Keep this exact personal audition text.',language:'sv',analysis:{timeout_seconds:7}});
  await page.reload();await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Keep this exact personal audition text.');
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);expect(heart.requests).toHaveLength(2);
});

for(const decision of ['hold','block'] as const)test(`Simple audition pauses for ${decision} review and requires explicit private generation`,async({page})=>{
  const heart=await voiceTest(page);heart.control.receipt={review:{decision,available:true,reason:'This test needs a human decision.'},renderable:true};
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  const confirm=page.getByRole('button',{name:'Generate private preview anyway',exact:true});await expect(confirm).toBeEnabled();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare']);await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);
  await expect(page.getByRole('region',{name:'Private voice preview',exact:true})).toContainText('does not approve or send a live alert');
  await confirm.click();await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);expect(await playCount(page)).toBe(0);expect(heart.liveRequests).toEqual([]);
});

test('a deterministic filter block cannot reach private synthesis in Simple',async({page})=>{
  const heart=await voiceTest(page);heart.control.receipt={review:{decision:'block',available:true,reason:'Blocked by the configured word filter.'},renderable:false,render_reasons:['Change the test message.'],stages:[{id:'filter-input',label:'Words and character rules',status:'blocked',input_text:'blocked',output_text:null,seconds:.01,reason:'Blocked word.',model_id:null}]};
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  await expect(page.getByRole('region',{name:'Private voice preview',exact:true}).getByRole('alert')).toContainText('Blocked by message filters');
  await expect(page.getByRole('button',{name:'Generate private preview anyway',exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);
  expect(heart.requests).toHaveLength(1);expect(heart.liveRequests).toEqual([]);
});

test('editing during an unconfirmed preparation prevents the late response from starting synthesis',async({page})=>{
  const heart=await voiceTest(page);let release!:()=>void;heart.control.prepareGate=new Promise<void>(resolve=>{release=resolve;});
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();await expect.poll(()=>heart.requests.length).toBe(1);
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Keep this newer message.');release();
  await expect.poll(()=>heart.receipt?.id).toBeTruthy();await expect(page.getByRole('button',{name:'Generate preview',exact:true})).toBeEnabled();
  await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);expect(heart.requests).toHaveLength(1);
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Keep this newer message.');
});

test('editing during synthesis keeps the new draft and ignores its late audio',async({page})=>{
  const heart=await voiceTest(page);let release!:()=>void;heart.control.renderGate=new Promise<void>(resolve=>{release=resolve;});
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();await expect.poll(()=>heart.requests.length).toBe(2);
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('New words after the earlier render started.');release();
  await expect(page.getByRole('button',{name:'Generate preview',exact:true})).toBeEnabled();await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('New words after the earlier render started.');expect(heart.requests).toHaveLength(2);
});

test('expired Simple audio cannot be played and an audio opening timeout has a visible retry',async({page})=>{
  await page.clock.install();const heart=await voiceTest(page);heart.control.receipt={expires_at:new Date(Date.now()+60000).toISOString()};
  await page.addInitScript(()=>{HTMLMediaElement.prototype.play=()=>new Promise<void>(()=>{});});await page.reload();
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();await page.getByRole('button',{name:'Play preview',exact:true}).click();
  await page.clock.fastForward(12001);await expect(page.getByRole('region',{name:'Private voice preview',exact:true}).getByRole('alert')).toContainText('Audio did not start in time');await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();
  await page.clock.fastForward(50000);await expect(page.getByRole('button',{name:'Play preview',exact:true})).toHaveCount(0);
  await expect(page.getByRole('region',{name:'Private voice preview',exact:true})).toContainText('This private test expired');expect(heart.requests).toHaveLength(2);
});

test('Simple preview generation failure keeps its draft and only retries on request',async({page})=>{
  const heart=await voiceTest(page);heart.control.renderError='The speech runtime is temporarily busy.';
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Keep my words after a speech failure.');await page.getByRole('button',{name:'Generate preview',exact:true}).click();
  await expect(page.getByRole('region',{name:'Private voice preview',exact:true}).getByRole('alert')).toContainText('temporarily busy');await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Keep my words after a speech failure.');
  expect(heart.requests).toHaveLength(2);heart.control.renderError='';await page.getByRole('button',{name:'Generate preview',exact:true}).click();await expect(page.getByRole('button',{name:'Play preview',exact:true})).toBeEnabled();expect(heart.requests).toHaveLength(4);expect(heart.liveRequests).toEqual([]);
});

test('Simple voice selection explains a missing profile before any generation request',async({page})=>{
  const heart=await voiceTest(page);await page.getByRole('combobox',{name:'Sandbox voice profile',exact:true}).selectOption('');
  await expect(page.getByRole('button',{name:'Generate preview',exact:true})).toBeDisabled();await expect(page.getByRole('status').filter({hasText:'Choose an available voice profile'})).toBeVisible();expect(heart.requests).toEqual([]);
});

test('Simple donation testing keeps its independent analysis and generate controls',async({page})=>{
  await mode(page,'simple');const heart=await mockSpeechSandbox(page);await page.goto('/sandbox/?tab=tts');await page.getByRole('button',{name:'Run analysis',exact:true}).click();
  await expect(page.getByRole('button',{name:'Generate speech',exact:true})).toBeEnabled();expect(heart.requests).toHaveLength(1);
  await expect(page.getByRole('button',{name:'Generate preview',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Generate speech',exact:true}).click();await expect(page.getByRole('button',{name:'Play speech preview',exact:true})).toBeEnabled();expect(heart.requests).toHaveLength(2);expect(heart.liveRequests).toEqual([]);
});
