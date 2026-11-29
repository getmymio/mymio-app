import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart,reference} from './heart-fixture';
import {initialDeliveryDraft} from '../src/lib/expressive-speech';

const outputKey=`mymio:studio-output:v1:${HEART}`;
const wizardKey=`mymio:setup-step:v1:${HEART}`;
const voice={id:'my-voice',name:'My Polish voice',reference_id:reference.id,checkpoint_id:'omnivoice',speed:1};
const script='Cześć wszystkim! Dziękuję za wspólny wieczór. Jak się macie?';

async function generate(page:Page,captions=false){
  await page.goto('/studio/');await page.getByRole('textbox',{name:'Script',exact:true}).fill(script);
  await page.getByRole('combobox',{name:'Saved voice profile',exact:true}).selectOption(voice.id);
  if(captions)await page.getByRole('checkbox',{name:'Include timed subtitles',exact:true}).check();
  await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();
  await expect(page.getByRole('button',{name:'Download audio (WAV)',exact:true})).toBeVisible();
}

for(const captions of [false,true])test(`Studio recovers ${captions?'aligned timeline':'voice clip'} after reload without generating or playing again`,async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push(voice);await generate(page,captions);
  await page.reload();
  await expect(page.getByText('Your completed voiceover was restored.',{exact:false})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue(script);
  await page.getByRole('tab',{name:/Preview & export/}).click();
  await expect(page.getByRole('button',{name:'Play voiceover',exact:true})).toBeEnabled();
  if(captions)await expect(page.getByRole('button',{name:'Download subtitles (SRT)',exact:true})).toBeVisible();
  expect(await page.locator('audio').last().evaluate((audio:HTMLAudioElement)=>audio.paused)).toBe(true);
  const download=page.waitForEvent('download');await page.getByRole('button',{name:'Download audio (WAV)',exact:true}).click();expect((await download).suggestedFilename()).toBe('A new chapter.wav');
  expect(heart.requests.filter(item=>['/api/synthesize','/api/timeline'].includes(item.path))).toHaveLength(1);
});

test('Studio never recovers old audio for an edited script or a changed saved voice',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push(voice);await generate(page);
  await page.getByRole('tab',{name:'Edit project',exact:true}).click();await page.getByRole('textbox',{name:'Script',exact:true}).fill('Zupełnie inny tekst.');
  await page.reload();await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();
  await expect(page.getByText('Your completed voiceover was restored.',{exact:false})).toHaveCount(0);
  await page.getByRole('textbox',{name:'Script',exact:true}).fill(script);heart.profiles[0].speed=1.25;await page.reload();
  await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();
  await page.getByRole('tab',{name:/Preview & export/}).click();await expect(page.getByRole('button',{name:'Choose voice & generate',exact:true})).toBeVisible();
  expect(heart.requests.filter(item=>item.path==='/api/synthesize')).toHaveLength(1);
});

test('Studio explains a removed audio file and keeps the script ready for regeneration',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push(voice);await generate(page);
  await page.route(`${HEART}/api/audio/speech-test.wav`,route=>route.fulfill({status:404,headers:{'Access-Control-Allow-Origin':'*'},json:{detail:'Audio was removed'}}));
  await page.reload();await expect(page.getByText('The previous audio is no longer stored in Heart.',{exact:false})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue(script);
  await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();
  expect(heart.requests.filter(item=>item.path==='/api/synthesize')).toHaveLength(1);
});

test('Studio retains previous audio on a network failure and can restore it on explicit retry',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push(voice);await generate(page);
  const handler=(route:import('@playwright/test').Route)=>route.abort('failed');
  await page.route(`${HEART}/api/audio/speech-test.wav`,handler);await page.reload();
  await page.getByRole('button',{name:'Retry restoring audio',exact:true}).waitFor();await page.unroute(`${HEART}/api/audio/speech-test.wav`,handler);
  await page.getByRole('button',{name:'Retry restoring audio',exact:true}).click();await expect(page.getByText('Your completed voiceover was restored.',{exact:false})).toBeVisible();
  expect(heart.requests.filter(item=>item.path==='/api/synthesize')).toHaveLength(1);
});

test('Studio ignores a manipulated recovered audio URL',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push(voice);await generate(page);
  await page.evaluate(key=>{const item=JSON.parse(sessionStorage.getItem(key)!);item.output.audio_url='https://example.invalid/track.wav';sessionStorage.setItem(key,JSON.stringify(item));},outputKey);
  const remote:string[]=[];page.on('request',request=>{if(request.url().includes('example.invalid'))remote.push(request.url());});
  await page.reload();await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();expect(remote).toEqual([]);
  await expect(page.getByText('Your completed voiceover was restored.',{exact:false})).toHaveCount(0);
});

test('Studio missing recording help opens the actual selector in Simple mode',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await page.addInitScript(()=>localStorage.setItem('mymio-draft',JSON.stringify({script:'Mój tekst.',reference:'removed-reference',checkpoint:'omnivoice'})));
  await page.goto('/studio/');await page.getByRole('button',{name:'Choose reference recording',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Project settings',exact:true});await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox',{name:/^voice reference$/i}).selectOption(reference.id);await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();
});

for(const width of [1440,390])test(`Simple Studio recovers from retained styles without a profile at ${width}px`,async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push(voice);await page.setViewportSize({width,height:900});
  await page.addInitScript(({reference,delivery})=>localStorage.setItem('mymio-draft',JSON.stringify({script:'To mój tekst.',reference,checkpoint:'omnivoice',delivery})),{reference:reference.id,delivery:initialDeliveryDraft('To mój tekst.','manual')});
  await page.goto('/studio/');await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Review speaking styles',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Speaking styles',exact:true});
  await dialog.getByRole('button',{name:'Choose a project voice',exact:true}).click();await expect(page.getByRole('combobox',{name:'Saved voice profile',exact:true})).toBeFocused();
  await page.getByRole('button',{name:'Review speaking styles',exact:true}).click();await dialog.getByRole('button',{name:'Use natural speech instead',exact:true}).click();await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('button',{name:'Generate voiceover',exact:true})).toBeEnabled();expect(heart.requests).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('Simple video export leads directly back to the subtitle control on the editing tab',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});heart.profiles.push(voice);await generate(page);
  const chooser=page.waitForEvent('filechooser');await page.getByRole('button',{name:'Add a video (optional)',exact:true}).first().click();await(await chooser).setFiles({name:'project.mp4',mimeType:'video/mp4',buffer:Buffer.from('fixture video')});
  const exporter=page.getByRole('region',{name:'Video and voiceover export',exact:true});
  await exporter.getByRole('button',{name:'Edit voiceover & subtitles',exact:true}).click();
  const captions=page.getByRole('checkbox',{name:'Include timed subtitles',exact:true});await expect(captions).toBeFocused();await expect(captions).not.toBeChecked();
  await captions.check();await page.getByRole('button',{name:'Update voiceover',exact:true}).click();await expect(page.getByRole('button',{name:'Download subtitles (SRT)',exact:true})).toBeVisible();
  expect(heart.requests.filter(item=>item.path==='/api/timeline')).toHaveLength(1);
});

test('An empty Advanced project returns from export to the editable script instead of a disabled generation button',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/studio/');await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeEnabled();
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('');await page.getByRole('tab',{name:/Preview & export/}).click();
  await page.getByRole('region',{name:'Video and voiceover export',exact:true}).getByRole('button',{name:'Generate a Quick test or compile the timeline',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toBeFocused();expect(heart.requests).toEqual([]);
});

test('Setup keeps the original task through a missing-model detour and returns after installation',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});let installed=false;
  await page.route(`${HEART}/api/checkpoints`,route=>installed?route.fallback():route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[]}));
  await page.goto('/settings/?returnTo=%2Fstudio%2F#workspace-status');
  const continuation=page.getByRole('complementary',{name:'Your next step',exact:true});
  await expect(continuation.getByRole('link',{name:'Choose a speech model',exact:true})).toHaveAttribute('href','/models/?returnTo=%2Fstudio%2F');
  await continuation.getByRole('link',{name:'Choose a speech model',exact:true}).click();installed=true;await page.getByRole('button',{name:'Refresh connection',exact:true}).click();
  await page.getByRole('link',{name:'Return to your task',exact:true}).click();await expect(page).toHaveURL(/\/studio\/$/);expect(heart.requests).toEqual([]);
});

async function optionalSetup(page:Page){
  const headers={'Access-Control-Allow-Origin':'*'};
  for(const [path,json] of Object.entries({'/api/chat/models':[],'/api/chat/status':{runtime_available:true},'/api/voice-import/config':{runtime:{ready:true,models:[]}},'/api/alignment':{installed:true}}))await page.route(`${HEART}${path}`,route=>route.fulfill({headers,json}));
}

test('optional setup queries its own feature and a timeout leaves Skip available',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true});await optionalSetup(page);await page.clock.install();
  let alignmentReads=0;await page.route(`${HEART}/api/alignment`,async()=>{alignmentReads++;await new Promise(()=>{});});await page.goto('/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Mymio',exact:true});
  await dialog.getByRole('checkbox',{name:/Include optional tools/}).check();
  for(let i=0;i<3;i++)await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByRole('heading',{name:'AI replies',exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:'Skip remaining optional tools',exact:true})).toBeEnabled();
  expect(alignmentReads).toBe(0);
  for(let i=0;i<3;i++)await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect.poll(()=>alignmentReads).toBe(1);
  // Advance only the optional tool's deadline after the real network has
  // delivered the essential status checks for this step.
  await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeEnabled();
  await page.clock.fastForward(8500);await expect(dialog.getByRole('alert')).toContainText('word timing');
  await expect(dialog.getByRole('button',{name:'Skip remaining optional tools',exact:true})).toBeEnabled();
  expect(heart.requests).toEqual([]);
});

test('Setup resumes its unfinished step and makes the final essential recheck actionable',async({page})=>{
  await mockHeart(page,{firstRun:true});await optionalSetup(page);await page.goto('/voices/');
  const dialog=page.getByRole('dialog',{name:'Set up Mymio',exact:true});await dialog.getByRole('checkbox',{name:/Include optional tools/}).check();for(let i=0;i<4;i++)await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByRole('heading',{name:'Video voice import',exact:true})).toBeVisible();await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.getByRole('button',{name:'Open setup wizard',exact:true}).click();await expect(dialog.getByRole('heading',{name:'Video voice import',exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();await page.evaluate(key=>sessionStorage.setItem(key,'8'),wizardKey);
  await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[]}));
  await page.getByRole('button',{name:'Open setup wizard',exact:true}).click();await dialog.getByRole('button',{name:'Complete speech setup',exact:true}).click();
  await expect(dialog.getByRole('heading',{name:'Speech model',exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:'Next',exact:true})).toBeDisabled();
  await expect(dialog.getByRole('link',{name:'Open speech setup',exact:true})).toBeVisible();
});

test('Setup keeps the chosen AI model when closed and reopened without downloading it',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true});await optionalSetup(page);
  await page.route(`${HEART}/api/chat/models`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[{id:'qwen3.5-0.8b-q4',name:'Small model',status:'available'},{id:'larger-choice',name:'Larger model',status:'available'}]}));
  await page.goto('/voices/');const dialog=page.getByRole('dialog',{name:'Set up Mymio',exact:true});await dialog.getByRole('checkbox',{name:/Include optional tools/}).check();for(let i=0;i<3;i++)await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await dialog.getByRole('combobox',{name:'AI model',exact:true}).selectOption('larger-choice');await dialog.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.getByRole('button',{name:'Open setup wizard',exact:true}).click();await expect(dialog.getByRole('combobox',{name:'AI model',exact:true})).toHaveValue('larger-choice');expect(heart.requests).toEqual([]);
});

test('An unchecked download history prevents duplicate installations while optional navigation stays usable',async({page})=>{
  const heart=await mockHeart(page,{firstRun:true});await optionalSetup(page);let jobsAvailable=false;
  await page.route(`${HEART}/api/jobs`,route=>jobsAvailable?route.fallback():route.fulfill({status:503,headers:{'Access-Control-Allow-Origin':'*'},json:{detail:'History unavailable'}}));
  await page.route(`${HEART}/api/alignment`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{installed:false}}));
  await page.goto('/voices/');const dialog=page.getByRole('dialog',{name:'Set up Mymio',exact:true});await dialog.getByRole('checkbox',{name:/Include optional tools/}).check();for(let i=0;i<6;i++)await dialog.getByRole('button',{name:'Next',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('running downloads');await expect(dialog.getByRole('button',{name:'Download word timing',exact:true})).toBeDisabled();
  await expect(dialog.getByRole('button',{name:'Skip remaining optional tools',exact:true})).toBeEnabled();jobsAvailable=true;await dialog.getByRole('button',{name:'Retry status',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Download word timing',exact:true})).toBeEnabled();expect(heart.requests).toEqual([]);
});
