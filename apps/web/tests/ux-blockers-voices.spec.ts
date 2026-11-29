import {test,expect} from '@playwright/test';
import {HEART,mockHeart,silentWav,reference,checkpoint} from './heart-fixture';

const failures=[
  {name:'NotAllowedError',title:'Microphone access is blocked',guidance:'site controls'},
  {name:'NotFoundError',title:'No microphone was found',guidance:'Connect a microphone'},
  {name:'NotReadableError',title:'Your microphone could not be opened',guidance:'Close apps using your microphone'},
];
for(const failure of failures)test(`recovers from ${failure.name} beside recording controls without losing the existing WAV`,async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:320,height:1000});
  await page.addInitScript(name=>{navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Synthetic device failure',name);};},failure.name);
  await page.goto('/voices/?section=create&source=upload');
  const capture=page.getByRole('region',{name:'Record or upload a voice',exact:true});
  await expect(capture.getByRole('button',{name:'Choose WAV file',exact:true})).toBeEnabled();
  await capture.locator('input[type=file]').setInputFiles({name:'keep-this-take.wav',mimeType:'audio/wav',buffer:silentWav()});
  await capture.getByRole('textbox',{name:'What does the recording say?',exact:true}).fill('Keep these exact words and my recording.');
  await page.getByRole('tab',{name:'Record microphone',exact:true}).click();
  await capture.getByRole('button',{name:'Record your voice',exact:true}).click();
  const recovery=capture.getByRole('alert');
  await expect(recovery).toContainText(failure.title);await expect(recovery).toContainText(failure.guidance);
  await expect(capture.getByText('keep-this-take.wav',{exact:true})).toBeVisible();
  await expect(capture.getByRole('textbox',{name:'What does the recording say?',exact:true})).toHaveValue('Keep these exact words and my recording.');
  await expect(capture.getByRole('button',{name:'Record your voice',exact:true})).toBeEnabled();
  const chooser=page.waitForEvent('filechooser');await recovery.getByRole('button',{name:'Upload WAV instead',exact:true}).click();
  await(await chooser).setFiles({name:'recovered-voice.wav',mimeType:'audio/wav',buffer:silentWav()});
  await expect(recovery).toHaveCount(0);await expect(capture.getByText('recovered-voice.wav',{exact:true})).toBeVisible();
  await expect(capture.getByRole('textbox',{name:'What does the recording say?',exact:true})).toHaveValue('Keep these exact words and my recording.');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  expect(heart.requests).toEqual([]);
});

test('can explicitly leave a restored pending profile save without deleting recordings or a late saved profile',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  heart.profiles.push({id:'original-profile',name:'My existing voice',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1});
  const submitted:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/profiles`,async route=>{
    if(route.request().method()!=='POST'){await route.fallback();return;}
    submitted.push(route.request().postDataJSON());
    await route.fulfill({status:submitted.length===1?409:400,headers:{'Access-Control-Allow-Origin':'*'},json:{detail:submitted.length===1?'An earlier save has not been confirmed.':'The selected recording is unavailable for this request.'}});
  });
  await page.goto('/voices/?section=create');const form=page.locator('#create-voice-profile');
  await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('My pending voice');
  await form.getByRole('combobox',{name:'Reference recording',exact:true}).selectOption(reference.id);
  await form.getByRole('button',{name:'Save voice profile',exact:true}).click();
  await expect(form.getByRole('button',{name:'Refresh saved profiles',exact:true})).toBeVisible();
  await page.reload();
  await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('My pending voice');
  await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toBeDisabled();
  expect(submitted).toHaveLength(1);
  await form.getByRole('button',{name:'Refresh saved profiles',exact:true}).click();
  await form.getByRole('button',{name:'Retry profile save',exact:true}).click();
  await expect(form.getByText('The selected recording is unavailable for this request.',{exact:true})).toBeVisible();
  expect(submitted).toHaveLength(2);expect(submitted[1].request_id).toBe(submitted[0].request_id);
  const exit=form.getByRole('region',{name:'Leave pending profile save',exact:true});
  await exit.getByRole('button',{name:'Leave pending profile save',exact:true}).click();
  await expect(exit).toContainText('Your saved recordings and voice profiles are kept.');
  await expect(exit).toContainText('A save already sent to Mymio may still finish.');
  await exit.getByRole('button',{name:'Keep checking this save',exact:true}).click();
  await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('My pending voice');
  await expect(exit.getByRole('button',{name:'Leave pending profile save',exact:true})).toBeFocused();
  await exit.getByRole('button',{name:'Leave pending profile save',exact:true}).click();
  await exit.getByRole('button',{name:'Discard pending profile draft',exact:true}).click();
  await expect(page.locator('#my-voice-profiles h2')).toBeFocused();
  await page.getByRole('tab',{name:'Add a voice',exact:true}).click();await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toBeEditable();
  await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('');
  await expect(exit).toHaveCount(0);
  heart.profiles.push({id:'late-profile',name:'My pending voice',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1});
  await page.getByRole('button',{name:'Refresh connection',exact:true}).click();
  await page.getByRole('tab',{name:/^Voices(?: |$)/}).click();await expect(page.getByRole('article',{name:'Voice profile My pending voice',exact:true})).toBeVisible();
  await expect(page.getByRole('article',{name:'Voice profile My existing voice',exact:true})).toBeVisible();
  await page.getByRole('tab',{name:/^Recordings(?: |$)/}).click();await expect(page.locator('#reference-recordings').getByRole('article')).toHaveCount(1);
  await page.goto('/voices/?section=create');await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toBeEditable();
  await expect(form.getByRole('textbox',{name:'Voice name',exact:true})).toHaveValue('');
  expect(submitted).toHaveLength(2);expect(heart.profiles).toHaveLength(2);expect(heart.requests).toEqual([]);
});
