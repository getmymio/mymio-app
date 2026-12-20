import {test,expect} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {voicePreviewSentences} from '../src/lib/speech-sandbox';

const sandbox=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/sandbox/';

test('sandbox automatically follows saved voice sample languages and allows a persistent manual test override',async({page})=>{
  const heart=await mockSpeechSandbox(page),profile=heart.config.profiles[0];
  heart.config.profiles.push({...structuredClone(profile),id:'swedish-voice',name:'Swedish recording'});
  heart.config.profile_languages={'sandbox-voice':'pl','swedish-voice':'sv'};
  heart.config.profile_language_sources={'sandbox-voice':'sample','swedish-voice':'profile'};
  await page.goto(sandbox+'?tab=tts');
  const language=page.getByRole('combobox',{name:'Sandbox language',exact:true}),voice=page.getByRole('combobox',{name:'Sandbox voice profile',exact:true}),help=page.locator('#sandbox-language-help');
  await expect(language).toHaveValue('auto');await expect(language.getByRole('option',{name:'Automatic — Polish',exact:true})).toHaveCount(1);
  await expect(help).toContainText('Automatic language: Polish');await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue(voicePreviewSentences.pl);
  await voice.selectOption('swedish-voice');await expect(help).toContainText('Automatic language: Swedish');
  await language.selectOption('de');await voice.selectOption('sandbox-voice');await expect(language).toHaveValue('de');await expect(help).toContainText('Language: German');
  await expect(language.getByRole('option',{name:'Automatic — Polish',exact:true})).toHaveCount(1);
  await language.selectOption('auto');await expect(help).toContainText('Automatic language: Polish');
  await page.getByRole('button',{name:'Generate preview',exact:true}).click();await expect.poll(()=>heart.requests.length).toBe(2);
  expect(heart.requests[0].body).toMatchObject({language:'auto',profile_id:'sandbox-voice'});expect(heart.liveRequests).toEqual([]);
  await page.reload();await expect(language).toHaveValue('auto');await expect(help).toContainText('Automatic language: Polish');
});

test('a voice preview link resolves the voice language automatically without replacing a restored message or persona',async({page})=>{
  const heart=await mockSpeechSandbox(page);heart.config.profile_languages={'sandbox-voice':'pl'};heart.config.profile_language_sources={'sandbox-voice':'profile'};
  await page.goto(sandbox+'?voice=sandbox-voice');
  await expect(page.getByRole('combobox',{name:'Sandbox language',exact:true})).toHaveValue('auto');
  await expect(page.locator('#sandbox-language-help')).toContainText('Automatic language: Polish');
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue(/Cześć/);
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Moja prywatna wiadomość.');
  await page.reload();await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Moja prywatna wiadomość.');
  expect(heart.requests).toEqual([]);expect(heart.liveRequests).toEqual([]);
});

test('a Japanese voice preview labels automatic speech separately from text analysis',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  heart.config.profile_languages={'sandbox-voice':null};
  heart.config.profile_speech_languages={'sandbox-voice':'ja'};
  await page.goto(sandbox+'?voice=sandbox-voice');
  const language=page.getByRole('combobox',{name:'Sandbox language',exact:true});
  const help=page.locator('#sandbox-language-help');
  await expect(language.getByRole('option',{name:'Automatic — Japanese',exact:true})).toHaveCount(1);
  await expect(help).toHaveText('Speech uses Japanese from your voice. Text analysis uses English.');
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('');
  await language.selectOption('de');
  await expect(help).toHaveText('Language: German');
  expect(heart.requests).toEqual([]);
});

test('a private donation copies saved processing and restores it without changing Live',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  heart.config.profile_languages={'sandbox-voice':'en'};
  Object.assign(heart.config.defaults,{language:'pl',routed_profile_id:'sandbox-voice',routing:false,mapped_appearance:false,display_seconds:14,
    speech:{mode:'automatic',quality:'balanced',speed:.9,generation:null}});
  await page.goto(sandbox+'?tab=donation');
  const language=page.getByRole('combobox',{name:'Sandbox language',exact:true});
  const selector=page.getByRole('combobox',{name:'What would you like to test?'});
  await expect(language).toHaveValue('pl');
  await selector.selectOption('tts');
  await expect(language).toHaveValue('auto');
  await selector.selectOption('donation');
  await expect(language).toHaveValue('pl');
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  await message.fill('Oryginalna wiadomość testowa.');
  await language.selectOption('de');
  await page.getByRole('button',{name:'Options',exact:true}).click();
  const options=page.getByRole('dialog',{name:'Private test options',exact:true});
  await options.getByRole('button',{name:'Use saved defaults',exact:true}).click();
  await options.getByRole('button',{name:'Done',exact:true}).click();
  await expect(language).toHaveValue('pl');
  await expect(message).toHaveValue('Oryginalna wiadomość testowa.');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(1);
  expect(heart.requests[0].body).toMatchObject({language:'pl',routing:false,profile_id:'sandbox-voice',speech:{mode:'automatic',quality:'balanced',speed:.9}});
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  await page.getByRole('button',{name:'Overlay appearance',exact:true}).click();
  const overlay=page.getByRole('dialog',{name:'Overlay appearance',exact:true});
  await expect(overlay.getByRole('checkbox',{name:'Use the appearance selected by voice rules'})).not.toBeChecked();
  await expect(overlay.getByRole('spinbutton',{name:'Sandbox overlay display duration'})).toHaveValue('14');
  expect(heart.liveRequests).toEqual([]);
});
