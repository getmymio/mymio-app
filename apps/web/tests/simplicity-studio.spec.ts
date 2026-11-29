import {expect,test} from '@playwright/test';
import {checkpoint,HEART,mockHeart,reference} from './heart-fixture';

for(const width of [1440,390])test(`Simple voiceover follows script, voice, generate and listen at ${width}px`,async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  heart.profiles.push({id:'my-voice',name:'My Polish voice',reference_id:reference.id,checkpoint_id:'omnivoice',speed:1});
  await page.setViewportSize({width,height:1000});await page.goto('/studio/');
  const text='Cześć! To jest mój nowy tekst. Czy słychać całe zdanie?';
  await page.getByRole('textbox',{name:'Script',exact:true}).fill(text);
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeHidden();
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeHidden();
  await page.getByRole('button',{name:'Next: choose your voice',exact:true}).click();
  const voice=page.getByRole('combobox',{name:'Saved voice profile',exact:true});await expect(voice).toBeFocused();await voice.selectOption('my-voice');
  const generation=page.getByRole('region',{name:'Generate your voiceover',exact:true});
  const boxes=await Promise.all([page.locator('.script-panel').boundingBox(),page.locator('.voice-panel').boundingBox(),generation.boundingBox()]);
  expect(boxes[1]!.y).toBeGreaterThan(boxes[0]!.y+boxes[0]!.height-1);expect(boxes[2]!.y).toBeGreaterThan(boxes[1]!.y);
  await generation.getByRole('button',{name:'Generate voiceover',exact:true}).click();
  const output=page.getByRole('region',{name:'Listen and download your voiceover',exact:true});await expect(output).toBeFocused();
  expect(heart.requests.filter(item=>item.path==='/api/synthesize')).toHaveLength(1);
  expect(heart.requests.find(item=>item.path==='/api/synthesize')?.body).toMatchObject({text,reference_id:reference.id,checkpoint_id:'omnivoice',speed:1});
  await expect(output.getByRole('button',{name:'Play voiceover',exact:true})).toBeEnabled();
  await output.getByRole('button',{name:'Play voiceover',exact:true}).click();await expect(output.getByRole('button',{name:'Download audio (WAV)',exact:true})).toHaveClass(/primary/);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('Simple timed subtitles use aligned generation and remain selected across reload',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});await page.goto('/studio/');
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('Pierwsze zdanie. Drugie zdanie.');
  await page.getByRole('checkbox',{name:'Include timed subtitles',exact:true}).check();
  await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();
  await expect(page.getByRole('button',{name:'Download subtitles (SRT)',exact:true})).toBeVisible();
  expect(heart.requests.filter(item=>item.path==='/api/timeline')).toHaveLength(1);expect(heart.requests.some(item=>item.path==='/api/synthesize')).toBe(false);
  await page.reload();await expect(page.getByRole('checkbox',{name:'Include timed subtitles',exact:true})).toBeChecked();await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue('Pierwsze zdanie. Drugie zdanie.');
});

test('Simple long scripts generate their full text through the timeline path automatically',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});await page.goto('/studio/');
  const text='Słowo '.repeat(900);await page.getByRole('textbox',{name:'Script',exact:true}).fill(text);
  await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();await expect(page.getByRole('button',{name:'Download audio (WAV)',exact:true})).toBeVisible();
  const request=heart.requests.find(item=>item.path==='/api/timeline');expect(request).toBeTruthy();
  expect((request!.body.blocks as Array<{text:string}>).map(block=>block.text).join(' ').replace(/\s+/g,' ').trim()).toBe(text.trim());
  expect(heart.requests.some(item=>item.path==='/api/synthesize')).toBe(false);
});

test('Simple audio-only export is compact while a retained previous export stays recoverable',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});await page.goto('/studio/');
  await page.getByRole('tab',{name:'Preview & export',exact:true}).click();const exporter=page.getByRole('region',{name:'Video and voiceover export',exact:true});
  await expect(exporter.getByRole('heading',{name:'Want to make a video?',exact:true})).toBeVisible();
  await expect(exporter.getByRole('spinbutton',{name:'Clip start (seconds)',exact:true})).toHaveCount(0);
  await expect(exporter.getByRole('button',{name:'Export voiceover video',exact:true})).toHaveCount(0);
  const chooser=page.waitForEvent('filechooser');await exporter.getByRole('button',{name:'Add a video (optional)',exact:true}).click();await(await chooser).setFiles([]);
  await page.evaluate(heart=>sessionStorage.setItem(`mymio:last-video-export:v1:${heart}`,JSON.stringify({id:'kept-export',name:'My previous film',settings:'[]',saved_at:Date.now()})),HEART);await page.reload();await page.getByRole('tab',{name:'Preview & export',exact:true}).click();
  await expect(exporter.getByRole('button',{name:'Resume previous export',exact:true})).toBeVisible();expect(heart.requests).toEqual([]);
});

test('Simple corrupt pending-export details remain visible even without a selected video',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});await page.addInitScript(heart=>sessionStorage.setItem(`mymio:video-export-submission:v1:${heart}`,'{invalid'),HEART);await page.goto('/studio/');
  await page.getByRole('tab',{name:'Preview & export',exact:true}).click();const exporter=page.getByRole('region',{name:'Video and voiceover export',exact:true});
  await expect(exporter.getByRole('heading',{name:'Unfinished export details need attention',exact:true})).toBeVisible();
  await expect(exporter.getByRole('button',{name:'Leave pending export details',exact:true})).toBeVisible();
  await expect(exporter.getByRole('button',{name:'Export voiceover video',exact:true})).toBeDisabled();expect(heart.requests).toEqual([]);
});

test('Training separates recording and upload routes and keeps selection before optional aligned import',async({page})=>{
  const heart=await mockHeart(page);await page.setViewportSize({width:390,height:1000});await page.goto('/fine-tuning/');
  const routes=page.getByRole('group',{name:'Add training recordings',exact:true});await expect(routes.getByRole('button',{name:'Record short clips',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByRole('button',{name:'Record prompt 1',exact:true})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Training recording name',exact:true})).toBeHidden();
  await routes.getByRole('button',{name:'Upload WAV files',exact:true}).click();await expect(page.getByRole('button',{name:'Record prompt 1',exact:true})).toBeHidden();await expect(page.getByText('Already have short recordings?',{exact:true})).toBeVisible();
  const selection=await page.locator('.training-selection-panel').boundingBox(),importer=await page.locator('.training-aligned-route').boundingBox();expect(selection!.y+selection!.height).toBeLessThanOrEqual(importer!.y);
  await page.locator('.training-aligned-route>summary').click();await expect(page.getByRole('textbox',{name:'Training recording name',exact:true})).toBeVisible();
  expect(heart.requests).toEqual([]);
});

test('Training promotes dataset check before start, then invalidates the promoted start when setup changes',async({page})=>{
  const heart=await mockHeart(page);await page.route(`${HEART}/api/health`,route=>route.fulfill({json:{status:'ok',engine_available:true,device:'cuda',training_available:true}}));
  await page.route(`${HEART}/api/references`,route=>route.fulfill({json:[1,2,3].map(i=>({...reference,id:`varied-${i}`,name:`Clip ${i}`,transcript:`Different sentence ${i}.`}))}));
  await page.route(`${HEART}/api/training/preflight`,route=>route.fulfill({json:{ready:true,clip_count:3,distinct_transcripts:3,duration_seconds:3,duplicate_transcripts:0,language_ids:['pl'],unknown_language_count:0,issues:[]}}));
  await page.goto('/fine-tuning/');for(let i=0;i<3;i++)await page.locator('.training-references input').nth(i).check();await page.getByRole('button',{name:'Continue to setup',exact:true}).click();
  const check=page.getByRole('button',{name:'Check dataset',exact:true}),start=page.getByRole('button',{name:'Start training',exact:true});
  await expect(check).toHaveClass(/primary/);await expect(start).not.toHaveClass(/primary/);await check.click();await expect(start).toBeEnabled();await expect(start).toHaveClass(/primary/);
  await page.getByRole('spinbutton',{name:'Training epochs',exact:true}).fill('2');await expect(start).toBeDisabled();await expect(check).toHaveClass(/primary/);expect(heart.requests.some(item=>item.path==='/api/training')).toBe(false);
});

for(const width of [390,320])test(`Empty training sessions promote a real next step with contained actions at ${width}px`,async({page})=>{
  const heart=await mockHeart(page);await page.setViewportSize({width,height:1000});await page.goto('/fine-tuning/');await page.getByRole('navigation',{name:'Fine-tuning steps',exact:true}).getByRole('button').nth(2).click();
  await expect(page.getByRole('button',{name:'Compare your new voice',exact:true})).toHaveCount(0);
  const next=page.getByRole('button',{name:'Prepare your recordings',exact:true});await expect(next).toHaveClass(/primary/);
  for(const button of await page.locator('.training-stage-actions .button').all()){await button.focus();const box=await button.boundingBox(),parent=await button.locator('..').boundingBox();expect(box!.x).toBeGreaterThanOrEqual(parent!.x-1);expect(box!.x+box!.width).toBeLessThanOrEqual(parent!.x+parent!.width+1);}
  await page.getByRole('button',{name:'Listen to the original voice',exact:true}).click();await expect(page.getByRole('button',{name:'Generate base only',exact:true})).toHaveClass(/primary/);await expect(page.getByRole('button',{name:'Generate both voices',exact:true})).not.toHaveClass(/primary/);
  expect(heart.requests).toEqual([]);
});

test('After comparison the preferred model has an explicit non-destructive Studio/profile handoff',async({page})=>{
  const heart=await mockHeart(page);await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({json:[checkpoint,{...checkpoint,id:'polish-adapter',name:'My Polish adapter',is_adapter:true}]}));await page.goto('/fine-tuning/');await page.getByRole('button',{name:/Evaluate voice/}).click();
  await expect(page.getByRole('textbox',{name:'Voice comparison notes',exact:true})).toBeHidden();await expect(page.getByRole('region',{name:'Use your preferred voice',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Generate both voices',exact:true}).click();await expect(page.getByLabel('Adapted comparison audio')).toBeVisible();await page.getByRole('combobox',{name:'Preferred comparison voice',exact:true}).selectOption('adapter');
  const handoff=page.getByRole('region',{name:'Use your preferred voice',exact:true});await expect(handoff.getByRole('link',{name:'Use this voice in Studio',exact:true})).toHaveAttribute('href','/studio/?checkpoint=polish-adapter');await expect(handoff.getByRole('link',{name:'Create a voice profile',exact:true})).toHaveAttribute('href','/voices/?checkpoint=polish-adapter#create-voice-profile');
  expect(heart.requests.filter(item=>item.path==='/api/profiles')).toHaveLength(0);
});
