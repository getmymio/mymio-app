import type { SubtitleLine, SubtitleWord } from './studio-clip-subtitles';
import type { VideoRange } from './studio-video';

export function wordList(lines: SubtitleLine[]) {
  return lines.flatMap((line, row) => line.words.map((word, index) => ({ word, row, index })));
}

export function inRange(words: ReturnType<typeof wordList>, start: number, end: number) {
  const anchor = words.findIndex(({ word }) => word.end > start);
  const last = words.findLastIndex(({ word }) => word.start < end);
  return end > start && anchor >= 0 && anchor <= last ? { anchor, last } : null;
}

export function editWords(
  lines: SubtitleLine[],
  from: number,
  to: number,
  edit: (word: SubtitleWord, index: number) => SubtitleWord
) {
  let cursor = 0;
  return lines.map((line) => {
    const start = cursor;
    cursor += line.words.length;
    if (start > to || cursor <= from) return line;
    return {
      ...line,
      words: line.words.map((word, i) => {
        const n = start + i;
        return n >= from && n <= to ? edit(word, n) : word;
      }),
    };
  });
}

const round = (time: number) => Math.round(time * 1000) / 1000;

// Stretch the selected words together. Shared boundaries move with the adjacent
// word so an editor can move a beat without creating two competing highlights.
export function timeSelection(
  lines: SubtitleLine[],
  from: number,
  to: number,
  clip: VideoRange,
  range: VideoRange
) {
  const list = wordList(lines);
  const { start, end } = range;
  const first = list[from].word.start,
    last = list[to].word.end;
  if (!Number.isFinite(start + end) || start < clip.start - 0.0005 || end > clip.end + 0.0005 || end <= start)
    throw Error('Keep both times inside the cut, with the start before the end.');
  const before = list[from - 1]?.word,
    after = list[to + 1]?.word;
  if ((before && start <= before.start) || (after && end >= after.end))
    throw Error('That would cover another word. Select it too or choose a closer time.');
  const scale = (t: number) => round(start + ((t - first) * (end - start)) / (last - first));
  return editWords(lines, from - 1, to + 1, (word, n) => {
    if (n < from) return word.end > start ? { ...word, end: start } : word;
    if (n > to) return word.start < end ? { ...word, start: end } : word;
    const next = { ...word, start: scale(word.start), end: scale(word.end) };
    if (next.start >= next.end) throw Error('Allow more time for these words.');
    return next;
  });
}

// Insert at the playhead or in the next gap. Never overwrite existing dialogue.
export function nextGap(lines: SubtitleLine[], clip: VideoRange, time: number) {
  let start = Math.max(clip.start, round(time));
  for (let row = 0; row <= lines.length; row++) {
    const line = lines[row];
    const end = Math.min(line?.words[0].start ?? clip.end, clip.end, round(start + 2));
    if (end - start >= 0.12) return { row, start, end };
    if (line) start = Math.max(start, line.words.at(-1)!.end);
  }
  throw Error('No room for another line here. Seek to an earlier gap or shorten a line.');
}
