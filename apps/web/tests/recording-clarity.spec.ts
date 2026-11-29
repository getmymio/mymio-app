import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const capture=(page:Page)=>page.getByRole('region',{name:'Record or upload a voice',exact:true});
async function fixture(page:Page,withProfile=false){
  const heart=await mockHeart(page);
  if(withProfile)heart.profiles.push({id:'existing-voice',name:'My saved voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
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
  await page.goto('/voices/?section=create');await expect(capture(page).getByRole('button',{name:'Record your voice',exact:true})).toBeEnabled();return heart;
}
const uploadTab=(page:Page)=>page.getByRole('tab',{name:'Upload WAV',exact:true});
const micCount=(page:Page)=>page.evaluate(()=>(window as typeof window&{microphoneRequests:number}).microphoneRequests);

test('keeps the chosen Polish language and shows pending listening after a recording saves',async({page})=>{
  await fixture(page);
  let sent='';
  await page.route(HEART+'/api/references',async route=>{
    if(route.request().method()!=='POST')return route.fallback();
    sent=route.request().postDataBuffer()!.toString('utf8');
    await route.fulfill({json:{id:'saved',speaker_check:{status:'unavailable'}}});
  });
  await page.getByRole('button',{name:'Simple',exact:true}).click();
  const panel=capture(page);
  await panel.locator('summary').filter({hasText:'Need something to say?'}).click();
  await panel.getByLabel('Recording script language').selectOption('pl');
  await panel.getByRole('button',{name:'Use this script'}).click();
  await uploadTab(page).click();
  await panel.locator('input[type=file]').setInputFiles({name:'spoken.wav',mimeType:'audio/wav',buffer:silentWav()});
  await expect(panel.getByRole('combobox',{name:'Recording language',exact:true})).toHaveValue('pl');
  await panel.getByRole('button',{name:'Save recording',exact:true}).click();
  await expect(panel.getByText(/Needs listening. Automatic speaker checking/)).toBeVisible();
  expect(sent).toContain('name="language_id"\r\n\r\npl');
  expect(sent).toContain('Witaj ponownie');
});

test('compares levels, keeps the original default and preserves an explicit choice through draft recovery',async({page})=>{
  await fixture(page);
  const wav=silentWav(),panel=capture(page);
  let auditions=0;
  const saveBodies:string[]=[];
  await page.route(`${HEART}/api/references/loudness-audition`,route=>{
    auditions++;
    return route.fulfill({contentType:'audio/wav',headers:{'Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'X-Mymio-Gain-Db','X-Mymio-Gain-Db':'6'},body:wav});
  });
  page.on('request',request=>{
    if(request.url()===HEART+'/api/references'&&request.method()==='POST')saveBodies.push(request.postDataBuffer()?.toString('latin1')??'');
  });
  await uploadTab(page).click();await panel.locator('input[type=file]').setInputFiles({name:'quiet.wav',mimeType:'audio/wav',buffer:wav});
  await expect(panel.getByLabel('New reference recording preview')).toBeVisible();
  expect(auditions).toBe(0);
  await panel.getByRole('button',{name:'Compare recording levels'}).click();
  await expect(panel.getByLabel('Louder reference recording preview')).toBeVisible();
  const choice=panel.getByRole('checkbox',{name:'Use the louder recording for this voice'});
  await expect(choice).not.toBeChecked();
  await choice.check();
  await panel.getByRole('textbox',{name:'What does the recording say?'}).fill('A quiet Polish sample.');
  await expect(panel).toContainText('Your audio and words are kept as a browser draft');
  await page.reload();
  await expect(choice).toBeChecked();
  expect(auditions).toBe(1);
  await panel.getByRole('button',{name:'Save recording',exact:true}).click();
  await expect(panel.getByRole('link',{name:'Continue to voice profile'})).toBeVisible();
  expect(saveBodies[0]).toContain('name="louder_reference"\r\n\r\ntrue');
});

test('keeps a normal-level take ready to save when a louder preview would peak',async({page})=>{
  await fixture(page);
  const panel=capture(page);
  await page.route(`${HEART}/api/references/loudness-audition`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{available:false,reason:'no_headroom'}}));
  await uploadTab(page).click();await panel.locator('input[type=file]').setInputFiles({name:'with-peaks.wav',mimeType:'audio/wav',buffer:silentWav()});
  await panel.getByRole('button',{name:'Compare recording levels'}).click();
  await expect(panel).toContainText('too little room to raise this recording safely');
  await expect(panel.getByLabel('Louder reference recording preview')).toHaveCount(0);
  await panel.getByRole('textbox',{name:'What does the recording say?'}).fill('Keep my normal level.');
  await expect(panel.getByRole('button',{name:'Save recording',exact:true})).toBeEnabled();
});

test('shows all recording sources together and only the selected source controls before optional setup',async({page},testInfo)=>{
  const heart=await fixture(page);
  for(const width of [1512,390,320]){
    await page.setViewportSize({width,height:982});
    const panel=capture(page),options=page.locator('#add-voice-sources');await options.scrollIntoViewIfNeeded();
    await options.getByRole('tab',{name:'Record microphone',exact:true}).click();
    await expect(panel.getByRole('heading',{name:'Record with microphone',exact:true})).toBeVisible();
    await expect(options.getByRole('tab',{name:'YouTube / media',exact:true})).toBeVisible();
    await expect(panel.getByRole('button',{name:'Record your voice',exact:true})).toBeVisible();
    await expect(panel.getByRole('button',{name:'Choose WAV file',exact:true})).toBeHidden();
    await uploadTab(page).click();
    await expect(panel.getByRole('button',{name:'Record your voice',exact:true})).toBeHidden();
    await expect(panel.getByRole('button',{name:'Choose WAV file',exact:true})).toBeVisible();
    await expect(panel.getByRole('combobox',{name:'Recording emotion',exact:true})).toHaveCount(0);
    await expect(panel.getByRole('textbox',{name:'What does the recording say?',exact:true})).toHaveCount(0);
    await expect(uploadTab(page)).toHaveAccessibleDescription('Use a short, clean clip');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await options.screenshot({path:testInfo.outputPath(`record-or-upload-${width}.png`)});
  }
  expect(await micCount(page)).toBe(0);expect(heart.requests).toHaveLength(0);
});

test('chooses a WAV through the explicit upload button then saves its words and one voice profile',async({page})=>{
  const heart=await fixture(page),panel=capture(page);
  await uploadTab(page).click();
  const chooser=page.waitForEvent('filechooser');await panel.getByRole('button',{name:'Choose WAV file',exact:true}).click();
  await (await chooser).setFiles({name:'my-own-voice.wav',mimeType:'audio/wav',buffer:silentWav()});
  await expect(panel.getByRole('heading',{name:'2. Listen and check the words',exact:true})).toBeVisible();
  await expect(panel.getByText('my-own-voice.wav',{exact:true})).toBeVisible();
  await expect(panel.getByRole('button',{name:'Save recording',exact:true})).toBeDisabled();
  await expect(panel).toContainText('Add the exact words from the audio to enable Save recording.');
  await panel.getByRole('textbox',{name:'Recording name',exact:true}).fill('My everyday recording');
  await panel.getByRole('textbox',{name:'What does the recording say?',exact:true}).fill('These are my exact spoken words.');
  await panel.getByRole('button',{name:'Save recording',exact:true}).click();
  await panel.getByRole('link',{name:'Continue to voice profile',exact:true}).click();
  const profile=page.locator('#create-voice-profile');await expect(profile.getByRole('article',{name:'Voice sample 1',exact:true})).toBeVisible();
  await profile.getByRole('textbox',{name:'Voice name',exact:true}).fill('My first voice');
  await profile.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect(page.getByRole('heading',{name:'My first voice',exact:true})).toBeVisible();
  expect(heart.profiles).toHaveLength(1);expect(heart.requests.filter(item=>item.path==='/api/references')).toHaveLength(1);expect(heart.requests.filter(item=>item.path==='/api/profiles')).toHaveLength(1);expect(await micCount(page)).toBe(0);
});

test('records without opening speaking-style setup and brings the new audio directly to review',async({page})=>{
  const heart=await fixture(page),panel=capture(page);
  await uploadTab(page).click();
  const record=page.getByRole('tab',{name:'Record microphone',exact:true});
  await record.click();
  await panel.getByRole('button',{name:'Record your voice',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Stop recording',exact:true})).toBeVisible();
  await expect(uploadTab(page)).toBeDisabled();
  await expect(page.getByRole('tab',{name:'YouTube / media',exact:true})).toBeDisabled();
  await page.goBack();
  await expect(record).toHaveAttribute('aria-selected','true');
  await expect(panel.getByRole('button',{name:'Stop recording',exact:true})).toBeVisible();
  await page.waitForTimeout(400);await panel.getByRole('button',{name:'Stop recording',exact:true}).click();
  await expect(panel.getByLabel('New reference recording preview')).toBeVisible();
  await expect(panel.getByRole('textbox',{name:'What does the recording say?',exact:true})).toBeEditable();
  await expect(panel.getByRole('combobox',{name:'Recording emotion',exact:true})).toHaveCount(0);
  expect(await micCount(page)).toBe(1);expect(heart.requests).toHaveLength(0);
});

test('rejects an unsuitable upload immediately while keeping the current WAV and transcript',async({page})=>{
  const heart=await fixture(page),panel=capture(page),input=panel.locator('input[type=file]');
  await uploadTab(page).click();
  await input.setInputFiles({name:'keep-my-recording.wav',mimeType:'audio/wav',buffer:silentWav()});
  await panel.getByRole('textbox',{name:'What does the recording say?',exact:true}).fill('Keep these exact words.');
  await input.setInputFiles({name:'wrong-format.mp3',mimeType:'audio/mpeg',buffer:Buffer.from('not a WAV')});
  await expect(panel.getByRole('alert')).toContainText('Choose a WAV audio file (.wav).');
  await expect(panel.getByText('keep-my-recording.wav',{exact:true})).toBeVisible();
  await expect(panel.getByRole('textbox',{name:'What does the recording say?',exact:true})).toHaveValue('Keep these exact words.');
  expect(await micCount(page)).toBe(0);expect(heart.requests).toHaveLength(0);
});

test('accepts a dropped WAV and explains multiple-file drops without replacing the current recording',async({page})=>{
  const heart=await fixture(page),panel=capture(page);
  await uploadTab(page).click();
  const transfer=await page.evaluateHandle(base64=>{const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0)),data=new DataTransfer();data.items.add(new File([bytes],'dropped-voice.wav',{type:'audio/wav'}));return data;},silentWav().toString('base64'));
  await panel.locator('#voice-upload-source').dispatchEvent('drop',{dataTransfer:transfer});await transfer.dispose();
  await expect(panel.getByText('dropped-voice.wav',{exact:true})).toBeVisible();
  await panel.getByRole('textbox',{name:'What does the recording say?',exact:true}).fill('Keep this dropped recording.');
  const multiple=await page.evaluateHandle(()=>{const data=new DataTransfer();for(const name of ['one.wav','two.wav'])data.items.add(new File(['RIFF'],name,{type:'audio/wav'}));return data;});
  await panel.locator('#voice-upload-source').dispatchEvent('drop',{dataTransfer:multiple});await multiple.dispose();
  await expect(panel.getByRole('alert')).toContainText('Add one WAV file at a time.');
  await expect(panel.getByText('dropped-voice.wav',{exact:true})).toBeVisible();
  await expect(panel.getByRole('textbox',{name:'What does the recording say?',exact:true})).toHaveValue('Keep this dropped recording.');
  expect(await micCount(page)).toBe(0);expect(heart.requests).toHaveLength(0);
});

test('keeps an existing voice separate from recording choices and opens creation without using the microphone',async({page})=>{
  const heart=await fixture(page,true);await page.getByRole('tab',{name:/^Voices/}).click();
  await expect(page.getByRole('heading',{name:'My saved voice',exact:true})).toBeVisible();
  await page.locator('#voice-library-tab-create').click();
  await expect(capture(page).getByRole('button',{name:'Record your voice',exact:true})).toBeVisible();
  await uploadTab(page).click();
  await expect(capture(page).getByRole('button',{name:'Choose WAV file',exact:true})).toBeVisible();
  expect(heart.profiles).toHaveLength(1);expect(heart.requests).toHaveLength(0);expect(await micCount(page)).toBe(0);
});
