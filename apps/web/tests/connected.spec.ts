import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {mockHeart,silentWav} from './heart-fixture';

test('sends the selected voice to synthesis and exports actual compiled cue timings',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.goto('/studio/');
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('First sentence. Second sentence.');
  await page.getByRole('checkbox',{name:'Include timed subtitles',exact:true}).check();
  await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();
  await expect(page.getByRole('button',{name:'Download subtitles (SRT)',exact:true})).toBeVisible();
  expect(heart.requests.find(item=>item.path==='/api/timeline')?.body).toMatchObject({reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,
    blocks:[{id:'block-1',text:'First sentence.'},{id:'block-2',text:'Second sentence.'}]});
  const downloading=page.waitForEvent('download');await page.getByRole('button',{name:'Download subtitles (SRT)',exact:true}).click();
  const text=await readFile((await(await downloading).path())!,'utf8');
  expect(text).toContain('00:00:00,000 --> 00:00:01,750');expect(text).toContain('00:00:01,750 --> 00:00:04,250');
  await page.getByRole('tab',{name:'Edit project',exact:true}).click();
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('An edited script invalidates the audio.');
  await page.getByRole('tab',{name:/Preview & export/}).click();
  await expect(page.getByRole('button',{name:'Choose voice & generate',exact:true})).toBeVisible();
  expect(heart.requests.filter(item=>item.path==='/api/timeline')).toHaveLength(1);
});

test('uploads a reference, saves a profile and uses that voice in Studio',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.goto('/voices/?section=create&source=upload');const capture=page.getByRole('region',{name:'Record or upload a voice',exact:true});
  await capture.locator('input[type=file][accept=".wav,audio/wav"]').setInputFiles({name:'narrator.wav',mimeType:'audio/wav',buffer:silentWav()});
  await capture.getByRole('textbox',{name:'Recording name',exact:true}).fill('Uploaded narrator');
  await capture.getByRole('textbox',{name:'What does the recording say?',exact:true}).fill('This is my reference voice.');
  await capture.getByRole('button',{name:'Save recording',exact:true}).click();
  await capture.getByRole('link',{name:'Continue to voice profile',exact:true}).click();
  const profile=page.locator('#create-voice-profile');await profile.getByRole('textbox',{name:'Voice name',exact:true}).fill('Evening storyteller');
  await profile.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Evening storyteller',exact:true})).toBeVisible();
  const upload=String(heart.requests.find(item=>item.path==='/api/references')?.body.multipart);
  for(const text of ['This is my reference voice.','narrator.wav','Uploaded narrator'])expect(upload).toContain(text);
  expect(heart.profiles[0]).toMatchObject({name:'Evening storyteller',reference_id:'ref-uploaded',checkpoint_id:'omnivoice'});
  await page.goto('/studio/');await page.getByRole('combobox',{name:'Saved voice profile',exact:true}).selectOption(heart.profiles[0].id);
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('A story using my saved voice.');
  await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();
  await expect(page.getByRole('button',{name:'Download audio (WAV)',exact:true})).toBeVisible();
  expect(heart.requests.find(item=>item.path==='/api/synthesize')?.body).toMatchObject({reference_id:'ref-uploaded',text:'A story using my saved voice.'});
});

test('persists moderation filters and displays a real-shaped donation over WebSocket',async({page})=>{
  const heart=await mockHeart(page);await page.goto('/streamer/?tab=moderation');
  await page.locator('summary').filter({hasText:'Advanced pattern rules'}).click();
  await page.getByRole('textbox',{name:/Blocked patterns/}).fill('\\bspoiler\\b\nblocked-word');
  await page.getByRole('combobox',{name:'When a rule matches'}).selectOption('reject');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(item=>item.path==='/api/live/settings')?.body).toMatchObject({patterns:['\\bspoiler\\b','blocked-word'],filter_mode:'reject'});
  await page.reload();await page.locator('summary').filter({hasText:'Advanced pattern rules'}).click();
  await expect(page.getByRole('textbox',{name:/Blocked patterns/})).toHaveValue('\\bspoiler\\b\nblocked-word');
  await page.goto('/overlay/');await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation',donation:{id:'donation-test',user:'River',amount:15,currency:'PLN',text:'Thanks for the stream!',profile_id:null,created_at:'2026-11-16T07:00:00Z'}}));
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation_error',id:'donation-test',message:'Visual test delivered.'}));
  await expect(page.locator('.overlay-donor')).toContainText('River');
  await expect(page.locator('.overlay-message')).toContainText('Thanks for the stream!');
});

test('plays, pauses and downloads an actual PCM WAV from the compiled timeline',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});await page.goto('/studio/');
  await page.getByRole('textbox',{name:'Script',exact:true}).fill('First sentence. Second sentence.');
  await page.getByRole('textbox',{name:'Project name',exact:true}).fill('Cached story');
  await page.getByRole('checkbox',{name:'Include timed subtitles',exact:true}).check();
  await page.getByRole('button',{name:'Generate voiceover',exact:true}).click();
  const play=page.getByRole('button',{name:'Play voiceover',exact:true});await expect(play).toBeEnabled();await play.click();
  await expect(page.getByRole('button',{name:'Pause voiceover',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Pause voiceover',exact:true}).click();
  const downloading=page.waitForEvent('download');await page.getByRole('button',{name:'Download audio (WAV)',exact:true}).click();
  const download=await downloading;expect(download.suggestedFilename()).toBe('Cached story.wav');
  const wav=await readFile((await download.path())!);
  expect(wav.subarray(0,4).toString('ascii')).toBe('RIFF');expect(wav.subarray(8,12).toString('ascii')).toBe('WAVE');
  expect(wav.readUInt32LE(24)).toBe(24000);expect(wav.readUInt16LE(22)).toBe(1);expect(wav.readUInt32LE(40)/48000).toBe(4.25);
});
