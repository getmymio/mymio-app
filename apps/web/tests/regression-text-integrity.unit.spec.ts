import {test,expect} from '@playwright/test';
import {parseScript,subtitles,timestamp} from '../src/lib/script';
import {phraseDeliveryChoices,splitDeliverySection} from '../src/lib/expressive-speech';

const normalize=(text:string)=>text.replace(/\s/gu,'');
const texts=[
  '... Cześć! Zapłacę 12.50 PLN. Napisz voice.test@example.com.',
  'Hej då! Besök https://mymio.example/a?version=3.5. Tack!',
  'Grüße! Wie geht’s? Der Preis ist 12,50 EUR.',
  'Ça va ? Oui, très bien ! e\u0301 et 👩🏽‍💻.',
  'Ciao! Visita www.mymio.example. Arrivederci!',
  '¡Hola! ¿Qué tal? [laughter] ¡Muy bien!',
  'One [B EY1 S] two [question-oh] three. Next.',
  '👩🏽‍💻👨‍👩‍👧‍👦🇵🇱e\u0301'.repeat(12),
];

for(const mode of ['sentences','lines'])test(`${mode}: a range of cue limits preserves all non-whitespace source text`,()=>{
  for(const text of texts)for(const limit of [1,3,7,20,100,300]){
    const blocks=parseScript(text,mode,limit);
    expect(normalize(blocks.map(block=>block.text).join('')),JSON.stringify({text,limit})).toBe(normalize(text));
    expect(blocks.every(block=>block.text.trim().length>0)).toBe(true);
    expect(new Set(blocks.map(block=>block.id)).size).toBe(blocks.length);
    for(let i=0;i<blocks.length;i++){
      expect(blocks[i].start).toBe(i===0?0:blocks[i-1].end);
      expect(blocks[i].end).toBeGreaterThan(blocks[i].start);
    }
  }
});

test('mixed Windows, Unix and legacy Mac line endings produce the same exact cues',()=>{
  const text='Cześć 👩🏽‍💻!\r\nDrugi wiersz bez kropki\rTrzeci wiersz\nOstatni.';
  expect(parseScript(text,'lines').map(block=>block.text)).toEqual(['Cześć 👩🏽‍💻!','Drugi wiersz bez kropki','Trzeci wiersz','Ostatni.']);
});

for(const limit of [Number.NaN,Number.POSITIVE_INFINITY,0,-8])test(`invalid cue limit ${String(limit)} still terminates without losing words`,()=>{
  const text='Cześć! https://mymio.example/test [laughter] 👩🏽‍💻';
  expect(normalize(parseScript(text,'lines',limit).map(block=>block.text).join(''))).toBe(normalize(text));
});

test('every manual style split preserves exact whitespace, native controls and complete graphemes',()=>{
  for(const text of texts){
    expect(phraseDeliveryChoices(text).map(choice=>choice.text).join('')).toBe(text);
    const result=splitDeliverySection(text);if(!result)continue;
    expect(result.join('')).toBe(text);
    const boundaries=new Set(Array.from(new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(text),part=>part.index));
    expect(boundaries.has(result[0].length)).toBe(true);
    for(const part of result)expect((part.match(/\[/gu)??[]).length).toBe((part.match(/\]/gu)??[]).length);
  }
});

test('subtitle timestamps round correctly over minute and hour boundaries',()=>{
  expect(timestamp(59.9996)).toBe('00:01:00,000');
  expect(timestamp(3599.9996)).toBe('01:00:00,000');
  expect(timestamp(3601.2,true)).toBe('01:00:01.200');
  const blocks=[{id:'one',text:'Cześć! 👩🏽‍💻',start:3599.9996,end:3601.2}];
  expect(subtitles(blocks)).toContain('01:00:00,000 --> 01:00:01,200\nCześć! 👩🏽‍💻');
  expect(subtitles(blocks,true)).toBe('WEBVTT\n\n01:00:00.000 --> 01:00:01.200\nCześć! 👩🏽‍💻\n');
});
