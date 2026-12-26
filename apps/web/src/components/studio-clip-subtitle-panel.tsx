import { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Captions, ChevronLeft, ChevronRight, Play, Redo2, Scissors, Trash2, Undo2 } from 'lucide-react';
import { clamp, parseCaptions, type Spec } from '@/lib/studio-clip-farm';
import { parseVideoTime, videoTime, type VideoCue } from '@/lib/studio-video';
import {
  defaultSubtitleStyle,
  retimeText,
  subtitleLines,
  type SubtitleLine,
  type SubtitleStyle,
  type SubtitleTrack,
  type SubtitleTransition,
  type SubtitleWord,
  type WordEffect,
} from '@/lib/studio-clip-subtitles';
import { editWords, inRange, nextGap, timeSelection, wordList } from '@/lib/studio-clip-word-edits';
import { SubtitleStyleControls, transitions } from './studio-clip-subtitle-style';

type Props = {
  spec: Spec;
  cues: VideoCue[];
  time: number;
  locked: boolean;
  jump: (time: number) => void;
  play?: (start: number, end: number) => void;
  lane: HTMLDivElement | null;
  set: (value: SubtitleTrack | undefined) => void;
  copy?: (style: SubtitleStyle) => void;
};

const stamp = (time: number) => videoTime(time, true);
const ms = (time: number) => Math.round(time * 1000) / 1000;
const phrase = (line: SubtitleLine) =>
  line.words
    .map((w) => w.text)
    .join(' ')
    .replace(/\s+([,.!?:;])/g, '$1');
const midpoint = (w: SubtitleWord, clip: Spec) =>
  (Math.max(w.start, clip.start) + Math.min(w.end, clip.end)) / 2;
const effects: Record<WordEffect, string> = {
  plain: 'Still',
  highlight: 'Highlight',
  pop: 'Pop',
  underline: 'Underline',
  hide: 'Hide',
};
function Timing({
  name,
  value,
  playhead,
  commit,
}: {
  name: string;
  value: number;
  playhead: number;
  commit: (value: number) => void;
}) {
  return (
    <div className="cf-sub-clock">
      <label>
        {name}
        <input
          key={value}
          aria-label={name}
          defaultValue={stamp(value)}
          onBlur={(e) => {
            const time = parseVideoTime(e.target.value);
            e.target.value = stamp(value);
            if (time !== value) commit(time);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              e.stopPropagation();
              e.currentTarget.value = stamp(value);
              e.currentTarget.blur();
            }
          }}
        />
      </label>
      <button
        type="button"
        aria-label={'Set ' + name.toLowerCase() + ' at playhead'}
        onClick={() => commit(ms(playhead))}
      >
        At playhead
      </button>
    </div>
  );
}

// Overview lives next to playback. Its selection is shared with the inspector.
function SubtitleLane({
  words,
  spec,
  time,
  start,
  end,
  choose,
  locked,
}: {
  words: ReturnType<typeof wordList>;
  spec: Spec;
  time: number;
  start: number;
  end: number;
  choose: (a: number, b: number) => void;
  locked: boolean;
}) {
  const [drag, mark] = useState<{ a: number; b: number } | null>(null);
  const length = spec.end - spec.start;
  const percent = (at: number) => 100 * clamp((at - spec.start) / length);
  function seconds(e: React.PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return spec.start + clamp((e.clientX - rect.left) / rect.width) * length;
  }
  const blocks = useMemo(
    () =>
      words.map(({ word }, i) => {
        if (word.end <= spec.start || word.start >= spec.end) return null;
        const x = 100 * clamp((word.start - spec.start) / length);
        const width = 100 * clamp((word.end - spec.start) / length) - x;
        return (
          <span
            key={i}
            style={{ left: x + '%', width: width + '%', backgroundColor: word.color }}
            data-hidden={word.effect === 'hide'}
          >
            {word.text}
          </span>
        );
      }),
    [words, spec.start, spec.end, length]
  );
  const left = percent(drag ? Math.min(drag.a, drag.b) : start);
  const right = percent(drag ? Math.max(drag.a, drag.b) : end);
  return (
    <div
      aria-label="Subtitle timeline"
      role="group"
      className="cf-sub-strip"
      title="Click to select a word or drag to select a time range"
      onPointerDown={(e) => {
        if (locked || e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        mark({ a: seconds(e), b: seconds(e) });
      }}
      onPointerMove={(e) => {
        if (drag) mark({ ...drag, b: seconds(e) });
      }}
      onPointerUp={(e) => {
        if (!drag) return;
        const b = seconds(e);
        mark(null);
        if (!locked) choose(Math.min(drag.a, b), Math.max(drag.a, b));
      }}
      onLostPointerCapture={() => mark(null)}
    >
      {blocks}
      <b style={{ left: left + '%', width: right - left + '%' }} />
      <i style={{ left: percent(time) + '%' }} />
    </div>
  );
}

export function SubtitlePanel({ spec, cues, time, locked, jump, play, set, copy, lane }: Props) {
  const track = spec.subtitles;
  const [view, show] = useState<'words' | 'style'>('words');
  const [error, fail] = useState('');
  const [selection, select] = useState<{ anchor: number; last: number } | null>(null);
  const [range, setRange] = useState({ start: spec.start, end: spec.end });
  const [draft, write] = useState('');
  const [file, chooseFile] = useState<File | null>(null);
  const [relative, relativeToClip] = useState(true);
  const add = useRef<HTMLDetailsElement>(null);
  const history = useRef<{ past: (SubtitleTrack | undefined)[]; future: (SubtitleTrack | undefined)[] }>({
    past: [],
    future: [],
  });
  const words = useMemo(() => wordList(track?.lines ?? []), [track?.lines]);
  const visible = useMemo(() => inRange(words, spec.start, spec.end), [words, spec.start, spec.end]);
  const playingIndex = words.findIndex(({ word }) => word.end > time);
  const picked =
    selection &&
    visible &&
    Math.min(selection.anchor, selection.last) >= visible.anchor &&
    Math.max(selection.anchor, selection.last) <= visible.last
      ? selection
      : null;
  const focus =
    picked?.last ??
    (visible ? clamp(playingIndex < 0 ? visible.last : playingIndex, visible.anchor, visible.last) : -1);
  const from = Math.min(picked?.anchor ?? focus, focus),
    to = Math.max(picked?.anchor ?? focus, focus);
  const row = words[focus]?.row,
    line = track?.lines[row];
  const lineStart = focus - (words[focus]?.index ?? 0);
  const first = words[from]?.word,
    last = words[to]?.word;
  const selected = words.slice(from, to + 1).map((w) => w.word);
  const hasTime = first && last;
  const start = first && Math.max(spec.start, first.start),
    end = last && Math.min(spec.end, last.end);
  const rows = visible
    ? (track?.lines ?? []).map((_, i) => i).slice(words[visible.anchor].row, words[visible.last].row + 1)
    : [];
  const commonEffect = selected.every((w) => w.effect === first?.effect) ? (first?.effect ?? '') : 'mixed';
  function commit(next: SubtitleTrack | undefined) {
    if (next && (next.lines.length > 1500 || next.lines.reduce((n, l) => n + l.words.length, 0) > 3500)) {
      fail('Shorten the cut to stay within 1,500 lines and 3,500 words.');
      return;
    }
    history.current.past.push(track);
    if (history.current.past.length > 30) history.current.past.shift();
    history.current.future = [];
    fail('');
    set(next);
  }
  function undo(redo = false) {
    const h = history.current;
    const list = redo ? h.future : h.past;
    if (!list.length) return;
    (redo ? h.past : h.future).push(track);
    select(null);
    fail('');
    set(list.pop());
  }
  function attempt(operation: () => void) {
    fail('');
    try {
      operation();
    } catch (e) {
      fail(e instanceof Error ? e.message : 'Check the subtitle timing.');
    }
  }
  function patch(changes: Partial<SubtitleTrack>) {
    if (track) commit({ ...track, ...changes });
  }
  function selectWord(n: number, extend = false) {
    select({ anchor: extend ? (picked?.anchor ?? focus) : n, last: n });
    jump(midpoint(words[n].word, spec));
    fail('');
  }
  function moveTo(next: SubtitleLine[], at: number) {
    const n = next.slice(0, at).reduce((sum, l) => sum + l.words.length, 0);
    const target = next[at]?.words[0];
    select(target ? { anchor: n, last: n } : null);
    if (target) jump(midpoint(target, spec));
    patch({ lines: next });
  }
  function load(lines: SubtitleLine[]) {
    commit({ ...defaultSubtitleStyle, ...track, enabled: true, lines });
    select(null);
    if (lines[0]) jump(midpoint(lines[0].words[0], spec));
    if (add.current) add.current.open = !lines.length;
  }
  function updateSelected(values: Partial<SubtitleWord>) {
    if (!track || !hasTime) return;
    patch({ lines: editWords(track.lines, from, to, (w) => ({ ...w, ...values })) });
    select({ anchor: from, last: to });
    jump(midpoint(first, spec));
  }
  function retime(a: number, b: number) {
    if (!track || !hasTime) return;
    attempt(() => {
      const lines = timeSelection(track.lines, from, to, spec, { start: a, end: b });
      patch({ lines });
      select({ anchor: from, last: to });
      jump(midpoint(wordList(lines)[from].word, spec));
    });
  }
  function editLine(text: string) {
    if (!line || !track || phrase(line) === text.trim()) return;
    attempt(() => {
      if (!text.trim()) throw Error('Enter text, or use Delete line to remove it.');
      const revised = retimeText(line.words, text, line.words[0].start, line.words.at(-1)!.end);
      const next = track.lines.slice();
      next[row] = { ...line, words: revised };
      moveTo(next, row);
    });
  }
  function addLine() {
    if (!track || !draft.trim()) return;
    attempt(() => {
      const { row: at, start, end } = nextGap(track.lines, spec, time);
      const next = track.lines.slice();
      next.splice(at, 0, { words: retimeText([], draft, start, end) });
      moveTo(next, at);
      write('');
      if (add.current) add.current.open = false;
    });
  }
  const readId = useRef(0);
  async function importFile() {
    if (!file) return;
    const id = ++readId.current;
    if (file.size > 5 * 1024 * 1024) {
      fail('Use a file under 5 MiB.');
      return;
    }
    try {
      const text = await file.text();
      if (id !== readId.current || !add.current) return;
      const offset = relative ? spec.start : 0;
      const imported = parseCaptions(text).map((c) => ({
        ...c,
        start: c.start + offset,
        end: c.end + offset,
      }));
      const lines = subtitleLines(imported, spec.start, spec.end);
      if (!lines.length) throw Error('No lines overlap this cut. Check the file time base.');
      load(lines);
      chooseFile(null);
    } catch (e) {
      fail(e instanceof Error ? e.message : 'Cannot read this file.');
    }
  }
  const toggle = () =>
    attempt(() => {
      if (!track) load(subtitleLines(cues, spec.start, spec.end));
      else {
        patch({ enabled: !track.enabled });
        if (!track.enabled && first) jump(midpoint(first, spec));
      }
    });
  const { lines: _, ...style } = track ?? { ...defaultSubtitleStyle, lines: [] };
  return (
    <fieldset className="cf-sub-grid cf-sub-editor" disabled={locked}>
      {track?.enabled &&
        lane &&
        visible &&
        createPortal(
          <SubtitleLane
            words={words}
            spec={spec}
            time={time}
            start={start}
            end={end}
            locked={locked}
            choose={(a, b) => {
              const found = inRange(words, a, Math.max(a + 0.0001, b));
              if (!found) {
                jump(a);
                select(null);
                return;
              }
              select(found);
              fail('');
              show('words');
              setRange({ start: ms(a), end: ms(b) });
              jump(midpoint(words[found.anchor].word, spec));
            }}
          />,
          lane
        )}
      <div className="cf-row cf-between">
        <label>
          <input type="checkbox" checked={!!track?.enabled} onChange={toggle} />
          Show subtitles in video
        </label>
        <div className="cf-sub-history">
          <button
            aria-label="Undo subtitle edit"
            title="Undo subtitle edit"
            disabled={!history.current.past.length}
            onClick={() => undo()}
          >
            <Undo2 size={15} />
          </button>
          <button
            aria-label="Redo subtitle edit"
            title="Redo subtitle edit"
            disabled={!history.current.future.length}
            onClick={() => undo(true)}
          >
            <Redo2 size={15} />
          </button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      {!track?.enabled ? (
        <div className="cf-sub-off">
          <Captions size={25} />
          <strong>
            {track ? 'Subtitles hidden in MP4' : cues.length ? 'Use the transcript' : 'Add your own words'}
          </strong>
          <p>
            {track
              ? 'Your edits stay in the separate SRT.'
              : cues.length
                ? 'Turn on subtitles to style this clip, time words and include them in the MP4.'
                : 'Turn on subtitles to type lines or load an SRT or WebVTT file.'}
          </p>
        </div>
      ) : (
        <>
          <div className="cf-sub-modes">
            <button onClick={() => show('words')} aria-pressed={view === 'words'}>
              Words &amp; timing
            </button>
            <button
              onClick={() => {
                show('style');
                if (first) jump(midpoint(first, spec));
              }}
              aria-pressed={view === 'style'}
            >
              Style &amp; motion
            </button>
            {line && play && (
              <button
                aria-label="Play line"
                title="Play line"
                onClick={() =>
                  play(Math.max(spec.start, line.words[0].start), Math.min(spec.end, line.words.at(-1)!.end))
                }
              >
                <Play size={15} />
              </button>
            )}
          </div>
          {view === 'style' ? (
            <SubtitleStyleControls style={style} patch={patch} copy={copy} />
          ) : (
            <>
              {line && visible && hasTime && (
                <>
                  <div className="cf-sub-nav">
                    <button
                      aria-label="Previous subtitle line"
                      disabled={row === rows[0]}
                      onClick={() => selectWord(Math.max(visible.anchor, lineStart - 1))}
                    >
                      <ChevronLeft size={16} />
                    </button>
                    <select
                      aria-label="Subtitle line"
                      value={row}
                      onChange={(e) => {
                        const index = words.findIndex(
                          (item, n) => n >= visible.anchor && item.row === +e.target.value
                        );
                        if (index >= 0) selectWord(index);
                      }}
                    >
                      {rows.map((i, n) => (
                        <option key={i} value={i}>
                          {n + 1}/{rows.length} · {stamp(track.lines[i].words[0].start)} ·{' '}
                          {phrase(track.lines[i])}
                        </option>
                      ))}
                    </select>
                    <button
                      aria-label="Next subtitle line"
                      disabled={row === rows.at(-1)}
                      onClick={() => selectWord(lineStart + line.words.length)}
                    >
                      <ChevronRight size={16} />
                    </button>
                  </div>
                  <div className="cf-sub-words" role="group" aria-label="Words in this line">
                    {line.words.map((word, i) => {
                      const n = lineStart + i;
                      if (n < visible.anchor || n > visible.last) return null;
                      return (
                        <button
                          key={n}
                          title={stamp(word.start) + ' – ' + stamp(word.end)}
                          aria-label={'Select word ' + word.text}
                          aria-pressed={n >= from && n <= to}
                          className={word.effect === 'hide' ? 'cf-sub-hidden' : ''}
                          data-active={time >= word.start && time < word.end}
                          onClick={(e) => selectWord(n, e.shiftKey)}
                        >
                          {word.color && <i style={{ backgroundColor: word.color }} />}
                          {word.text}
                        </button>
                      );
                    })}
                  </div>
                  <small>
                    Shift-click words or drag across the subtitle timeline.
                    {cues.some((c) => !c.words?.length) ? ' Untimed lines use estimated word timings.' : ''}
                  </small>
                  <div className="cf-row cf-between">
                    <strong>
                      {to === from ? 'One word' : to - from + 1 + ' words'} ·{' '}
                      {Math.round((end - start) * 1000)} ms
                    </strong>
                    {picked && (
                      <button className="cf-sub-follow" onClick={() => select(null)}>
                        Follow playhead
                      </button>
                    )}
                  </div>
                  <div className="cf-sub-pair">
                    <Timing
                      name="Selection start"
                      value={start}
                      playhead={time}
                      commit={(v) => retime(v, end)}
                    />
                    <Timing
                      name="Selection end"
                      value={end}
                      playhead={time}
                      commit={(v) => retime(start, v)}
                    />
                  </div>
                  <div className="cf-sub-pair">
                    <label>
                      Selected word effect
                      <select
                        value={commonEffect}
                        onChange={(e) =>
                          updateSelected({ effect: (e.target.value || undefined) as WordEffect | undefined })
                        }
                      >
                        <option value="">Use clip effect</option>
                        {commonEffect === 'mixed' && (
                          <option disabled value="mixed">
                            Mixed
                          </option>
                        )}
                        {Object.entries(effects).map(([key, name]) => (
                          <option key={key} value={key}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Word color
                      <div className="cf-sub-color">
                        <input
                          aria-label="Word color"
                          type="color"
                          value={first.color ?? track.color}
                          onChange={(e) => updateSelected({ color: e.target.value })}
                        />
                        <button
                          disabled={!selected.some((w) => w.color)}
                          onClick={() => updateSelected({ color: undefined })}
                        >
                          Auto
                        </button>
                      </div>
                    </label>
                  </div>
                  <details>
                    <summary>Select words by time</summary>
                    <small>Use the recording clock to select words across lines.</small>
                    <div className="cf-sub-pair">
                      <Timing
                        name="From"
                        value={range.start}
                        playhead={time}
                        commit={(v) =>
                          Number.isFinite(v) ? setRange({ ...range, start: v }) : fail('Enter a start time.')
                        }
                      />
                      <Timing
                        name="Until"
                        value={range.end}
                        playhead={time}
                        commit={(v) =>
                          Number.isFinite(v) ? setRange({ ...range, end: v }) : fail('Enter an end time.')
                        }
                      />
                    </div>
                    <button
                      onClick={() => {
                        const found = inRange(
                          words,
                          Math.max(spec.start, range.start),
                          Math.min(spec.end, range.end)
                        );
                        if (!found) {
                          fail('Choose a time range containing words in this cut.');
                          return;
                        }
                        fail('');
                        select(found);
                        jump(midpoint(words[found.anchor].word, spec));
                      }}
                    >
                      Select range
                    </button>
                  </details>
                  <details>
                    <summary>Edit this line</summary>
                    <label>
                      Line text
                      <input
                        aria-label="Line text"
                        key={row + ':' + phrase(line)}
                        defaultValue={phrase(line)}
                        onFocus={() => {
                          if (!picked) select({ anchor: focus, last: focus });
                        }}
                        onBlur={(e) => editLine(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.currentTarget.blur();
                        }}
                      />
                    </label>
                    <div className="cf-row cf-wrap">
                      <button
                        onClick={() => {
                          select({
                            anchor: Math.max(visible.anchor, lineStart),
                            last: Math.min(visible.last, lineStart + line.words.length - 1),
                          });
                        }}
                      >
                        Select line
                      </button>
                      <button
                        disabled={!words[focus].index || track.lines.length >= 1500}
                        onClick={() => {
                          const next = track.lines.slice(),
                            split = words[focus].index;
                          next.splice(
                            row,
                            1,
                            { ...line, words: line.words.slice(0, split) },
                            { ...line, words: line.words.slice(split) }
                          );
                          moveTo(next, row + 1);
                        }}
                      >
                        <Scissors size={14} />
                        Split before word
                      </button>
                      <button
                        disabled={
                          row === rows.at(-1) ||
                          line.words.length + (track.lines[row + 1]?.words.length ?? 0) > 50
                        }
                        onClick={() => {
                          const next = track.lines.slice();
                          next.splice(row, 2, { ...line, words: [...line.words, ...next[row + 1].words] });
                          moveTo(next, row);
                        }}
                      >
                        Join next
                      </button>
                      <button
                        onClick={() => {
                          const next = track.lines.filter((_, i) => i !== row);
                          moveTo(next, Math.min(row, next.length - 1));
                        }}
                      >
                        <Trash2 size={14} />
                        Delete line
                      </button>
                    </div>
                  </details>
                  <label>
                    This line transition
                    <select
                      value={line.transition ?? ''}
                      onChange={(e) => {
                        const transition = (e.target.value || undefined) as SubtitleTransition | undefined;
                        patch({ lines: track.lines.map((l, i) => (i === row ? { ...l, transition } : l)) });
                        jump(midpoint(first, spec));
                      }}
                    >
                      <option value="">Use clip · {transitions[track.transition]}</option>
                      {Object.entries(transitions).map(([key, name]) => (
                        <option key={key} value={key}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              {!visible && (
                <p>No subtitles in this cut. Add a line at the playhead or import a timed file.</p>
              )}
              <details ref={add} open={!visible}>
                <summary>Add or import lines</summary>
                <label>
                  New subtitle text
                  <input
                    value={draft}
                    placeholder="Type a line…"
                    onChange={(e) => write(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') addLine();
                    }}
                  />
                </label>
                <button disabled={!draft.trim()} onClick={addLine}>
                  Add line
                </button>
                <small>Starts at the playhead or the next gap. Adjust the times after adding it.</small>
                <label>
                  SRT or WebVTT
                  <input
                    type="file"
                    aria-label="Subtitle file for this clip"
                    accept=".vtt,.srt"
                    onChange={(e) => {
                      readId.current++;
                      chooseFile(e.target.files?.[0] ?? null);
                    }}
                  />
                </label>
                {file && (
                  <>
                    <label>
                      File time base
                      <select
                        value={relative ? 'clip' : 'stream'}
                        onChange={(e) => relativeToClip(e.target.value === 'clip')}
                      >
                        <option value="clip">Starts at this clip</option>
                        <option value="stream">Starts at recording</option>
                      </select>
                    </label>
                    <button onClick={() => void importFile()}>Replace lines from file</button>
                  </>
                )}
                {!!cues.length && (
                  <button onClick={() => attempt(() => load(subtitleLines(cues, spec.start, spec.end)))}>
                    Restore from transcript
                  </button>
                )}
                <small>
                  Replacing or restoring lines resets word edits in this clip. Undo is available here.
                </small>
              </details>
            </>
          )}
        </>
      )}
    </fieldset>
  );
}
