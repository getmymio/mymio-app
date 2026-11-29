import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';
import {test,expect,type Page,type Locator} from '@playwright/test';
import type {Profile,Reference} from '../src/lib/api';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};
async function showSpeakingOptions(panel:Locator){
  const summary=panel.locator('summary').filter({hasText:'Speaking styles and reading prompts (optional)'});
  if(await summary.locator('..').getAttribute('open')===null)await summary.click();
}
async function voices(page:Page,count=3){
  const heart=await mockHeart(page),profiles:Profile[]=[],refs:Reference[]=Array.from({length:count},(_,index)=>({id:`ref-${index}`,name:['Neutral take','Excited take','Quiet take'][index]??`Take ${index+1}`,transcript:`Exact words in recording ${index+1}.`,duration:1,url:`/api/references/ref-${index}/audio`,emotion:index===1?'excited':index===2?'calm':'neutral',speech_type:index===2?'whisper':'normal'}));
  const requests=heart.requests,control={saveError:''};
  await page.route(`${HEART}/api/references`,async route=>{
    const request=route.request();if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(request.method()==='GET'){await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(refs)});return;}
    const raw=request.postDataBuffer()?.toString()??'',field=(name:string)=>raw.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`))?.[1]??'';
    const ref:Reference={id:`ref-upload-${refs.length}`,name:field('name'),transcript:field('transcript'),emotion:field('emotion') as Reference['emotion'],speech_type:field('speech_type') as Reference['speech_type'],duration:1,url:`/api/references/ref-upload-${refs.length}/audio`};
    requests.push({path:'/api/references',body:{name:ref.name,transcript:ref.transcript,emotion:ref.emotion,speech_type:ref.speech_type}});refs.push(ref);await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(ref)});
  });
  await page.route(`${HEART}/api/profiles**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(request.method()==='GET'){await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(profiles)});return;}
    const body=request.postDataJSON();requests.push({path,body});if(control.saveError){await route.fulfill({headers,status:503,contentType:'application/json',body:JSON.stringify({detail:control.saveError})});return;}
    const identifier=request.method()==='PUT'?path.split('/').at(-1)!:`voice-${profiles.length+1}`,profile={...body,id:identifier} as Profile,index=profiles.findIndex(item=>item.id===identifier);
    if(index<0)profiles.push(profile);else profiles[index]=profile;
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(profile)});
  });
  return {...heart,profiles,refs,requests,control};
}

test('shows once-prepared reference audio and keeps access to the original recording',async({page})=>{
  const heart=await voices(page),prepared=heart.refs[0];
  prepared.normalization={changed:true,max_makeup_db:6.5,true_peak_after_dbfs:-1.5,original_preserved:true,stage:'clip-ingestion'};
  prepared.original_audio_url=`/api/references/${prepared.id}/audio?original=true`;
  heart.profiles.push({id:'prepared-profile',name:'Prepared voice',reference_id:prepared.id,checkpoint_id:'omnivoice',speed:1});
  await page.goto('/voices/');
  await page.getByRole('tab',{name:/^Recordings/}).click();
  const recording=page.getByRole('article',{name:`Reference recording ${prepared.name}`,exact:true});
  await expect(recording).toContainText('Recording prepared');
  await expect(recording.locator('audio')).toHaveAttribute('src',`${HEART}${prepared.url}`);
  await expect(recording.getByRole('link',{name:'Listen to original WAV',exact:true})).toHaveAttribute('href',`${HEART}${prepared.original_audio_url}`);
  await page.getByRole('tab',{name:/^Voices/}).click();
  const voice=page.getByRole('article',{name:'Voice profile Prepared voice',exact:true});
  await voice.getByText('Reference recording',{exact:true}).click();
  await expect(voice).toContainText('Prepared reference recording');
  await page.getByRole('button',{name:'Add a voice',exact:true}).click();
  await expect(page.getByRole('region',{name:'Record or upload a voice'})).not.toContainText('Balance quiet phrases');
});

test('collects multiple recordings in one voice profile, preserves labels and native generation settings when edited',async({page})=>{
  const heart=await voices(page);await page.goto('/voices/');await page.getByRole('button',{name:'Add a voice',exact:true}).click();const form=page.locator('#create-voice-profile');
  await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('Mio with expression');await form.getByRole('combobox',{name:'Reference recording',exact:true}).selectOption('ref-0');
  await form.getByRole('combobox',{name:'Add a voice sample',exact:true}).selectOption('ref-1');await form.getByRole('button',{name:'Add sample',exact:true}).click();
  await form.getByRole('combobox',{name:'Add a voice sample',exact:true}).selectOption('ref-2');await form.getByRole('button',{name:'Add sample',exact:true}).click();
  await expect(form.getByRole('article',{name:/Voice sample/})).toHaveCount(3);await expect(form.getByRole('combobox',{name:'Emotion for voice sample 2',exact:true})).toHaveValue('excited');await expect(form.getByRole('combobox',{name:'Speech type for voice sample 3',exact:true})).toHaveValue('whisper');
  await form.locator('.voice-generation>summary').click();await form.getByRole('checkbox',{name:'Customize OmniVoice settings',exact:true}).check();await form.getByRole('combobox',{name:'Speech rendering quality',exact:true}).selectOption('64');await form.getByRole('checkbox',{name:'New random variation each time',exact:true}).uncheck();await form.getByRole('spinbutton',{name:'Speech random seed',exact:true}).fill('42');await form.getByRole('checkbox',{name:'Remove long generated silences',exact:true}).check();
  await form.getByRole('button',{name:'Save voice profile',exact:true}).click();await expect.poll(()=>heart.profiles.length).toBe(1);expect(heart.profiles[0]).toMatchObject({reference_id:'ref-0',samples:[{reference_id:'ref-0',emotion:'neutral',speech_type:'normal'},{reference_id:'ref-1',emotion:'excited',speech_type:'normal'},{reference_id:'ref-2',emotion:'calm',speech_type:'whisper'}],generation:{num_step:64,seed:42,postprocess_output:true}});
  const card=page.getByRole('article',{name:'Voice profile Mio with expression',exact:true});await expect(card).toContainText('3 recordings');await card.getByRole('button',{name:'Edit Mio with expression',exact:true}).click();await expect(form.getByRole('combobox',{name:'Speech rendering quality',exact:true})).toHaveValue('64');await form.getByRole('combobox',{name:'Emotion for voice sample 2',exact:true}).selectOption('happy');await form.getByRole('button',{name:'Save profile changes',exact:true}).click();
  await expect.poll(()=>heart.profiles[0].samples?.[1].emotion).toBe('happy');expect(heart.profiles).toHaveLength(1);expect(heart.profiles[0].generation).toMatchObject({num_step:64,seed:42,postprocess_output:true});expect(heart.requests.filter(item=>item.path==='/api/profiles')).toHaveLength(1);expect(heart.requests.some(item=>item.path==='/api/profiles/voice-1')).toBe(true);
});

test('keeps recording emotion and speech type with the WAV draft and adds repeated takes to one unfinished profile',async({page})=>{
  const heart=await voices(page);await page.goto('/voices/');await page.getByRole('button',{name:'Add a voice',exact:true}).click();const capture=page.getByRole('region',{name:'Record or upload a voice',exact:true}),form=page.locator('#create-voice-profile');
  await page.getByRole('tab',{name:'Upload WAV',exact:true}).click();
  await expect(capture.getByRole('button',{name:'Choose WAV file',exact:true})).toBeEnabled();await showSpeakingOptions(capture);await capture.getByRole('combobox',{name:'Recording emotion',exact:true}).selectOption('happy');await capture.getByRole('combobox',{name:'Recording speech type',exact:true}).selectOption('whisper');await capture.locator('input[type=file]').setInputFiles({name:'happy.wav',mimeType:'audio/wav',buffer:silentWav()});await capture.getByRole('textbox',{name:'Recording name',exact:true}).fill('Happy whisper');await capture.getByRole('textbox',{name:'What does the recording say?',exact:true}).fill('These are the happy whispered words.');await expect(capture).toContainText('Your audio and words are kept as a browser draft');await page.reload();await showSpeakingOptions(capture);await expect(capture.getByRole('combobox',{name:'Recording emotion',exact:true})).toHaveValue('happy');await expect(capture.getByRole('combobox',{name:'Recording speech type',exact:true})).toHaveValue('whisper');await capture.getByRole('button',{name:'Save recording',exact:true}).click();await expect(form.getByRole('article',{name:'Voice sample 1',exact:true})).toBeVisible();expect(heart.requests[0].body).toMatchObject({emotion:'happy',speech_type:'whisper',transcript:'These are the happy whispered words.'});expect(heart.profiles).toHaveLength(0);
  await showSpeakingOptions(capture);
  await capture.getByRole('combobox',{name:'Recording emotion',exact:true}).selectOption('neutral');
  await capture.getByRole('combobox',{name:'Recording speech type',exact:true}).selectOption('normal');
  await capture.locator('input[type=file]').setInputFiles({name:'everyday.wav',mimeType:'audio/wav',buffer:silentWav()});
  await capture.getByRole('textbox',{name:'Recording name',exact:true}).fill('Everyday take');
  await capture.getByRole('textbox',{name:'What does the recording say?',exact:true}).fill('These are my everyday words.');
  await capture.getByRole('button',{name:'Save recording',exact:true}).click();
  await expect(form.getByRole('article',{name:/Voice sample/})).toHaveCount(2);
  await form.getByRole('radio',{name:'Use voice sample 2 as primary',exact:true}).check();
  await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('One voice, two takes');
  await form.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect.poll(()=>heart.profiles.length).toBe(1);
  expect(heart.profiles[0].samples).toHaveLength(2);
  expect(heart.profiles[0].reference_id).toBe(heart.refs.at(-1)!.id);
});

test('preserves an unsuccessful edited profile across reload without replacing its saved samples',async({page})=>{
  const heart=await voices(page);heart.profiles.push({id:'saved',name:'Saved voice',reference_id:'ref-0',checkpoint_id:'omnivoice',speed:1,samples:[{reference_id:'ref-0',emotion:'neutral',speech_type:'normal'},{reference_id:'ref-1',emotion:'excited',speech_type:'normal'}]});heart.control.saveError='Workspace storage is full. Your saved voice was kept.';await page.goto('/voices/');const form=page.locator('#create-voice-profile');await page.getByRole('button',{name:'Edit Saved voice',exact:true}).click();await form.getByRole('combobox',{name:'Emotion for voice sample 2',exact:true}).selectOption('happy');await form.getByRole('button',{name:'Save profile changes',exact:true}).click();await expect(form.getByRole('alert')).toContainText('Workspace storage is full');expect(heart.profiles[0].samples?.[1].emotion).toBe('excited');await page.reload();await expect(form.getByRole('combobox',{name:'Emotion for voice sample 2',exact:true})).toHaveValue('happy');await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('Saved voice');heart.control.saveError='';await form.getByRole('button',{name:'Save profile changes',exact:true}).click();await expect.poll(()=>heart.profiles[0].samples?.[1].emotion).toBe('happy');expect(heart.profiles).toHaveLength(1);
});

test('keeps legacy single-reference profiles editable and limits new collections to twelve recordings',async({page})=>{
  const heart=await voices(page,13);heart.profiles.push({id:'legacy',name:'Legacy voice',reference_id:'ref-0',checkpoint_id:'omnivoice',speed:1});await page.goto('/voices/');const form=page.locator('#create-voice-profile');await page.getByRole('button',{name:'Edit Legacy voice',exact:true}).click();await expect(form.getByRole('article',{name:/Voice sample/})).toHaveCount(1);for(let index=1;index<12;index++){await form.getByRole('combobox',{name:'Add a voice sample',exact:true}).selectOption(`ref-${index}`);await form.getByRole('button',{name:'Add sample',exact:true}).click();}await expect(form.getByRole('combobox',{name:'Add a voice sample',exact:true})).toBeDisabled();await expect(form).toContainText('All 12 sample slots');await form.getByRole('button',{name:'Remove voice sample 12',exact:true}).click();await form.getByRole('combobox',{name:'Add a voice sample',exact:true}).selectOption('ref-12');await form.getByRole('button',{name:'Add sample',exact:true}).click();await form.getByRole('button',{name:'Save profile changes',exact:true}).click();await expect.poll(()=>heart.profiles[0].samples?.length).toBe(12);expect(heart.refs).toHaveLength(13);expect(new Set(heart.profiles[0].samples?.map(sample=>sample.reference_id)).size).toBe(12);
});

test('carries native profile rendering settings into Studio tests, custom project edits and compiled timelines',async({page})=>{
  const heart=await voices(page),generation={...NATIVE_GENERATION_DEFAULTS,num_step:16,seed:42,postprocess_output:true,guidance_scale:2.5};heart.profiles.push({id:'native-profile',name:'Native rendering voice',reference_id:'ref-0',checkpoint_id:'omnivoice',speed:1.1,generation});await page.goto('/studio/?voice=native-profile');await expect(page.getByRole('combobox',{name:'Saved voice profile',exact:true})).toHaveValue('native-profile');await page.getByRole('textbox',{name:'Script',exact:true}).fill('A short native profile test.');await page.getByRole('button',{name:'Quick test',exact:true}).click();await expect.poll(()=>heart.requests.find(item=>item.path==='/api/synthesize')?.body.generation).toEqual(generation);
  // The saved profile's custom rendering controls live in Project settings.
  const settings=page.getByRole('dialog',{name:'Project settings',exact:true});
  await expect(settings).not.toBeVisible();
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  const controls=settings.locator('.voice-generation');
  await controls.locator(':scope>summary').click();
  await controls.getByRole('combobox',{name:'Speech rendering quality',exact:true}).selectOption('64');
  await settings.getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Saved voice profile',exact:true})).toHaveValue('');
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('mymio-draft')??'{}').generation?.num_step)).toBe(64);
  await page.reload();
  await expect(settings).not.toBeVisible();
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  await controls.locator(':scope>summary').click();
  await expect(controls.getByRole('combobox',{name:'Speech rendering quality',exact:true})).toHaveValue('64');
  await settings.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Compile timeline',exact:true}).click();
  await expect.poll(()=>heart.requests.find(item=>item.path==='/api/timeline')?.body.generation).toEqual({...generation,num_step:64});
});
