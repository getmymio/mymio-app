import type { SubtitleLine, SubtitleTrack, SubtitleWord } from './studio-clip-subtitles';

type Token = { word: SubtitleWord; text: string; gap: number; width: number };
type Row = { tokens: Token[]; width: number };
type Layout = { key: string; size: number; rows: Row[] };

// Lines are immutable editor snapshots. Only the current line needs measuring on a seek.
const layouts = new WeakMap<SubtitleLine, Layout>();
const faces = {
  sans: 'Arial, sans-serif',
  heavy: '"Arial Black", Arial, sans-serif',
  mono: '"Courier New", monospace',
};
const font = (style: SubtitleTrack, px: number) =>
  `${style.font === 'heavy' ? 900 : 700} ${px}px ${faces[style.font]}`;

function lineAt(lines: SubtitleLine[], time: number) {
  let left = 0,
    right = lines.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (lines[mid].words[0].start <= time) left = mid + 1;
    else right = mid;
  }
  return lines[left - 1];
}

function measure(
  ctx: CanvasRenderingContext2D,
  style: SubtitleTrack,
  line: SubtitleLine,
  words: SubtitleWord[]
) {
  const limit = ctx.canvas.width * 0.88;
  const key = [
    limit,
    style.font,
    style.size,
    style.uppercase,
    style.effect,
    style.effect === 'solo' ? words[0].start : '',
  ].join('/');
  const cached = layouts.get(line);
  if (cached?.key === key) return cached;

  // Keep the complete phrase anchored during reveals. Reserve room for one
  // emphasized word so a pop never pushes the next word onto a different row.
  for (let size = style.size; ; size = Math.max(14, size - 2)) {
    ctx.font = font(style, size);
    const space = ctx.measureText(' ').width;
    const rows: Row[] = [];
    let reserve = 0,
      tooWide = false;
    function append(word: SubtitleWord, text: string) {
      const width = ctx.measureText(text).width;
      const extra = (word.effect ?? style.effect) === 'pop' ? width * 0.15 : 0;
      if (width + extra > limit) {
        if (size > 14) {
          tooWide = true;
          return;
        }
        let part = '';
        for (const letter of text) {
          if (part && ctx.measureText(part + letter).width * (extra ? 1.15 : 1) > limit) {
            append(word, part);
            part = '';
          }
          part += letter;
        }
        if (part && part !== text) append(word, part);
        return;
      }
      let row = rows[rows.length - 1];
      let gap = /^[,.!?:;]/.test(text) ? 0 : space;
      if (!row || row.width + gap + width + Math.max(extra, reserve) > limit) {
        rows.push((row = { tokens: [], width: 0 }));
        gap = reserve = 0;
      }
      row.tokens.push({ word, text, gap, width });
      row.width += gap + width;
      reserve = Math.max(reserve, extra);
    }
    for (const word of words) {
      append(word, style.uppercase ? word.text.toUpperCase() : word.text);
      if (size > 14 && (tooWide || rows.length > 3)) break;
    }
    if (size === 14 || (!tooWide && rows.length <= 3)) {
      const layout = { key, rows, size };
      layouts.set(line, layout);
      return layout;
    }
  }
}

/** Use the source clock for playback, single-frame scrubbing and compatible previews. */
export function paintSubtitles(ctx: CanvasRenderingContext2D, track: SubtitleTrack, time: number): void {
  if (!track.enabled) return;
  const line = lineAt(track.lines, time);
  if (!line) return;
  const words = line.words.filter((word) => word.effect !== 'hide');
  if (!words.length) return;
  const start = words[0].start,
    end = words[words.length - 1].end;
  if (time < start || time >= end) return;
  const active = words.find((word) => time >= word.start && time < word.end);
  const solo = track.effect === 'solo';
  if (solo && !active) return;
  const effect = active?.effect ?? track.effect;
  const transition = line.transition ?? track.transition;
  const duration = Math.min(track.duration / 1000, (end - start) * 0.4);
  const enter = transition === 'cut' ? 1 : Math.min(1, (time - start) / duration);
  const leave = transition === 'cut' ? 1 : Math.min(1, (end - time) / duration);
  const [vertical, horizontal] = track.position.split('-');
  const align = horizontal === 'left' ? 0 : horizontal === 'right' ? 1 : 0.5;
  const anchor = vertical === 'top' ? 0 : vertical === 'bottom' ? 1 : 0.5;
  const { width, height } = ctx.canvas;

  ctx.save();
  const { rows, size } = measure(ctx, track, line, solo && active ? [active] : words);
  const leading = size * 1.2;
  const shift = (1 - enter) * size * 0.6;
  ctx.translate(
    width * (0.06 + align * 0.88) - (transition === 'slide' ? shift : 0),
    height * (0.1 + anchor * 0.8) + (transition === 'rise' ? shift : 0)
  );
  const zoom = transition === 'zoom' ? 0.8 + 0.2 * enter : 1;
  ctx.scale(zoom, zoom);
  ctx.globalAlpha = Math.min(enter, leave);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#000';
  ctx.lineWidth = track.background === 'shadow' ? 4 : 2 * Math.max(2, size * 0.07);
  if (track.background === 'shadow') {
    ctx.shadowColor = '#000';
    ctx.shadowOffsetX = ctx.shadowOffsetY = 3;
  }
  for (const [index, row] of rows.entries()) {
    const pop = effect === 'pop' ? row.tokens.find((t) => t.word === active) : undefined;
    const rowWidth = row.width + (pop ? pop.width * 0.15 : 0);
    let x = -rowWidth * align;
    const y = (index + 0.5 - anchor * rows.length) * leading;
    if (track.background === 'plate' && (track.effect !== 'reveal' || row.tokens[0].word.start <= time)) {
      ctx.fillStyle = 'rgba(0,0,0,0.8)';
      ctx.fillRect(x - 6, y - size / 2 - 6, rowWidth + 12, size + 12);
    }
    for (const token of row.tokens) {
      const { word, text, gap } = token;
      if (track.effect === 'reveal' && word.start > time) break;
      const marked =
        word === active && (effect === 'highlight' || effect === 'underline' || effect === 'pop');
      const scale = token === pop ? 1.15 : 1;
      ctx.font = font(track, size * scale);
      ctx.fillStyle = word.color ?? (marked ? track.accent : track.color);
      x += gap;
      if (track.background !== 'plate') ctx.strokeText(text, x, y);
      ctx.fillText(text, x, y);
      if (word === active && effect === 'underline') {
        ctx.fillRect(x, y + size * 0.45, token.width, Math.max(2, size * 0.06));
      }
      x += token.width * scale;
    }
  }
  ctx.restore();
}
