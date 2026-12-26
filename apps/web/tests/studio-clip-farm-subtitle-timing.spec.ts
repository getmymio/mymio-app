import { expect, test } from '@playwright/test';
import { scanCaption } from '../src/lib/studio-clip-farm';
import { editWords, inRange, nextGap, timeSelection, wordList } from '../src/lib/studio-clip-word-edits';
import {
  retimeText,
  subtitleLines,
  trimSubtitleLines,
  type SubtitleLine,
  type SubtitleWord,
} from '../src/lib/studio-clip-subtitles';

const lines = [
  {
    words: [
      { start: 5, end: 5.5, text: 'Łódź' },
      { start: 5.5, end: 6, text: 'gra!' },
    ],
  },
  {
    words: [
      { start: 6, end: 7, text: 'Co?' },
      { start: 7, end: 7.4, text: 'Tak!' },
    ],
  },
];
const clip = { start: 5, end: 10 };

test('time selection spans rows without changing text or mutating the source', () => {
  const selected = inRange(wordList(lines), 5.5, 7)!;
  expect(selected).toEqual({ anchor: 1, last: 2 });
  const changed = editWords(lines, selected.anchor, selected.last, (w) => ({ ...w, effect: 'underline' }));
  expect(wordList(changed).map((item) => item.word.effect)).toEqual([
    undefined,
    'underline',
    'underline',
    undefined,
  ]);
  expect(wordList(lines).every((item) => !item.word.effect)).toBe(true);
  expect(inRange(wordList(lines), 7.4, 9)).toBeNull();
});
test('retiming respects neighbours and time limits, including gaps for manual lines', () => {
  const changed = timeSelection(lines, 1, 2, clip, { start: 5.4, end: 7.2 });
  expect(wordList(changed).map((item) => [item.word.start, item.word.end])).toEqual([
    [5, 5.4],
    [5.4, 6],
    [6, 7.2],
    [7.2, 7.4],
  ]);
  expect(() => timeSelection(lines, 1, 2, clip, { start: 5, end: 7.2 })).toThrow(/cover/);
  expect(() => timeSelection(lines, 0, 0, clip, { start: 4.9, end: 5.4 })).toThrow(/cut/);
  expect(nextGap(lines, clip, 6.2)).toEqual({ row: 2, start: 7.4, end: 9.4 });
  expect(() => nextGap(lines, clip, 9.99)).toThrow(/room/);
});
test('only send word timings that still match the timeline caption', () => {
  const cue = { ...clip, text: 'Łódź gra!', words: lines[0].words };
  expect(scanCaption(cue)).toEqual(cue);
  expect(scanCaption({ ...cue, text: 'Poprawka' })).toEqual({ ...clip, text: 'Poprawka' });
});

function checkTiming(words: SubtitleWord[]) {
  let end = 0;
  for (const word of words) {
    expect(word.start).toBeGreaterThanOrEqual(end);
    expect(word.end).toBeGreaterThan(word.start);
    expect(+word.start.toFixed(3)).toBe(word.start);
    expect(+word.end.toFixed(3)).toBe(word.end);
    end = word.end;
  }
}

test('word timestamps survive trimming and the clip keeps the original clock', () => {
  const cue = {
    start: 41,
    end: 45,
    text: 'Wczoraj graliśmy w grę.',
    words: [
      { start: 41, end: 42, text: 'Wczoraj' },
      { start: 42, end: 42.9, text: ' graliśmy' },
      { start: 43, end: 43.35, text: ' w' },
      { start: 43.35, end: 45, text: ' grę.' },
    ],
  };
  expect(subtitleLines([cue], 42.1, 44)).toEqual([
    {
      words: [
        { start: 42.1, end: 42.9, text: 'graliśmy' },
        { start: 43, end: 43.35, text: 'w' },
        { start: 43.35, end: 44, text: 'grę.' },
      ],
    },
  ]);
  expect(cue.words[1].start).toBe(42);
});

test('collapsed and untimed Polish words stay selectable and silence splits phrases', () => {
  const lines = subtitleLines(
    [
      {
        start: 5,
        end: 9,
        text: 'Ja się nie dam! Brawo!',
        words: [
          { start: 5, end: 5.3, text: 'Ja' },
          { start: 5.3, end: 5.3, text: ' się' },
          { start: 5.3, end: 6.5, text: ' nie dam!' },
          { start: 8.5, end: 9, text: ' Brawo!' },
        ],
      },
    ],
    0,
    15
  );
  expect(lines.map((line) => line.words.map((w) => w.text))).toEqual([
    ['Ja', 'się', 'nie', 'dam!'],
    ['Brawo!'],
  ]);
  expect(lines[1].words[0].start).toBe(8.5);
  checkTiming(lines.flatMap((line) => line.words));
});

test('edited cue text takes precedence over stale ASR text and punctuation fragments', () => {
  const lines = subtitleLines(
    [
      {
        start: 0,
        end: 4,
        text: 'Piękna akcja!',
        words: [
          { start: 0, end: 1, text: 'Piekna' },
          { start: 1, end: 2.9, text: ' akcja' },
          { start: 2.9, end: 4, text: '!' },
        ],
      },
    ],
    0,
    4
  );
  expect(lines.flatMap((line) => line.words)).toEqual([
    { start: 0, end: 1, text: 'Piękna' },
    { start: 1, end: 4, text: 'akcja!' },
  ]);
});

test('trimming across a split ASR word keeps it visible for its entire spoken duration', () => {
  const lines = subtitleLines(
    [
      {
        start: 7,
        end: 10,
        text: 'To dżungler',
        words: [
          { start: 7, end: 8, text: 'To' },
          { start: 8, end: 9, text: ' dżung' },
          { start: 9, end: 10, text: 'ler' },
        ],
      },
    ],
    8,
    8.5
  );
  expect(lines).toEqual([{ words: [{ text: 'dżungler', start: 8, end: 8.5 }] }]);
});

test('untimed captions share time by word length before trimming, including long cues', () => {
  const words = subtitleLines([{ start: 0, end: 4, text: 'i zwyciężyliśmy' }], 0, 4)[0].words;
  expect(words[0].end).toBeLessThan(1.5);
  expect(words[1].end).toBe(4);
  expect(subtitleLines([{ start: 0, end: 4, text: 'i zwyciężyliśmy' }], 2, 4)).toEqual([
    { words: [{ text: 'zwyciężyliśmy', start: 2, end: 4 }] },
  ]);
  const text = 'Jeden dwa trzy cztery pięć sześć siedem osiem dziewięć dziesięć';
  const lines = subtitleLines([{ start: 0, end: 7, text }], 0, 7);
  expect(
    lines.every((line) => line.words.length <= 6 && line.words.map((w) => w.text).join(' ').length <= 36)
  ).toBe(true);
  expect(
    lines
      .flatMap((line) => line.words)
      .map((w) => w.text)
      .join(' ')
  ).toBe(text);
});

test('overlapping subtitle lines keep both speakers in chronological order', () => {
  const lines = subtitleLines(
    [
      { start: 0, end: 2, text: 'Ala ma kota.' },
      { start: 1.3, end: 3, text: 'I psa.' },
    ],
    0,
    3
  );
  const words = lines.flatMap((line) => line.words);
  checkTiming(words);
  expect(words.map((w) => w.text).join(' ')).toBe('Ala ma kota. I psa.');
  expect(words.at(-1)?.end).toBe(3);
});

test('edits preserve emphasis on corresponding words, allocate gaps and leave other timings alone', () => {
  const words: SubtitleWord[] = [
    { start: 53, end: 53.6, text: 'Gramy' },
    { start: 54.3, end: 55, text: 'w', effect: 'plain' },
    { start: 55, end: 56, text: 'League', color: '#ABCDE0', effect: 'pop' },
  ];
  const updated = retimeText(words, 'Gramy dziś w Ligę!', 53, 56);
  expect(updated).toEqual([
    words[0],
    { start: 53.6, end: 54.3, text: 'dziś' },
    words[1],
    { start: 55, end: 56, text: 'Ligę!', color: '#ABCDE0', effect: 'pop' },
  ]);
  expect(retimeText(updated, 'Gramy dziś Ligę!', 53, 56)).toEqual([words[0], updated[1], updated[3]]);
  expect(retimeText(words, '   ', 53, 56)).toEqual([]);
  expect(words[2].text).toBe('League');
});

test('a new word between adjacent words gets a real interval without shifting unrelated words', () => {
  const words: SubtitleWord[] = [
    { start: 2, end: 3, text: 'Ej!' },
    { start: 3, end: 4, text: 'Czekaj' },
    { start: 4, end: 5, text: 'minutę', effect: 'underline' },
  ];
  const updated = retimeText(words, 'Ej! Czekaj jeszcze minutę', 2, 5);
  checkTiming(updated);
  expect(updated[0]).toEqual(words[0]);
  expect(updated[2].text).toBe('jeszcze');
  expect(updated[3]).toMatchObject({ text: 'minutę', end: 5, effect: 'underline' });
});

test('trims keep per-line transitions and per-word effects, without changing the saved track', () => {
  const saved: SubtitleLine[] = [
    { words: [{ start: 0, end: 1, text: 'Raz' }] },
    {
      transition: 'rise',
      words: [
        { start: 1, end: 2, text: 'Dwa', effect: 'hide' },
        { start: 2, end: 3, text: 'Trzy' },
      ],
    },
  ];
  expect(trimSubtitleLines(saved, 1.5, 2)).toEqual([
    { transition: 'rise', words: [{ start: 1.5, end: 2, text: 'Dwa', effect: 'hide' }] },
  ]);
  expect(saved[1].words[0].start).toBe(1);
});

test('dense manual input and invalid time ranges are rejected before saving', () => {
  expect(() => retimeText([], 'słowo '.repeat(51), 0, 30)).toThrow(/50/);
  expect(() => retimeText([], 'Stop', 2, 2)).toThrow();
  expect(() => subtitleLines([{ start: 0, end: 300, text: 'hej '.repeat(3501) }], 0, 300)).toThrow();
});

test('an empty trim cannot introduce a zero-length word while dragging the cut handles', () => {
  const lines = [{ words: [{ start: 5, end: 8, text: 'Dobrze!' }] }];
  expect(trimSubtitleLines(lines, 6, 6)).toEqual([]);
  expect(trimSubtitleLines(lines, 7, 6)).toEqual([]);
});
