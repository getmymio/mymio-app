import type { VideoCue, VideoWord } from './studio-video';

export type SubtitleTransition = 'cut' | 'fade' | 'rise' | 'slide' | 'zoom';
export type SubtitleEffect = 'plain' | 'highlight' | 'pop' | 'underline' | 'reveal' | 'solo';
export type WordEffect = Exclude<SubtitleEffect, 'reveal' | 'solo'> | 'hide';
export type SubtitleWord = VideoWord & { effect?: WordEffect; color?: string };
export type SubtitleLine = { words: SubtitleWord[]; transition?: SubtitleTransition };
export type SubtitleTrack = {
  enabled: boolean;
  position: `${'top' | 'middle' | 'bottom'}-${'left' | 'center' | 'right'}`;
  size: number;
  color: string;
  accent: string;
  background: 'outline' | 'plate' | 'shadow';
  font: 'sans' | 'heavy' | 'mono';
  uppercase: boolean;
  effect: SubtitleEffect;
  transition: SubtitleTransition;
  duration: number;
  lines: SubtitleLine[];
};
export type SubtitleStyle = Omit<SubtitleTrack, 'lines'>;

export const defaultSubtitleStyle: SubtitleStyle = {
  enabled: true,
  position: 'bottom-center',
  size: 42,
  color: '#FFFFFF',
  accent: '#FFE148',
  background: 'outline',
  font: 'sans',
  uppercase: false,
  effect: 'highlight',
  transition: 'fade',
  duration: 180,
};

// All timings are absolute source seconds. Use integer milliseconds while
// subdividing spans so adjacent words always share the exact same boundary.
const ms = (t: number) => Math.round(t * 1000);
const tokens = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').match(/\S{1,100}/gu) ?? [];

function distribute(words: SubtitleWord[], start: number, end: number) {
  const first = ms(start),
    last = ms(end);
  if (!Number.isFinite(first + last) || first < 0 || last > 14400000 || last - first < words.length)
    throw new RangeError('Give the subtitle enough time for each word, within the recording.');
  const weights = words.map((w) => Math.max(2, Math.min(12, Array.from(w.text).length)));
  const total = weights.reduce((a, b) => a + b, 0);
  let cursor = first,
    sum = 0;
  for (const [i, word] of words.entries()) {
    word.start = cursor / 1000;
    sum += weights[i];
    const target = first + Math.round(((last - first) * sum) / total);
    cursor = Math.max(cursor + 1, Math.min(last - words.length + i + 1, target));
    word.end = cursor / 1000;
  }
}

// Colliding cues (including simultaneous speakers) must stay legible on one
// track. Share only the overlapping run, preserving unrelated words and pauses.
function resolveOverlaps(words: SubtitleWord[]) {
  for (let i = 0; i < words.length; ) {
    let j = i + 1,
      end = words[i].end;
    while (j < words.length && words[j].start < end) {
      end = Math.max(end, words[j++].end);
    }
    if (j > i + 1) distribute(words.slice(i, j), words[i].start, end);
    i = j;
  }
}

// Align the edited sentence with the original words using minimum edit cost.
// A replacement keeps the old word's styling. Insertions get their own slot.
function align(original: SubtitleWord[], text: string[]): SubtitleWord[] {
  if (original.length === text.length && original.every((word, i) => word.text === text[i]))
    return original.map((word) => ({ ...word }));
  const score = Array.from({ length: text.length + 1 }, () => new Uint16Array(original.length + 1));
  for (let i = 0; i <= text.length; i++) score[i][0] = 2 * i;
  for (let j = 0; j <= original.length; j++) score[0][j] = 2 * j;
  const change = (i: number, j: number) => (original[j - 1].text === text[i - 1] ? 0 : 3);
  for (let i = 1; i <= text.length; i++) {
    for (let j = 1; j <= original.length; j++) {
      score[i][j] = Math.min(score[i - 1][j] + 2, score[i][j - 1] + 2, score[i - 1][j - 1] + change(i, j));
    }
  }
  const words = text.map<SubtitleWord>((text) => ({ text, start: 0, end: 0 }));
  let i = text.length,
    j = original.length;
  while (i > 0 && j > 0) {
    if (score[i][j] === score[i - 1][j - 1] + change(i, j)) {
      words[i - 1] = { ...original[j - 1], text: text[i - 1] };
      i--;
      j--;
    } else if (score[i][j] === score[i - 1][j] + 2) i--;
    else j--;
  }
  return words;
}

function timeWords(original: SubtitleWord[], text: string[], start: number, end: number): SubtitleWord[] {
  if (!text.length) return [];
  const words = align(original, text);
  for (const w of words) {
    w.start = Math.max(ms(start), ms(w.start)) / 1000;
    w.end = Math.min(ms(end), ms(w.end)) / 1000;
  }
  for (let i = 0; i < words.length; ) {
    if (words[i].start < words[i].end) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < words.length && !(words[j].start < words[j].end)) j++;
    // Use real silence for inserted words. If both neighbors touch, share
    // their timing instead of dragging every subsequent word out of sync.
    const left = words[i - 1],
      right = words[j];
    const from = left?.end ?? start,
      to = right?.start ?? end;
    if (ms(to) - ms(from) >= j - i) distribute(words.slice(i, j), from, to);
    else
      distribute(words.slice(left ? i - 1 : i, right ? j + 1 : j), left?.start ?? start, right?.end ?? end);
    i = j;
  }
  resolveOverlaps(words);
  return words;
}

export function retimeText(words: SubtitleWord[], text: string, start: number, end: number): SubtitleWord[] {
  const parts = tokens(text);
  if (parts.length > 50)
    throw new RangeError('Use up to 50 words per line. Split longer text into two lines.');
  return timeWords(words, parts, start, end);
}

export function trimSubtitleLines(lines: SubtitleLine[], start: number, end: number): SubtitleLine[] {
  const from = ms(start),
    to = ms(end);
  if (to <= from) return [];
  return lines.flatMap((line) => {
    const words = line.words
      .filter((w) => ms(w.end) > from && ms(w.start) < to)
      .map((w) => ({ ...w, start: Math.max(from, ms(w.start)) / 1000, end: Math.min(to, ms(w.end)) / 1000 }));
    return words.length ? [{ ...line, words }] : [];
  });
}

function fromCue(cue: VideoCue): SubtitleWord[] {
  const parts = tokens(cue.text);
  const fragments = (cue.words ?? []).flatMap(({ text, start, end }) => {
    // A single Whisper timestamp may span several short Polish words.
    const group = tokens(text).map((text) => ({ text, start, end }));
    if (group.length > 1 && ms(end) - ms(start) >= group.length) distribute(group, start, end);
    return group;
  });
  // Join partial tokens and punctuation before matching the edited words.
  // Otherwise a split word can inherit only its last syllable's timestamp.
  const original: VideoWord[] = [];
  for (const token of fragments) {
    const previous = original.at(-1);
    if (
      previous &&
      fragments.length > parts.length &&
      (parts[original.length - 1]?.startsWith(previous.text + token.text) ||
        (/^[.,!?…:;]+$/u.test(token.text) && parts[original.length] !== token.text))
    ) {
      previous.text += token.text;
      previous.end = Math.max(previous.end, token.end);
    } else original.push(token);
  }
  return timeWords(original, parts, cue.start, cue.end);
}

export function subtitleLines(cues: VideoCue[], start: number, end: number): SubtitleLine[] {
  const lines: SubtitleLine[] = [];
  let count = 0;
  for (const cue of cues) {
    if (cue.end <= start || cue.start >= end || !cue.text.trim()) continue;
    const group = trimSubtitleLines([{ words: fromCue(cue) }], start, end)[0];
    if (!group) continue;
    count += group.words.length;
    if (count > 3500) throw new RangeError('Shorten the clip to include at most 3,500 subtitle words.');
    lines.push(group);
  }
  resolveOverlaps(lines.flatMap((line) => line.words));
  const phrases: SubtitleLine[] = [];
  for (const line of lines) {
    let phrase: SubtitleWord[] = [];
    let width = 0;
    for (const word of line.words) {
      const previous = phrase.at(-1);
      if (
        previous &&
        (phrase.length === 6 ||
          width + word.text.length > 36 ||
          word.start - previous.end >= 0.55 ||
          /[.!?…]$/u.test(previous.text))
      ) {
        phrases.push({ words: phrase });
        phrase = [];
        width = 0;
      }
      phrase.push(word);
      width += word.text.length + 1;
    }
    phrases.push({ words: phrase });
  }
  if (phrases.length > 1500)
    throw new RangeError('Shorten the clip to include at most 1,500 subtitle lines.');
  return phrases;
}
