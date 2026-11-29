import {test,expect} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {voicePreviewSentences} from '../src/lib/speech-sandbox';

const sandbox=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/sandbox/';

test('sandbox automatically follows saved voice sample languages and allows a persistent manual test override',async({page})=>{
  const heart=await mockSpeechSandbox(page),profile=heart.config.profiles[0];
  heart.config.profiles.push({...structuredClone(profile),id:'swedish-voice',name:'Swedish recording'});
  heart.config.profile_languages={'sandbox-voice':'pl','swedish-voice':'sv'};
  heart.config.profile_language_sources={'sandbox-voice':'sample','swedish-voice':'profile'};
  await page.goto(sandbox);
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
