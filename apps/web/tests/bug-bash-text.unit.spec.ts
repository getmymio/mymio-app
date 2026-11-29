import {test,expect} from '@playwright/test';
import {parseScript} from '../src/lib/script';
import {phraseDeliveryChoices,splitDeliverySection} from '../src/lib/expressive-speech';

test('subtitle splitting retains leading pause punctuation and punctuation-only lines',()=>{
  expect(parseScript('... Cześć!\n?!\nTo ja.').map(block=>block.text)).toEqual(['... Cześć!','?!','To ja.']);
});

test('subtitle cues never insert spaces inside URLs, emails or decimal values',()=>{
  const text='Kwota 12.50 zł. Wejdź na https://mymio.example/voice?id=3.5! Napisz do voice.test@example.com.';
  expect(parseScript(text).map(block=>block.text)).toEqual(['Kwota 12.50 zł.','Wejdź na https://mymio.example/voice?id=3.5!','Napisz do voice.test@example.com.']);
  expect(parseScript('https://mymio.example/voice','sentences',8).map(block=>block.text)).toEqual(['https://mymio.example/voice']);
});

test('speaking style phrases and manual splits keep a URL as one token',()=>{
  const text='Sprawdź https://mymio.example/voice?id=3.5 i zapłać 12.50 zł.';
  const choices=phraseDeliveryChoices(text);
  expect(choices.map(choice=>choice.text).join('')).toBe(text);
  expect(choices.some(choice=>choice.text.includes('https://mymio.example/voice?id=3.5'))).toBe(true);
  expect(splitDeliverySection('https://mymio.example/voice')).toBeNull();
});

test('subtitle length limits preserve combining characters and joined emoji',()=>{
  const emoji='👩🏽‍💻';
  expect(parseScript(emoji.repeat(4),'sentences',3).map(block=>block.text)).toEqual([emoji.repeat(3),emoji]);
  expect(parseScript('e\u0301'.repeat(4),'sentences',3).map(block=>block.text)).toEqual(['e\u0301'.repeat(3),'e\u0301']);
});

test('joined emoji cues remain within the backend code-point budget',()=>{
  const text='👩🏽‍💻'.repeat(300),blocks=parseScript(text,'lines',300);
  expect(blocks.map(block=>block.text).join('')).toBe(text);
  expect(blocks.every(block=>Array.from(block.text).length<=1000)).toBe(true);
});
