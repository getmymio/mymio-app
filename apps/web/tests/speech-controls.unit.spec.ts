import {test,expect} from '@playwright/test';
import {parseScript} from '../src/lib/script';
import {phraseDeliveryChoices,splitDeliverySection} from '../src/lib/expressive-speech';
import {maskSpeechControls,speechBoundary} from '../src/lib/speech-controls';

test('keeps inline native sounds and English phonemes intact at subtitle length boundaries',()=>{
  const text='Prefix text [B EY1 S] and [laughter] next words.';
  const blocks=parseScript(text,'sentences',16);
  expect(blocks.map(block=>block.text).join(' ')).toBe(text);
  expect(blocks.some(block=>block.text.includes('[B EY1 S]'))).toBe(true);
  expect(blocks.some(block=>block.text.includes('[laughter]'))).toBe(true);
  for(const block of blocks)expect((block.text.match(/\[/g)??[]).length).toBe((block.text.match(/\]/g)??[]).length);
  expect(parseScript('[laughter] Hello.','sentences',5)[0].text).toBe('[laughter]');
});

test('preserves exact text while grouping phonemes as one spoken word',()=>{
  const text='One two three four five six seven [B EY1 S] eight nine ten eleven twelve thirteen.';
  const choices=phraseDeliveryChoices(text);
  expect(choices.map(choice=>choice.text).join('')).toBe(text);
  expect(choices.some(choice=>choice.text.includes('[B EY1 S]'))).toBe(true);
  for(const choice of choices)expect((choice.text.match(/\[/g)??[]).length).toBe((choice.text.match(/\]/g)??[]).length);
});

test('manual splitting never selects spaces within a pronunciation control',()=>{
  expect(splitDeliverySection('[B EY1 S]')).toBeNull();
  const parts=splitDeliverySection('[B EY1 S] is a word.');
  expect(parts?.join('')).toBe('[B EY1 S] is a word.');
  expect(parts?.[0]).toContain('[B EY1 S]');
});

test('preserves pinyin tone controls when a Chinese script reaches a subtitle boundary',()=>{
  const text='这批货物打ZHE2出售后他严重SHE2本了。';
  const blocks=parseScript(text,'sentences',7);
  expect(blocks.map(block=>block.text).join('')).toBe(text);
  expect(blocks.some(block=>block.text.includes('ZHE2'))).toBe(true);
  expect(blocks.some(block=>block.text.includes('SHE2'))).toBe(true);
  expect(speechBoundary('打ZHE2出售',3)).toBe(1);
});

test('mask offsets preserve Unicode and leave ordinary punctuation and emoji splitting unchanged',()=>{
  const text='Żółć 😀 [B EY1 S] [ordinary 😀 note] ZHE2?';
  expect(maskSpeechControls(text).length).toBe(text.length);
  expect(maskSpeechControls(text)).toMatch(/^Żółć 😀 x+ x+ x+\?$/u);
  const normal='Cześć! Jak się masz? Dobrze.';
  expect(parseScript(normal).map(block=>block.text)).toEqual(['Cześć!','Jak się masz?','Dobrze.']);
  expect(parseScript('😀😀😀😀','sentences',3).map(block=>block.text)).toEqual(['😀😀😀','😀']);
});
