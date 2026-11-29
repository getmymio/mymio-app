import {test,expect,type Page,type Locator} from '@playwright/test';
import type {Profile,Reference} from '../src/lib/api';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};
async function styleVoices(page:Page){
  const heart=await mockHeart(page),profiles:Profile[]=[],refs:Reference[]=[
    {id:'neutral',name:'Everyday original',emotion:'neutral',speech_type:'normal',transcript:'The exact everyday words.',duration:1,url:'/api/references/neutral/audio'},
    {id:'happy-a',name:'Happy first take',emotion:'happy',speech_type:'normal',transcript:'The exact first happy words.',duration:1,url:'/api/references/happy-a/audio'},
    {id:'happy-b',name:'Happy preferred take',emotion:'happy',speech_type:'normal',transcript:'The exact preferred happy words.',duration:1,url:'/api/references/happy-b/audio'},
  ],control={saveError:''};
  await page.route(`${HEART}/api/references`,async route=>{
    const request=route.request();if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(request.method()==='GET'){await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(refs)});return;}
    const raw=request.postDataBuffer()?.toString()??'',field=(name:string)=>raw.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`))?.[1]??'';
    const ref:Reference={id:`recorded-${refs.length}`,name:field('name'),emotion:field('emotion') as Reference['emotion'],speech_type:field('speech_type') as Reference['speech_type'],transcript:field('transcript'),duration:1,url:`/api/references/recorded-${refs.length}/audio`};
    heart.requests.push({path:'/api/references',body:{name:ref.name,emotion:ref.emotion,speech_type:ref.speech_type,transcript:ref.transcript}});refs.push(ref);
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(ref)});
  });
  await page.route(`${HEART}/api/profiles**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(request.method()==='GET'){await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(profiles)});return;}
    const body=request.postDataJSON();heart.requests.push({path,body});
    if(control.saveError){await route.fulfill({headers,status:503,contentType:'application/json',body:JSON.stringify({detail:control.saveError})});return;}
    const profile={...body,id:request.method()==='PUT'?path.split('/').at(-1)!:`voice-${profiles.length+1}`} as Profile,index=profiles.findIndex(item=>item.id===profile.id);
    if(index<0)profiles.push(profile);else profiles[index]=profile;
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(profile)});
  });
  await page.addInitScript(()=>{
    const state=window as typeof window&{microphoneRequests:number};state.microphoneRequests=0;
    navigator.mediaDevices.getUserMedia=async()=>{
      state.microphoneRequests++;const context=new AudioContext();await context.resume();
      const source=context.createOscillator(),gain=context.createGain(),output=context.createMediaStreamDestination();
      gain.gain.value=.1;source.connect(gain).connect(output);source.start();
      for(const track of output.stream.getTracks()){const stop=track.stop.bind(track);track.stop=()=>{stop();source.stop();void context.close();};}
      return output.stream;
    };
  });
  return{...heart,profiles,refs,control};
}
const capture=(page:Page)=>page.getByRole('region',{name:'Record or upload a voice',exact:true});
const micRequests=(page:Page)=>page.evaluate(()=>(window as typeof window&{microphoneRequests:number}).microphoneRequests);
const sample=(page:Page,index:number)=>page.locator('#create-voice-profile').getByRole('article',{name:`Voice sample ${index}`,exact:true});
async function showSpeakingOptions(panel:Locator){
  const summary=panel.locator('summary').filter({hasText:'Speaking styles and reading prompts (optional)'});
  if(await summary.locator('..').getAttribute('open')===null)await summary.click();
}

test('guides a translated default and whisper recording into one expressive voice without automatic microphone use',async({page})=>{
  const heart=await styleVoices(page);await page.goto('/voices/');
  const recorder=capture(page),form=page.locator('#create-voice-profile');
  await expect(page.getByRole('list',{name:'Create your first voice',exact:true})).toContainText('Record or upload');await page.getByRole('tab',{name:'Add a voice',exact:true}).click();
  await expect(recorder.getByRole('button',{name:'Record your voice',exact:true})).toBeEnabled();
  await showSpeakingOptions(recorder);
  const styles=[['Everyday','neutral','normal'],['Happy','happy','normal'],['Excited','excited','normal'],['Whisper','neutral','whisper']];
  for(const[name,emotion,type]of styles){await recorder.getByRole('button',{name:new RegExp(`^${name}`)}).click();await expect(recorder.getByRole('combobox',{name:'Recording emotion',exact:true})).toHaveValue(emotion);await expect(recorder.getByRole('combobox',{name:'Recording speech type',exact:true})).toHaveValue(type);}
  const prompts:string[]=[];
  for(const language of ['en','pl','de','fr','it','sv','es']){await recorder.getByRole('combobox',{name:'Read prompt language',exact:true}).selectOption(language);await expect(recorder.locator('blockquote')).toHaveAttribute('lang',language);prompts.push(await recorder.locator('blockquote').innerText());}
  expect(new Set(prompts).size).toBe(7);
  await recorder.getByRole('combobox',{name:'Read prompt language',exact:true}).selectOption('pl');
  await recorder.getByRole('button',{name:/^Everyday/}).click();
  expect(await micRequests(page)).toBe(0);expect(heart.requests).toEqual([]);
  const prompt=await recorder.locator('blockquote').innerText();
  await recorder.getByRole('button',{name:'Record your voice',exact:true}).click();
  await expect(recorder.getByRole('button',{name:'Stop recording',exact:true})).toBeVisible();
  await recorder.getByRole('button',{name:/^Whisper/}).click();
  await expect(recorder.getByRole('button',{name:'Apply next speaking style',exact:true})).toBeDisabled();
  await expect(recorder.getByRole('combobox',{name:'Recording speech type',exact:true})).toHaveValue('normal');
  await page.waitForTimeout(350);
  await recorder.getByRole('button',{name:'Stop recording',exact:true}).click();
  await expect(recorder.getByRole('textbox',{name:'What does the recording say?',exact:true})).toHaveValue(prompt);
  await recorder.getByRole('button',{name:'Save recording',exact:true}).click();
  await expect(sample(page,1)).toBeVisible();
  await recorder.getByRole('button',{name:'Apply next speaking style',exact:true}).click();
  await expect(recorder.getByRole('combobox',{name:'Recording speech type',exact:true})).toHaveValue('whisper');
  await recorder.getByRole('button',{name:'Record your voice',exact:true}).click();
  await expect(recorder.getByRole('button',{name:'Stop recording',exact:true})).toBeVisible();await page.waitForTimeout(350);
  await recorder.getByRole('button',{name:'Stop recording',exact:true}).click();
  await recorder.getByRole('button',{name:'Save recording',exact:true}).click();
  await expect(sample(page,2)).toBeVisible();expect(heart.profiles).toHaveLength(0);
  await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('Mio expressive');
  await form.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect.poll(()=>heart.profiles.length).toBe(1);
  expect(heart.profiles[0].samples?.map(item=>[item.emotion,item.speech_type])).toEqual([['neutral','normal'],['neutral','whisper']]);
  const card=page.getByRole('article',{name:'Voice profile Mio expressive',exact:true});
  await expect(card.getByRole('region',{name:'Saved speaking styles',exact:true,includeHidden:true})).toContainText('2 of 4 starter styles have takes');
  await card.getByText('More actions',{exact:true}).click();await expect(card.getByRole('link',{name:'Edit delivery in Studio',exact:true})).toHaveAttribute('href','/studio/?voice=voice-1&delivery=manual');
  expect(await micRequests(page)).toBe(2);
  expect(heart.requests.filter(item=>item.path==='/api/profiles')).toHaveLength(1);
  expect(heart.requests.some(item=>item.path==='/api/synthesize')).toBe(false);
});

test('a requested style link preserves a restored WAV and requires explicit application after its discard',async({page})=>{
  const heart=await styleVoices(page);await page.goto('/voices/?section=create&source=upload');const recorder=capture(page);
  await expect(recorder.getByRole('button',{name:'Choose WAV file',exact:true})).toBeEnabled();
  await showSpeakingOptions(recorder);
  await recorder.getByRole('combobox',{name:'Recording emotion',exact:true}).selectOption('happy');
  await recorder.locator('input[type=file]').setInputFiles({name:'keep-this.wav',mimeType:'audio/wav',buffer:silentWav()});
  await recorder.getByRole('textbox',{name:'Recording name',exact:true}).fill('My unfinished happy take');
  await recorder.getByRole('textbox',{name:'What does the recording say?',exact:true}).fill('The exact words I already recorded.');
  await expect(recorder).toContainText('Your audio and words are kept as a browser draft');
  await page.goto('/voices/?emotion=excited&speech_type=conversation&language=sv#your-voice');
  await expect(recorder.getByRole('button',{name:'Apply next speaking style',exact:true})).toBeDisabled();
  await expect(recorder.getByRole('combobox',{name:'Recording emotion',exact:true})).toHaveValue('happy');
  await expect(recorder.getByRole('combobox',{name:'Recording speech type',exact:true})).toHaveValue('normal');
  await expect(recorder.getByRole('textbox',{name:'What does the recording say?',exact:true})).toHaveValue('The exact words I already recorded.');
  await expect(recorder.getByRole('textbox',{name:'Recording name',exact:true})).toHaveValue('My unfinished happy take');
  const bytes=await recorder.locator('.pending-reference-player').evaluate(async element=>(await(await fetch((element as HTMLAudioElement).src)).arrayBuffer()).byteLength);
  expect(bytes).toBe(silentWav().length);expect(await micRequests(page)).toBe(0);
  await recorder.getByRole('button',{name:'Discard draft',exact:true}).click();
  await recorder.getByRole('button',{name:'Apply next speaking style',exact:true}).click();
  await expect(recorder.getByRole('combobox',{name:'Recording emotion',exact:true})).toHaveValue('excited');
  await expect(recorder.getByRole('combobox',{name:'Recording speech type',exact:true})).toHaveValue('conversation');
  await expect(recorder.getByRole('combobox',{name:'Read prompt language',exact:true})).toHaveValue('sv');
  await expect(recorder.locator('blockquote')).toContainText('Välkommen tillbaka.');
  expect(heart.requests).toEqual([]);expect(await micRequests(page)).toBe(0);
});

test('separates saved coverage from reordered draft takes and recovers an unsuccessful edit without duplicating the profile',async({page})=>{
  const heart=await styleVoices(page);
  heart.profiles.push({id:'saved-style',name:'Saved expressive voice',reference_id:'neutral',checkpoint_id:'omnivoice',speed:1,samples:[{reference_id:'neutral',emotion:'neutral',speech_type:'normal'},{reference_id:'happy-a',emotion:'happy',speech_type:'normal'},{reference_id:'happy-b',emotion:'happy',speech_type:'normal'}]});
  await page.goto('/voices/');const card=page.getByRole('article',{name:'Voice profile Saved expressive voice',exact:true,includeHidden:true}),form=page.locator('#create-voice-profile');
  const saved=card.getByRole('region',{name:'Saved speaking styles',exact:true,includeHidden:true});
  await expect(saved).toContainText('Happy first take');await expect(saved).toContainText('2 of 4 starter styles have takes');
  await card.getByRole('button',{name:'Edit Saved expressive voice',exact:true}).click();
  await form.getByRole('button',{name:'Record whisper take',exact:true}).click();
  await expect(capture(page).locator('summary').filter({hasText:'Speaking styles and reading prompts (optional)'}).locator('..')).toHaveAttribute('open','');
  await expect(capture(page).getByRole('heading',{name:'Recording coach',exact:true})).toBeFocused();
  await expect(capture(page).getByRole('combobox',{name:'Recording speech type',exact:true})).toHaveValue('whisper');
  await expect(form).toContainText('The first take in saved order is used');
  await form.getByRole('button',{name:'Move voice sample 3 earlier',exact:true}).click();
  await expect(sample(page,2)).toContainText('Happy preferred take');
  await expect(form.getByRole('radio',{name:'Use voice sample 1 as primary',exact:true})).toBeChecked();
  await expect(form.getByRole('region',{name:'Draft speaking styles',exact:true})).toContainText('Happy preferred take');
  await expect(saved).toContainText('Happy first take');
  heart.control.saveError='The workspace could not save this edit. Your previous voice is kept.';
  await form.getByRole('button',{name:'Save profile changes',exact:true}).click();
  await expect(form.getByRole('alert')).toContainText('previous voice is kept');
  await page.reload();await expect(sample(page,2)).toContainText('Happy preferred take');
  await expect(saved).toContainText('Happy first take');
  await form.getByRole('combobox',{name:'Emotion for voice sample 3',exact:true}).selectOption('excited');
  await expect(form.getByRole('region',{name:'Draft speaking styles',exact:true})).toContainText('3 of 4 starter styles have takes');
  await expect(saved).toContainText('2 of 4 starter styles have takes');
  heart.control.saveError='';await form.getByRole('button',{name:'Save profile changes',exact:true}).click();
  await expect(saved).toContainText('3 of 4 starter styles have takes');
  expect(heart.profiles).toHaveLength(1);expect(heart.profiles[0].reference_id).toBe('neutral');
  expect(heart.profiles[0].samples?.map(item=>item.reference_id)).toEqual(['neutral','happy-b','happy-a']);
  expect(heart.requests.filter(item=>item.path==='/api/profiles')).toHaveLength(0);
});

test('flags a missing exact transcript before saving several takes while keeping a legacy default editable',async({page})=>{
  const heart=await styleVoices(page);heart.refs[0].transcript='';
  heart.profiles.push({id:'legacy',name:'Legacy default',reference_id:'neutral',checkpoint_id:'omnivoice',speed:1});
  await page.goto('/voices/');const card=page.getByRole('article',{name:'Voice profile Legacy default',exact:true}),form=page.locator('#create-voice-profile');
  await expect(card.getByRole('region',{name:'Saved speaking styles',exact:true,includeHidden:true})).toContainText('Recording needs attention');
  await card.getByRole('button',{name:'Edit Legacy default',exact:true}).click();
  await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('Legacy default, edited');
  await expect(form.getByRole('button',{name:'Save profile changes',exact:true})).toBeEnabled();
  await form.getByRole('combobox',{name:'Add a voice sample',exact:true}).selectOption('happy-a');
  await form.getByRole('button',{name:'Add sample',exact:true}).click();
  await expect(form.getByRole('alert')).toContainText('Every take in a multi-sample voice needs its exact transcript.');
  await expect(form.getByRole('button',{name:'Save profile changes',exact:true})).toBeDisabled();
  await form.getByRole('button',{name:'Remove voice sample 1',exact:true}).click();
  await expect(form.getByRole('button',{name:'Save profile changes',exact:true})).toBeEnabled();
  await form.getByRole('button',{name:'Save profile changes',exact:true}).click();
  await expect.poll(()=>heart.profiles[0].reference_id).toBe('happy-a');expect(heart.profiles).toHaveLength(1);
});

test('applies a linked coach only by keyboard confirmation and keeps the style guide readable at 320px',async({page},testInfo)=>{
  await page.setViewportSize({width:320,height:900});await page.emulateMedia({reducedMotion:'reduce'});
  const heart=await styleVoices(page);await page.goto('/voices/?emotion=calm&speech_type=narration&language=pl#your-voice');
  const recorder=capture(page),apply=recorder.getByRole('button',{name:'Apply next speaking style',exact:true});
  await expect(apply).toBeEnabled();
  await expect(recorder.locator('summary').filter({hasText:'Speaking styles and reading prompts (optional)'}).locator('..')).toHaveAttribute('open','');
  await expect(recorder.getByRole('combobox',{name:'Recording emotion',exact:true})).toHaveValue('neutral');
  await expect(recorder.getByRole('combobox',{name:'Recording speech type',exact:true})).toHaveValue('normal');
  await apply.focus();await apply.press('Enter');
  await expect(recorder.getByRole('combobox',{name:'Recording emotion',exact:true})).toHaveValue('calm');
  await expect(recorder.getByRole('combobox',{name:'Recording speech type',exact:true})).toHaveValue('narration');
  await expect(recorder.getByRole('combobox',{name:'Recording emotion',exact:true}).locator('option')).toHaveCount(7);
  await expect(recorder.getByRole('combobox',{name:'Recording speech type',exact:true}).locator('option')).toHaveText(['Normal','Whisper','Shout','Spoken chant','Narration','Conversation']);
  await expect(recorder.locator('blockquote')).toHaveAttribute('lang','pl');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await recorder.screenshot({path:testInfo.outputPath('speaking-style-coach-mobile.png')});
  expect(await micRequests(page)).toBe(0);expect(heart.requests).toEqual([]);
});
