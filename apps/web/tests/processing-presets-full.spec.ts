import {test,expect,type Locator} from '@playwright/test';
import {mockProcessingPresets} from './processing-presets-fixture';
import {captureProcessing} from '../src/lib/processing-presets';
import {initialSandbox} from '../src/lib/speech-sandbox';

test.setTimeout(60_000);

async function section(dialog:Locator,title:string){const group=dialog.locator('.preset-option-group').filter({has:dialog.page().getByText(title,{exact:true})}).first();await group.locator(':scope > summary').click();return group;}

test('a built-in can be customized with all pipeline stages, native controls, design and queue options without applying Live',async({page})=>{
  const fixture=await mockProcessingPresets(page);await page.goto('/sandbox/?tab=tts');await page.getByRole('button',{name:'Presets',exact:true}).click();
  await page.getByRole('combobox',{name:'Sandbox processing preset',exact:true}).selectOption('polish-clean');
  await page.getByRole('button',{name:'Customize a copy',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Save processing preset',exact:true});
  await dialog.getByRole('textbox',{name:'Preset name',exact:true}).fill('Complete Polish stream');
  await dialog.getByRole('combobox',{name:'Preset voice',exact:true}).selectOption('sandbox-voice');
  await section(dialog,'2. Text cleanup and reading');
  await dialog.getByRole('spinbutton',{name:'Cleanup time limit (seconds)',exact:true}).fill('16');
  await dialog.getByRole('combobox',{name:'Punctuation reading',exact:true}).selectOption('speak');
  await dialog.getByRole('button',{name:'Add pronunciation replacement',exact:true}).click();
  await dialog.getByRole('textbox',{name:'Pronunciation 1 find',exact:true}).fill('mymio');await dialog.getByRole('textbox',{name:'Pronunciation 1 replacement',exact:true}).fill('my mio');
  await dialog.getByRole('button',{name:'Add 7TV pronunciation',exact:true}).click();await dialog.getByRole('textbox',{name:'7TV pronunciation 1 code',exact:true}).fill('KEKW');await dialog.getByRole('textbox',{name:'7TV pronunciation 1 phrase',exact:true}).fill('śmiech');
  await section(dialog,'3. Words, filters and special characters');
  await dialog.getByRole('combobox',{name:'Special-character policy',exact:true}).selectOption('block_list');await dialog.getByRole('textbox',{name:'Preset listed special characters',exact:true}).fill('@#');
  await dialog.getByRole('button',{name:'Add regular-expression filters',exact:true}).click();await dialog.getByRole('textbox',{name:'Regular-expression filters 1',exact:true}).fill('spoiler.*');
  await section(dialog,'4. Review and speaking styles');
  await dialog.getByRole('combobox',{name:'Live review policy',exact:true}).selectOption('manual');
  await dialog.getByRole('combobox',{name:'Speaking-style workflow',exact:true}).selectOption('automatic');await dialog.getByRole('checkbox',{name:'Enable local speaking-style analysis',exact:true}).check();
  await dialog.getByRole('spinbutton',{name:'Maximum phrase groups',exact:true}).fill('11');
  await section(dialog,'5. Speech quality, speed and every OmniVoice control');
  await dialog.getByRole('spinbutton',{name:'Preset speaking speed',exact:true}).fill('1.15');
  await dialog.locator('.voice-generation > summary').click();await dialog.getByRole('checkbox',{name:'Customize OmniVoice settings',exact:true}).check();
  await dialog.getByRole('checkbox',{name:'New random variation each time',exact:true}).uncheck();await dialog.getByRole('spinbutton',{name:'Speech random seed',exact:true}).fill('42');
  await dialog.getByText('Advanced OmniVoice controls',{exact:true}).click();await dialog.getByRole('spinbutton',{name:'Speech guidance strength',exact:true}).fill('2.75');await dialog.getByRole('spinbutton',{name:'Speech chunk duration',exact:true}).fill('12');
  await section(dialog,'6. Overlay, animation and custom avatar images');
  const avatar=dialog.getByRole('button',{name:'Choose main overlay avatar'});
  await avatar.click();
  await page.getByRole('dialog',{name:'Choose an avatar'}).getByRole('button',{name:'Everyday Robin'}).click();
  await expect(avatar.locator('.avatar-everyday-silver')).toBeVisible();
  await dialog.getByRole('spinbutton',{name:'Main overlay horizontal position (%)',exact:true}).fill('31');await dialog.getByRole('spinbutton',{name:'Main overlay background opacity',exact:true}).fill('0.35');
  await dialog.getByRole('combobox',{name:'Main overlay message animation',exact:true}).selectOption('typewriter');await dialog.getByRole('spinbutton',{name:'Main overlay entry duration (milliseconds)',exact:true}).fill('850');
  await section(dialog,'7. Alert timing and queue');await dialog.getByRole('spinbutton',{name:'Gap between alerts (seconds)',exact:true}).fill('4.5');await dialog.getByRole('spinbutton',{name:'Maximum waiting alerts',exact:true}).fill('31');
  await dialog.getByRole('button',{name:'Save preset',exact:true}).click();await expect(dialog).not.toBeVisible();
  const saved=fixture.presets.find(row=>row.name==='Complete Polish stream')!;
  expect(saved.settings.appearance.avatar).toBe('everyday-silver');
  expect(saved.settings).toMatchObject({profile_id:'sandbox-voice',analysis:{timeout_seconds:16,punctuation_mode:'speak',seven_tv_pronunciations:{KEKW:'śmiech'},replacements:[{find:'mymio',replace:'my mio'}]},filters:{patterns:['spoiler.*'],special_char_mode:'block_list',special_characters:'@#'},review:{mode:'manual'},expression:{enabled:true,max_segments:11},speech:{mode:'automatic',speed:1.15,generation:{seed:42,guidance_scale:2.75,audio_chunk_duration:12}},appearance:{position_x:31,background_opacity:.35,text_animation:'typewriter',enter_ms:850},queue:{cooldown_seconds:4.5,max_pending:31}});
  expect(fixture.presetState.active).toBeNull();expect(fixture.liveRequests).toEqual([]);expect(fixture.requests).toEqual([]);
  await page.getByRole('button',{name:'Load into test',exact:true}).click();await expect(page.getByRole('combobox',{name:'Sandbox voice profile',exact:true})).toHaveValue('sandbox-voice');
  await page.reload();await page.getByRole('button',{name:'Presets',exact:true}).click();await page.getByRole('button',{name:'Save current settings as preset',exact:true}).click();const restored=page.getByRole('dialog',{name:'Save processing preset',exact:true});await section(restored,'7. Alert timing and queue');await expect(restored.getByRole('spinbutton',{name:'Gap between alerts (seconds)',exact:true})).toHaveValue('4.5');
});

test('custom preset editing keeps disabled stage values and exact generation options without replacing the test draft',async({page})=>{
  const fixture=await mockProcessingPresets(page),input=initialSandbox(fixture.config),settings=captureProcessing(input,fixture.config.appearance,true,8);
  settings.analysis.enabled=false;settings.analysis.repair_spaces=true;settings.analysis.replacements=[{find:'auto',replace:'profile'}];
  fixture.presets.push({id:'complete',name:'Complete custom',description:'All settings',builtin:false,settings,issues:[]});
  await page.goto('/sandbox/?tab=tts');await page.getByRole('button',{name:'Presets',exact:true}).click();const message=await page.getByRole('textbox',{name:'Sandbox message',exact:true}).inputValue();
  await page.getByRole('combobox',{name:'Sandbox processing preset',exact:true}).selectOption('complete');await page.getByRole('button',{name:'Edit all preset options',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Edit processing preset',exact:true});
  await section(dialog,'2. Text cleanup and reading');await expect(dialog.getByRole('checkbox',{name:'Enable text cleanup and reading rules',exact:true})).not.toBeChecked();await expect(dialog.getByRole('checkbox',{name:'Restore missing spaces',exact:true})).toBeChecked();
  await dialog.getByRole('textbox',{name:'Pronunciation 1 replacement',exact:true}).fill('manual');await dialog.getByRole('button',{name:'Save preset changes',exact:true}).click();await expect(dialog).not.toBeVisible();
  expect(fixture.presets.find(row=>row.id==='complete')!.settings.analysis).toMatchObject({enabled:false,repair_spaces:true,replacements:[{find:'auto',replace:'manual'}]});
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue(message);expect(fixture.presetState.active).toBeNull();
  await page.getByText('View every saved option',{exact:true}).click();await page.locator('.preset-complete-details .preset-option-group > summary').filter({hasText:'Text cleanup and reading'}).click();await expect(page.locator('.preset-option-values').getByText('manual',{exact:true})).toBeVisible();
});

test('mobile full editor resizes four avatar images and preserves edits on a save failure',async({page})=>{
  const fixture=await mockProcessingPresets(page);await page.setViewportSize({width:320,height:900});await page.goto('/sandbox/?tab=tts');await page.getByRole('button',{name:'Presets',exact:true}).click();await page.getByRole('button',{name:'Save current settings as preset',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Save processing preset',exact:true});await dialog.getByRole('textbox',{name:'Preset name',exact:true}).fill('Four-image setup');
  await section(dialog,'6. Overlay, animation and custom avatar images');
  const buffer=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  await dialog.getByLabel('Main overlay avatar images',{exact:true}).setInputFiles(Array.from({length:4},(_,index)=>({name:`state-${index}.png`,mimeType:'image/png',buffer})));
  await expect(dialog.locator('.preset-avatar-assets img')).toHaveCount(4);await expect(dialog.getByRole('button',{name:'Save preset',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  fixture.presetState.saveError='Storage is unavailable';await dialog.getByRole('button',{name:'Save preset',exact:true}).click();await expect(dialog.getByRole('alert')).toContainText('Storage is unavailable');await expect(dialog.locator('.preset-avatar-assets img')).toHaveCount(4);
  fixture.presetState.saveError='';await dialog.getByRole('button',{name:'Save preset',exact:true}).click();await expect(dialog).not.toBeVisible();
  expect(fixture.presets.find(row=>row.name==='Four-image setup')!.settings.appearance.custom_assets).toHaveLength(4);await expect(page.getByRole('button',{name:'Save current settings as preset',exact:true})).toBeFocused();
});

test('saving an invalid field inside a collapsed section opens it and focuses the correction',async({page})=>{
  const fixture=await mockProcessingPresets(page);await page.goto('/sandbox/?tab=tts');await page.getByRole('button',{name:'Presets',exact:true}).click();await page.getByRole('button',{name:'Save current settings as preset',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Save processing preset',exact:true});await dialog.getByRole('textbox',{name:'Preset name',exact:true}).fill('Incomplete filter');
  const filters=await section(dialog,'3. Words, filters and special characters');await dialog.getByRole('button',{name:'Add regular-expression filters',exact:true}).click();
  const field=dialog.getByRole('textbox',{name:'Regular-expression filters 1',exact:true});await filters.locator(':scope > summary').click();await expect(field).not.toBeVisible();
  await dialog.getByRole('button',{name:'Save preset',exact:true}).click();await expect(field).toBeVisible();await expect(field).toBeFocused();expect(fixture.presetRequests).toEqual([]);
  await field.fill('spoiler.*');await dialog.getByRole('button',{name:'Save preset',exact:true}).click();await expect(dialog).not.toBeVisible();expect(fixture.presets.find(row=>row.name==='Incomplete filter')!.settings.filters.patterns).toEqual(['spoiler.*']);
});

test('a fresh Sandbox owns its centered bounded modal, backdrop and sticky heading without opening Streamer',async({page})=>{
  await mockProcessingPresets(page);await page.goto('/sandbox/?tab=tts');await page.getByRole('button',{name:'Presets',exact:true}).click();await page.getByRole('button',{name:'Save current settings as preset',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Save processing preset',exact:true});await expect(dialog).toBeVisible();
  const geometry=()=>dialog.evaluate(element=>{const rect=element.getBoundingClientRect(),style=getComputedStyle(element),header=element.querySelector('.live-chat-dialog-heading')!,headerStyle=getComputedStyle(header);return{position:style.position,x:rect.x,y:rect.y,width:rect.width,height:rect.height,viewportWidth:innerWidth,viewportHeight:innerHeight,backdrop:getComputedStyle(element,'::backdrop').backgroundColor,headerPosition:headerStyle.position,headerTop:header.getBoundingClientRect().top,dialogTop:rect.top,scrollTop:element.scrollTop};});
  let desktop=await geometry();expect(desktop.position).toBe('fixed');expect(desktop.width).toBeGreaterThan(800);expect(desktop.height).toBeLessThanOrEqual(desktop.viewportHeight-38);expect(Math.abs(desktop.x+desktop.width/2-desktop.viewportWidth/2)).toBeLessThan(2);expect(Math.abs(desktop.y+desktop.height/2-desktop.viewportHeight/2)).toBeLessThan(2);expect(desktop.backdrop).not.toBe('rgba(0, 0, 0, 0)');expect(desktop.headerPosition).toBe('sticky');
  await dialog.locator('.preset-option-group').evaluateAll(groups=>{for(const group of groups)(group as HTMLDetailsElement).open=true;});
  await dialog.evaluate(element=>{element.scrollTop=650;});desktop=await geometry();expect(desktop.scrollTop).toBeGreaterThan(300);expect(desktop.headerTop).toBeGreaterThanOrEqual(desktop.dialogTop);expect(desktop.headerTop-desktop.dialogTop).toBeLessThan(3);
  await page.setViewportSize({width:320,height:900});const mobile=await geometry();expect(mobile.width).toBeLessThanOrEqual(306);expect(mobile.height).toBeLessThanOrEqual(882);expect(Math.abs(mobile.x+mobile.width/2-160)).toBeLessThan(2);expect(mobile.headerTop-mobile.dialogTop).toBeLessThan(3);
  await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();await expect(page.getByRole('button',{name:'Save current settings as preset',exact:true})).toBeFocused();
});
