'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Captions,
  CalendarDays,
  Check,
  ChevronRight,
  Clapperboard,
  Download,
  Film,
  History,
  LoaderCircle,
  Scissors,
  Link2,
  Upload,
  X,
} from 'lucide-react';
import { api, mediaUrl, type Job } from '@/lib/api';
import { validStudioId, videoTime, VIDEO_ACCEPT, type VideoSource, type VideoCue } from '@/lib/studio-video';
import {
  categories,
  sizes,
  labels,
  layout,
  type Tracking,
  startConfig,
  parseCaptions,
  scanCaption,
  initialSpec,
  screenTimes,
  type ScreenSide,
  type Ratio,
  type Layout,
  type Spec,
  type Batch,
  type Candidate,
  type ChatScan,
  type Config,
  type Verdict,
  type Box,
} from '@/lib/studio-clip-farm';
import { subtitleLines, type SubtitleStyle } from '@/lib/studio-clip-subtitles';
import { loadWorkFile, readWork, saveProblem, storeWorkFile, useWorkSnapshot } from '@/lib/studio-progress';
import { ChatDialog } from './chat-dialog';
import { ClipCut, Presets, Shape } from './studio-clip-cut';
import { LayoutLibrary, ScanLayers } from './studio-clip-layout';
import { effectsForOtherClip, styleSummary } from '@/lib/studio-clip-effects';
import { ClipModels } from './studio-clip-models';
import { ReplayPanel, useReplay } from './studio-clip-chat';
import { newScan, scanIssue, TwitchPanel } from './studio-clip-twitch';
import { pendingImport, TwitchImport } from './studio-clip-vod';
import { ClipLibrary, type LibraryStart } from './studio-clip-library';
import { ClipWeek } from './studio-clip-week';
import './studio-clip-farm.css';

const root = '/api/studio/video';
type Props = {
  source: VideoSource | null;
  track: number;
  cues: VideoCue[];
  language?: string | null;
  onOpen: (source: VideoSource, parts?: VideoSource[]) => void;
  onClose: () => void;
  onSetup: () => void;
};
type Tab = 'Scan' | 'Review' | 'Exports';
type Subtitles = { id?: string; name: string; lines: VideoCue[] };
function freshId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}
type ReviewList = {
  batch: Batch | null;
  history: { id: string; count: number; created_at: string }[];
  last: Job | null;
};
type Preview = { url: string; offset: number; end: number; audio_track: number; id: string };
function covers(preview: Preview, spec: Spec) {
  return preview.audio_track === spec.audio_track && preview.offset <= spec.start && preview.end >= spec.end;
}
const pending = (j: Job) => ['running', 'queued'].includes(j.status);
const message = (e: unknown) => (e instanceof Error ? e.message : 'Check the recording and try again.');
const resolve = (clip: Candidate, batch: Batch) =>
  clip.spec ??
  initialSpec(clip, batch.settings, batch.settings.format ?? 'vertical', batch.settings.layout ?? 'auto');
function next(clips: Candidate[], after = -1) {
  for (let i = 1; i <= clips.length; i++) {
    const idx = (after + i) % clips.length;
    if (clips[idx].status === 'pending') return idx;
  }
  return -1;
}
function UploadStream({
  welcome,
  busy,
  onTwitch,
  onLibrary,
  onWeek,
  onOpen,
  disabled,
  error,
}: {
  welcome: boolean;
  onTwitch: () => void;
  onLibrary: () => void;
  onWeek: () => void;
  busy: (n: number | null) => void;
  disabled: boolean;
  onOpen: (source: VideoSource, chat?: File) => void;
  error: (e: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);
  const [over, hover] = useState(false);
  useEffect(() => () => xhr.current?.abort(), []);
  function upload(selection: FileList | null) {
    if (!selection?.length || xhr.current || disabled) return;
    const files = Array.from(selection);
    const recording = (f: File) => VIDEO_ACCEPT.split(',').some((suffix) => f.name.toLowerCase().endsWith(suffix));
    const file = files.find(recording);
    const chat = files.find((f) => /\.chat\.json$/i.test(f.name));
    if (files.length > 1 || chat) {
      if (files.length !== 2 || !file || !chat) {
        error('Choose one recording and its matching .chat.json file, or the recording alone.');
        return;
      }
      const expected = file.name.replace(/\.[^.]+$/, '.chat.json');
      if (expected.toLowerCase() !== chat.name.toLowerCase()) {
        error('The names do not match. Choose ' + expected + ' with ' + file.name + '.');
        return;
      }
      if (!chat.size || chat.size > 16 * 1024 ** 2) {
        error('Choose a non-empty chat file up to 16 MiB, or upload the recording alone.');
        return;
      }
    }
    if (!file || !file.size || file.size > 32 * 1024 ** 3) {
      error('Choose MP4, MOV, M4V, MKV, WebM or TS, up to 32 GiB.');
      return;
    }
    const request = new XMLHttpRequest();
    xhr.current = request;
    error('');
    busy(0);
    request.open('POST', mediaUrl(root + '/clip-recordings?name=' + encodeURIComponent(file.name)));
    request.responseType = 'json';
    request.upload.onprogress = (e) => busy(Math.min(99, Math.round((100 * e.loaded) / file.size)));
    request.onloadend = () => {
      xhr.current = null;
      busy(null);
    };
    request.onerror = () => error('Connection lost. Check that Yap! is running.');
    request.onload = () => {
      const value = request.response;
      if (request.status !== 201 || !value || !validStudioId(value.id))
        error(
          typeof value?.detail === 'string'
            ? value.detail
            : 'Could not import the stream. Reopen Yap! and try again.'
        );
      else onOpen(value, chat);
    };
    request.send(file);
  }
  return (
    <div className={welcome ? 'cf-start'+(over?' dragging':'') : 'cf-row'}
      onDragOver={e=>{e.preventDefault();hover(true)}}
      onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))hover(false)}}
      onDrop={e=>{e.preventDefault();hover(false);upload(e.dataTransfer.files)}}>
      {welcome && <>
        <Film size={32} aria-hidden="true"/>
        <h3>Turn a stream into clips</h3>
        <p>Find highlights in a recording, a YouTube video or a Twitch stream. Import a Twitch clips page to skip straight to Review.</p>
      </>}
      <input
        ref={picker}
        type="file"
        hidden
        aria-label="Upload stream recording"
        multiple
        accept={VIDEO_ACCEPT + ',.json'}
        onChange={(e) => {
          upload(e.target.files);
          e.target.value = '';
        }}
      />
      <div className="cf-row cf-wrap cf-source-actions">
      <button
        className={'cf-drop' + (over ? ' dragging' : '')}
        title="Choose a recording alone or with its matching .chat.json from Clip Farm Helper"
        disabled={disabled}
        onClick={() => picker.current?.click()}
      >
        <Upload size={18} /> {disabled ? 'Importing stream…' : 'Upload stream'}
      </button>
      {disabled && <button onClick={() => xhr.current?.abort()}>Cancel import</button>}
      {!disabled && <button className="cf-vod-button" onClick={onTwitch}><Link2 size={17}/>YouTube or Twitch link</button>}
      {welcome && !disabled && <button onClick={onLibrary}><History size={16}/>Saved clips</button>}
      </div>
      {welcome && !disabled && <button onClick={onWeek}><CalendarDays size={16}/>Prepare my week</button>}
      {welcome && <div className="cf-import-hints">
        <small>MP4, MOV, M4V, MKV, WebM or TS · up to 32 GiB and 4 hours</small>
        <small>Have a .chat.json file? Drop it with your recording to include chat reactions.</small>
      </div>}
    </div>
  );
}

export function StudioClipFarm({ source, track, cues, language, onOpen, onClose, onSetup }: Props) {
  const [importingTwitch, openTwitch] = useState(() => !!pendingImport());
  const [library, showLibrary] = useState<LibraryStart|null>(null);
  const [week, showWeek] = useState(false);
  const [prepareImport, setPrepareImport] = useState(false);
  const [focusExport, setFocusExport] = useState('');
  const [weekNotice, setWeekNotice] = useState('');
  function enterWeek(id='',message='') {
    setWeekNotice(message);
    setFocusExport(id);
    showLibrary(null);
    openTwitch(false);
    showWeek(true);
  }
  const [channel, setChannel] = useState('');
  const [tab, go] = useState<Tab>('Scan'),
    [history, setHistory] = useState<ReviewList['history']>([]);
  const [cfg, configure] = useState<Config>(() => startConfig(source?.duration ?? 120, track));
  const [phrases, write] = useState(cfg.triggers.join(', '));
  const [input, read] = useState<'auto' | 'file' | 'editor' | 'saved' | 'signals'>('auto');
  const [subs, add] = useState<Subtitles | null>(null);
  const subtitleRead = useRef(0);
  const [batch, show] = useState<Batch | null>(null),
    [at, pick] = useState(0),
    [draft, edit] = useState<Spec | null>(null),
    [titleDraft, rename] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null),
    [busy, loading] = useState(''),
    [upload, percent] = useState<number | null>(null);
  const [error, fail] = useState(''),
    [notice, note] = useState(''),
    [setup, requestSetup] = useState(false);
  const [proxy, prepare] = useState<Preview | null>(null);
  const [chatOpen, openChat] = useState(false);
  const chatOnly = cfg.chat_scan?.mode === 'only';
  const scanningChat = tab === 'Scan' && !!cfg.chat_scan;
  const scanFeed = useReplay(source?.id ?? '', scanningChat ? cfg.chat_scan?.version : undefined, scanningChat);
  const pairedChat = useRef<{ source: string; file: File } | null>(null);
  const [chatProblem, reportChatProblem] = useState('');
  const replayFeed = useReplay(chatOpen && tab === 'Scan' ? source?.id ?? '' : '', cfg.chat?.version, chatOpen);
  const issue = cfg.chat_scan ? scanIssue(cfg.chat_scan, scanFeed.data, source?.duration ?? 0) : '';
  const invalidLength = cfg.min_seconds < 1 || cfg.max_seconds > 300 || cfg.min_seconds > cfg.max_seconds;
  const invalidLimit = !Number.isInteger(cfg.limit) || cfg.limit < 1 || cfg.limit > 60;
  const settingsIssue = invalidLength ? 'Use 1–300 seconds, with the minimum first.'
    : source && cfg.min_seconds > source.duration ? 'Choose a minimum shorter than the recording.'
    : invalidLimit ? 'Set the clip limit to a whole number from 1 to 60.' : '';
  const clipSettings = useRef<HTMLElement>(null);
  const scanBlock = issue || settingsIssue || (!cfg.chat_scan && !cfg.categories.length ? 'Choose at least one type of moment.' : '');
  const scanInputs=useRef<HTMLElement>(null);
  const [filter, chooseFilter] = useState<'all' | Verdict>('all'),
    [chronological, sort] = useState(false);
  const inputFile = useRef<HTMLInputElement>(null),
    queue = useRef<HTMLDivElement>(null);
  const phraseField = useRef<HTMLInputElement>(null);
  const clip = batch?.clips[at],
    base = source ? root + '/sources/' + source.id + '/clip-farm' : '';
  const spec = useMemo(() => batch && clip ? (draft ?? resolve(clip, batch)) : null, [batch, clip, draft]);
  const title = titleDraft === null ? clip?.title : titleDraft.trim().replace(/\s+/g, ' ') || clip?.suggested_title || clip?.title;
  const titleDirty = title !== clip?.title;
  const dirty = !!draft || titleDirty;
  const active = !!job && pending(job);
  const accepted = batch?.clips.filter((c) => c.status === 'accepted') ?? [],
    remain = batch?.clips.filter((c) => c.status === 'pending').length ?? 0;
  const waiting = accepted.filter((c) => !c.files);
  const path = base + '/' + batch?.id;
  const locked = active || !!busy || upload !== null;
  const update = (v: Partial<Config>) => {
    if (v.chat_scan?.version) reportChatProblem('');
    configure((s) => ({ ...s, ...v }));
  };
  const previousScan = useRef<ChatScan | null>(null);
  useEffect(() => {
    previousScan.current = null;
    function forget(e:Event) {
      if ((e as CustomEvent<string>).detail !== source?.id) return;
      previousScan.current = null;
      configure(s=>({...s,chat:null,chat_scan:s.chat_scan && {...s.chat_scan,version:'',offset:0}}));
    }
    window.addEventListener('studio-chat-cleared',forget);
    return () => window.removeEventListener('studio-chat-cleared',forget);
  }, [source?.id]);
  function mode(next: ChatScan['mode'] | null) {
    if (cfg.chat_scan) previousScan.current = cfg.chat_scan;
    const restore = next !== 'only' && chatOnly && !cfg.categories.length;
    if (restore && source?.has_audio && input==='signals') read('auto');
    update({
      chat_scan: next ? {...(previousScan.current ?? newScan(next)),mode:next} : null,
      ...(restore && {categories, use_ai:true, reactions:true}),
    });
  }
  const [stopping, cancel] = useState(false);
  const [hydrated, ready] = useState('');
  const key = source?.id + ':farm';
  const snapshot = {
    tab,
    cfg,
    phrases,
    input,
    subtitleId: subs ? (subs.id ?? 'legacy') : null,
    batchId: batch?.id,
    latest: history[0]?.id,
    clipId: clip?.id,
    revision: clip?.revision,
    draft,
    titleDraft,
    filter,
    chronological,
  };
  useWorkSnapshot(hydrated === base && source && !active ? key : null, snapshot);
  const restoredTabs = ['Scan', 'Review', 'Exports'];
  function resume(saved: typeof snapshot | null, list: ReviewList, file: typeof subs) {
    if (
      !saved ||
      saved.batchId !== list.batch?.id ||
      !Array.isArray(saved.cfg?.categories) ||
      !saved.cfg.categories.every((k) => categories.includes(k)) ||
      !Object.hasOwn(sizes, saved.cfg.format) ||
      typeof saved.phrases !== 'string' ||
      !restoredTabs.includes(saved.tab)
    )
      return;
    // The next scan can be partly set up while reviewing a different cut.
    // Only the cut itself depends on the server revision.
    configure(saved.cfg);
    write(saved.phrases);
    if (file?.lines?.length) add(file);
    if (saved.input === 'file' && file?.lines?.length) read('file');
    else if (saved.input === 'editor' && cues.length && track === saved.cfg.audio_track) read('editor');
    else if (saved.input === 'saved' && list.batch?.cue_count) read('saved');
    else if (saved.input === 'auto' || saved.input === 'signals') read(saved.input);
    else {
      read('file');
      note('Choose subtitles again or select a different caption source.');
    }
    if (list.last && pending(list.last)) return;
    const current = list.batch?.clips.find((c) => c.id === saved.clipId);
    if (saved.tab !== 'Scan' && (!current || current.revision !== saved.revision)) return;
    if (current && list.batch) {
      pick(list.batch.clips.indexOf(current));
      sort(saved.chronological);
      if (saved.filter === current.status) chooseFilter(saved.filter);
      if (saved.revision === current.revision && typeof saved.titleDraft === 'string' && saved.titleDraft.length <= 84)
        rename(saved.titleDraft);
      const cut = saved.draft;
      if (
        saved.revision === current.revision &&
        cut &&
        Array.isArray(cut.scenes) &&
        cut.scenes.length &&
        Array.isArray(cut.panels) &&
        cut.panels.length &&
        Object.hasOwn(sizes, cut.format) &&
        cut.panels.every((p) => p && typeof p.source === 'string') &&
        cut.scenes.every((s) => s && s.regions && typeof s.regions === 'object') &&
        cut.start >= 0 &&
        cut.end > cut.start &&
        cut.end <= source!.duration + 0.001
      )
        edit(cut);
    }
    go(saved.tab);
  }
  function showError(reason: unknown) {
    const problem = reason as { code?: string; status?: number };
    requestSetup(problem?.code === 'studio_whisper_setup');
    fail(
      problem?.status === 404
        ? 'Clip Farm could not find this recording or service. Reopen Yap! after updating.'
        : message(reason)
    );
  }
  function openBatch(list: ReviewList, mode?: Tab, id?: string) {
    setHistory(list.history);
    show(list.batch);
    edit(null);
    rename(null);
    chooseFilter('all');
    prepare(null);
    if (!list.batch) return;
    const { clips, settings } = list.batch;
    const idx = id ? clips.findIndex((c) => c.id === id) : next(clips);
    pick(Math.max(0, idx));
    if (batch?.id !== list.batch.id) {
      previousScan.current = null;
      read(settings.transcribe && source?.has_audio ? 'auto' : list.batch.cue_count ? 'saved' : 'signals');
      configure(settings);
      write(settings.triggers.join(', '));
    }
    go(mode ?? (clips.length ? (idx >= 0 ? 'Review' : 'Exports') : 'Scan'));
    if (!clips.length)
      note(settings.chat_scan
        ? 'No clips reached your threshold. Check chat timing, require fewer viewers or lower the score.'
        : 'No clips reached your threshold. Try more categories or lower the minimum score.');
  }
  async function historyFor(key?: string) {
    return api<ReviewList>(base + (key ? '?batch=' + key : ''), { cache: 'no-store' });
  }
  useEffect(() => {
    if (!base || !source) return;
    let here = true;
    const controller = new AbortController();
    const pair = pairedChat.current?.source === source.id ? pairedChat.current : null;
    reportChatProblem('');
    loading('Opening recording…');
    fail('');
    note('');
    show(null);
    prepare(null);
    setJob(null);
    openChat(false);
    edit(null);
    rename(null);
    go('Scan');
    setHistory([]);
    const initial = startConfig(source.duration, track);
    if (validStudioId(source.twitch?.chat_version))
      initial.chat_scan = {...newScan('combined'), version:source.twitch.chat_version};
    if (language && ['pl', 'en', 'fr', 'de', 'it', 'es', 'sv'].includes(language))
      initial.language = language;
    configure(initial);
    write(initial.triggers.join(', '));
    add(null);
    read(source.has_audio ? 'auto' : 'signals');
    ready('');
    const saved = readWork<typeof snapshot | null>(key, null, (v) => !!v && typeof v === 'object');
    historyFor()
      .then(async (latest) => {
        if (!here) return;
        const restoreHistory =
          saved?.batchId &&
          saved.latest === latest.batch?.id &&
          saved.batchId !== latest.batch?.id &&
          latest.history.some((b) => b.id === saved.batchId) &&
          !(latest.last && pending(latest.last));
        const list = restoreHistory ? await historyFor(saved.batchId) : latest;
        // Older snapshots used a single file per recording. New ones identify the
        // exact attachment, even if another tab has since picked a different file.
        const subtitleId = saved?.subtitleId;
        let savedFile: Subtitles | undefined;
        if (subtitleId === 'legacy' || (subtitleId === undefined && saved?.input === 'file')) {
          savedFile = await loadWorkFile<Subtitles>(key + ':captions').catch(() => undefined);
        } else if (validStudioId(subtitleId)) {
          savedFile = await loadWorkFile<Subtitles>(key + ':captions:' + subtitleId).catch(() => undefined);
          if (savedFile?.id !== subtitleId) savedFile = undefined;
        }
        if (!here) return;
        openBatch(list);
        resume(saved, list, savedFile ?? null);
        if (!saved && !list.batch && source.twitch) {
          const { start, end, notice } = source.twitch;
          note(('Twitch VOD · ' + videoTime(start) + ' – ' + videoTime(end) + ' · ' +
            (notice || (source.twitch.chat_version ? 'Chat synced. Choose your highlights.' : 'Recording ready.'))));
        }
        if (pair) {
          loading('Matching Twitch chat to the recording…');
          const scan = newScan('combined');
          try {
            const content = await pair.file.text();
            if (!here) return;
            const replay = await api<NonNullable<typeof scanFeed.data>>(root + '/sources/' + source.id + '/clip-chat', {
              method: 'POST',
              signal: controller.signal,
              body: JSON.stringify({ kind: 'file', platform: 'twitch', twitch_only: true, content, offset: 0 }),
            });
            if (!here) return;
            if (!validStudioId(replay.version) || !replay.entries?.length)
              throw Error('No Twitch messages matched this recording.');
            scanFeed.setData(replay);
            scan.version = replay.version;
          } catch (e) {
            if (!here) return;
            reportChatProblem('Recording saved. ' + message(e) + ' Retry the chat file below or choose Recording only.');
          }
          update({ chat_scan: scan });
        }
        ready(base);
        if (list.last && pending(list.last)) setJob(list.last);
        if (list.last?.status === 'failed') fail(list.last.message);
      })
      .catch((e) => {
        if (here) showError(e);
      })
      .finally(() => {
        if (here) {
          if (pairedChat.current === pair) pairedChat.current = null;
          loading('');
        }
      });
    return () => {
      here = false;
      controller.abort();
      subtitleRead.current++;
    };
  }, [base]);
  useEffect(() => {
    queue.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
  }, [at, filter, tab, chronological]);
  useEffect(() => {
    if (!job) return;
    let here = true,
      timer: number;
    async function poll() {
      try {
        const live = await api<Job>('/api/jobs/' + job!.id, { cache: 'no-store' });
        if (!here) return;
        if (pending(live)) {
          setJob(live);
          timer = window.setTimeout(poll, 1150);
          return;
        }
        const result = live.result;
        if (live.status === 'complete' && typeof result?.preview_url === 'string' && clip && spec) {
          const { preview_url, offset, end, audio_track } = result;
          const preview = typeof offset === 'number' && typeof end === 'number' && typeof audio_track === 'number'
            ? { url: preview_url, offset, end, audio_track, id: clip.id }
            : null;
          if (preview && covers(preview, spec)) {
            prepare(preview);
          } else {
            prepare(null);
            fail('This preview uses a different cut or audio track. Prepare a new preview for this clip.');
          }
          note('');
          go('Review');
        } else {
          const list = await historyFor(typeof result?.batch_id === 'string' ? result.batch_id : undefined);
          if (!here) return;
          const id = typeof result?.clip_id === 'string' ? result.clip_id : undefined;
          const exporting =
            live.status === 'complete' && result?.count != null && list.batch?.id === batch?.id && !id;
          note('');
          openBatch(list, exporting ? 'Exports' : undefined, id);
          if (live.status !== 'complete') fail(live.message);
        }
        cancel(false);
        setJob(null);
      } catch (e) {
        if (!here) return;
        if ((e as { status?: number }).status === 404) {
          setJob(null);
          fail('This task is missing from history. Reopen Clip Farm to recover saved clips.');
          return;
        }
        note('Connection interrupted. Checking the task again…');
        timer = window.setTimeout(poll, 3500);
      }
    }
    void poll();
    return () => {
      here = false;
      window.clearTimeout(timer);
    };
  }, [job?.id, base]);
  async function action<T>(text: string, fn: () => Promise<T>) {
    if (locked) return;
    fail('');
    note('');
    loading(text);
    requestSetup(false);
    try {
      return await fn();
    } catch (e) {
      showError(e);
    } finally {
      loading('');
    }
  }
  async function submit(url: string, data: unknown) {
    const id = freshId();
    const result = await api<Job>(url, {
      method: 'POST',
      headers: { 'X-Mymio-Request-Id': id },
      body: JSON.stringify(data),
    });
    cancel(false);
    setJob({ ...result, status: 'queued' });
  }
  function findPhrase() {
    if (!batch?.cue_count) return;
    read('saved');
    update({
      audio_track: batch.settings.audio_track,
      categories: ['trigger'],
      chat_scan: null,
      threshold: Math.min(95, cfg.threshold),
    });
    note(
      'Enter words from the recording and choose Find clips. This keeps the earlier review and uses the saved captions.'
    );
    requestAnimationFrame(() => {
      phraseField.current?.focus();
      phraseField.current?.select();
    });
  }
  function scan() {
    void action('Starting whole-stream analysis…', async () => {
      const lines = chatOnly ? undefined : input === 'editor' ? cues : input === 'file' ? subs?.lines : undefined;
      if (scanBlock) throw Error(scanBlock);

      if (
        !cfg.chat_scan &&
        cfg.categories.every((k) => k === 'scream' || k === 'laughter' || k === 'happiness') &&
        (!cfg.reactions || !source?.has_audio)
      )
        throw Error(
          'These events need audio. Enable reaction detection under Analysis options or choose a recording with sound.'
        );

      if (!chatOnly && input === 'file' && !subs?.lines.length) throw Error('Choose an SRT or WebVTT file.');
      const triggers = chatOnly ? [] : phrases
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!chatOnly && cfg.categories.length === 1 && cfg.categories[0] === 'trigger' && !triggers.length)
        throw Error('Enter at least one phrase to find.');
      if (triggers.length > 60 || triggers.some((t) => t.length > 100))
        throw Error('Use up to 60 phrases, each at most 100 characters.');
      await submit(base, {
        ...cfg,
        ...(chatOnly && {categories:[],reactions:false,use_ai:false}),
        chat_scan: cfg.chat_scan ? {
          ...cfg.chat_scan,
          phrases: cfg.chat_scan.signals.includes('custom') ? cfg.chat_scan.phrases.map(p=>p.trim()).filter(Boolean) : [],
        } : undefined,
        triggers,
        transcribe: !chatOnly && input === 'auto',
        reuse_captions: !chatOnly && input === 'saved' ? batch?.id : undefined,
        captions: lines?.map(scanCaption) ?? [],
      });
    });
  }
  async function save(status: Verdict, chosen = clip, cut = spec) {
    if (!batch || !chosen || !cut) throw Error('Select a clip first.');
    const renamed = chosen.id === clip?.id && titleDirty;
    // Renaming a saved clip leaves its review decision and rendered files intact.
    const verdict = renamed && !draft && status === 'pending' ? chosen.status : status;
    const saved = await api<Candidate>(path + '/clips/' + chosen.id, {
      method: 'POST',
      body: JSON.stringify({ status: verdict, revision: chosen.revision, spec: cut, title: renamed ? title : undefined }),
    });
    show((b) => b && { ...b, clips: b.clips.map((c) => (c.id === saved.id ? saved : c)) });
    if (chosen.id === clip?.id) {
      edit(null);
      rename(null);
    }
    return saved;
  }
  function navigate(fn: () => void | Promise<void>) {
    if (!dirty) {
      rename(null);
      void fn();
      return;
    }
    void action('Saving the cut…', async () => {
      await save('pending');
      await fn();
    });
  }
  function decide(status: Verdict) {
    void action('Saving decision…', async () => {
      const updated = await save(status);
      if (status === 'pending' || !batch) return;
      const revised = batch.clips.map((c) => (c.id === updated.id ? updated : c));
      const order = revised
        .map((c, i) => ({ c, i }))
        .sort((a, b) => (chronological ? a.c.start - b.c.start : a.i - b.i));
      const rank = next(
        order.map((v) => v.c),
        order.findIndex((v) => v.i === at)
      );
      const n = order[rank]?.i ?? -1;
      if (n < 0) go('Exports');
      else {
        pick(n);
        chooseFilter('all');
      }
    });
  }
  function follow(target?: Box, options?:Tracking) {
    void action('Preparing tracking…', async () => {
      const saved = await save('pending');
      await submit(path + '/clips/' + saved.id + '/frame', { revision: saved.revision, target, ...options });
    });
  }
  function copy() {
    if (!clip || !spec || !batch) return;
    void action('Applying layout to unreviewed clips…', async () => {
      if (dirty) await save('pending');
      for (const c of batch.clips)
        if (c.id !== clip.id && c.status === 'pending') {
          await save('pending', c, { ...resolve(c, batch), panels: spec.panels, format: spec.format, chat:spec.chat });
        }
      note('Layout applied. Each clip keeps its own scene detections and timing.');
    });
  }
  function copyEffects() {
    if (!clip || !batch || !spec?.effects) return;
    const fx=spec.effects;
    void action('Applying effects…',async()=>{
      if(dirty) await save('pending');
      for (const other of batch.clips) {
        if(other.id===clip.id || other.status!=='pending') continue;
        const cut=resolve(other,batch);
        await save('pending',other,{...cut,effects:effectsForOtherClip(fx,cut,other.peak)});
      }
      note('Effects applied. Each clip keeps its own timing, layout and audio.');
    });
  }
  function copySubtitles(style: SubtitleStyle) {
    if (!clip || !spec || !batch) return;
    void action('Applying subtitle style…', async () => {
      const pending = batch.clips.filter(c => c.id !== clip.id && c.status === 'pending');
      // Prepare the whole selection first. Each clip keeps its own words, timings and overrides.
      const cuts = pending.map(c => {
        const cut = resolve(c, batch);
        const lines = cut.subtitles?.lines ?? subtitleLines(batch.cues ?? [], cut.start, cut.end);
        return { c, cut, lines };
      });
      if (dirty) await save('pending');
      let applied = 0;
      for (const {c, cut, lines} of cuts) {
        if (!lines.some(line => line.words.some(w => w.end > cut.start && w.start < cut.end))) continue;
        await save('pending', c, { ...cut, subtitles: { ...style, lines } });
        applied++;
      }
      note('Subtitle style applied to ' + applied + ' other clips.' +
        (pending.length > applied ? ' Skipped ' + (pending.length-applied) + ' without subtitles.' : ''));
    });
  }
  function copyScreen(side: ScreenSide) {
    const screen = spec?.[side];
    if (!clip || !batch || !screen?.enabled) return;
    void action('Copying ' + side + '…', async () => {
      if (dirty) await save('pending');
      for (const other of batch.clips) {
        if (other.id !== clip.id && other.status === 'pending')
          await save('pending', other, { ...resolve(other, batch), [side]: screen });
      }
      note((side === 'intro' ? 'Intro' : 'Outro') + ' copied to the other unreviewed clips.');
    });
  }
  function uploadScreen(file: File, side: ScreenSide) {
    if (!spec?.[side]?.enabled) return;
    void action('Adding ' + side + ' image…', async () => {
      if (file.size > 8 * 1024 ** 2) throw Error('Choose a PNG, JPEG or WebP image up to 8 MiB.');
      const {image} = await api<{image: string}>(base + '/screen-image', {
        method: 'POST', body: file, headers: {'Content-Type': file.type || 'application/octet-stream'},
      });
      edit({ ...spec, [side]: { ...spec[side], image } });
    });
  }
  function render(items: Candidate[]) {
    if (items.length)
      void action('Starting export…', () =>
        submit(path + '/export', { revisions: Object.fromEntries(items.map((c) => [c.id, c.revision])) })
      );
  }
  function close() {
    if (busy || upload !== null) return;
    if (active) onClose();
    else navigate(onClose);
  }
  const captionModes = {
    auto: 'Transcribe the full stream',
    saved: 'Reuse captions from this scan',
    file: 'Upload SRT or WebVTT',
    editor: 'Use timeline captions only',
    signals: 'Picture and sound only',
  };
  const warning = batch?.warnings.join(' ');
  const selectedAudio = tab === 'Scan' ? cfg.audio_track : spec?.audio_track ?? batch?.settings.audio_track;
  const audio = source?.audio_tracks?.find((t) => t.index === selectedAudio);
  const audioInfo = [audio?.codec?.toUpperCase(), audio?.sample_rate ? audio.sample_rate / 1000 + ' kHz' : '']
    .filter(Boolean).join(' ');
  const codecs = [source?.video_codec?.toUpperCase(), audioInfo].filter(Boolean).join(' · ');
  const uploadButton = (
    <UploadStream welcome={!source} busy={percent} disabled={upload !== null} error={fail}
      onTwitch={() => {fail('');setChannel('');setPrepareImport(false);openTwitch(true);}}
      onLibrary={() => showLibrary({})}
      onWeek={() => enterWeek()}
      onOpen={(recording, file) => {
        pairedChat.current = file ? { source: recording.id, file } : null;
        onOpen(recording);
      }} />
  );
  const summary = !!batch && batch.clips.length > 0;
  if (week && !active) return (
    <ChatDialog id="studio-clip-farm" eyebrow="YAP! STUDIO" title="Clip Farm" english onClose={onClose}>
      <div className="cf-app">
        <ClipWeek source={source} freshId={freshId} focusExport={focusExport} initialNotice={weekNotice}
          onLink={()=>{showWeek(false);setChannel('');setPrepareImport(true);openTwitch(true);}}
          onLibrary={()=>{showWeek(false);showLibrary({});}}
          back={(batchId)=>{
            showWeek(false);
            if(batchId && source) void action('Opening saved cuts…',async()=>openBatch(await historyFor(batchId)));
          }}/>
      </div>
    </ChatDialog>
  );
  if (library && !active) return (
    <ChatDialog id="studio-clip-farm" eyebrow="YAP! STUDIO" title="Clip Farm" english onClose={onClose}>
      <div className="cf-app">
        <ClipLibrary start={library} back={()=>showLibrary(null)} addToWeek={enterWeek}
          twitch={login=>{setChannel(login ?? '');setPrepareImport(false);showLibrary(null);openTwitch(true);}}
          open={recording=>{if (source?.id!==recording.id) onOpen(recording);showLibrary(null);}}/>
      </div>
    </ChatDialog>
  );
  if (importingTwitch && !active) return (
    <ChatDialog id="studio-clip-farm" eyebrow="YAP! STUDIO" title="Clip Farm" english onClose={onClose}>
      <div className="cf-app">
        <TwitchImport freshId={freshId} initialChannel={channel} prepare={prepareImport} onPrepared={text=>enterWeek('',text)}
          onSaved={start=>{openTwitch(false);showLibrary(start);}}
          back={()=>prepareImport ? enterWeek() : openTwitch(false)} onOpen={(recording,parts)=>{
          onOpen(recording, parts);
          openTwitch(false);
        }}/>
      </div>
    </ChatDialog>
  );
  const visibleFilter=clip?.status===filter ? filter : 'all';
  const rowFilter = (c: Candidate) => visibleFilter === 'all' || c.status === visibleFilter;
  const list = batch?.clips
    .map((c, i) => ({ c, i }))
    .filter((v) => rowFilter(v.c))
    .sort((a, b) => (chronological ? a.c.start - b.c.start : a.i - b.i));
  return (
    <ChatDialog id="studio-clip-farm" eyebrow="YAP! STUDIO" title="Clip Farm" english onClose={close}>
      <div className="cf-app">
        <div className="cf-toolbar cf-row cf-between">
          <div className="cf-row cf-tabs">
            {(['Scan', 'Review', 'Exports'] as Tab[]).map((name) => (
              <button
                key={name}
                disabled={locked || (!summary && name !== 'Scan')}
                aria-pressed={tab === name}
                onClick={() => navigate(() => go(name))}
              >
                {name}
                {name === 'Review' && summary
                  ? ' · ' + remain + ' left'
                  : name === 'Exports' && summary
                    ? ' · ' + accepted.length
                    : ''}
              </button>
            ))}
          </div>
          {source && <button disabled={locked} onClick={()=>navigate(()=>showLibrary({}))}>
            <History size={15}/>Saved clips
          </button>}
          {source && <button disabled={locked} onClick={()=>navigate(()=>enterWeek())}>
            <CalendarDays size={15}/>Prepare my week
          </button>}
          <div className="cf-row cf-source">
            {history.length > 1 && (
              <>
                <History size={16} />
                <select
                  aria-label="Earlier scans"
                  disabled={locked}
                  value={batch?.id}
                  onChange={(e) => {
                    const key = e.target.value;
                    void action('Opening saved review…', async () => {
                      if (dirty) await save('pending');
                      openBatch(await historyFor(key));
                    });
                  }}
                >
                  {history.map((h) => (
                    <option key={h.id} value={h.id}>
                      {new Date(h.created_at).toLocaleString()} · {h.count} clips
                    </option>
                  ))}
                </select>
              </>
            )}
            {source && (
              <span title={source.name}>
                {source.name} · {videoTime(source.duration)}
              </span>
            )}
            {codecs && <small>{codecs}</small>}
          </div>
        </div>
        {source?.timing_warning && tab !== 'Exports' && (
          <small role="status" className="cf-warn">
            <strong>Audio sync</strong> · {source.timing_warning}
          </small>
        )}
        {error && (
          <div className="cf-error cf-row" role="alert">
            <span>{error}</span>
            {setup && <button onClick={onSetup}>Set up speech analysis</button>}
            <button aria-label="Dismiss error" onClick={() => fail('')}>
              <X size={16} />
            </button>
          </div>
        )}
        {!!notice && <small role="status">{notice}</small>}
        {active && job ? (
          <div className="cf-processing" role="status">
            <LoaderCircle className="spin" size={32} />
            <h3>{job.message}</h3>
            <progress aria-label="Clip processing" max={100} value={job.progress ?? 0} />
            <span>
              {Math.floor(job.progress ?? 0)}%{' '}
              {job.eta_seconds != null ? ' · About ' + videoTime(job.eta_seconds) + ' left' : ''}
            </span>
            <p>
              You can close this panel while Yap! works. Reopen Clip Farm on this recording to check progress.
            </p>
            <button
              disabled={stopping}
              onClick={() => {
                cancel(true);
                void api(root + '/jobs/' + job.id + '/cancel', { method: 'POST' }).catch((e) => {
                  cancel(false);
                  showError(e);
                });
              }}
            >
              {stopping ? 'Stopping…' : 'Stop job'}
            </button>
          </div>
        ) : (
          <>
            {busy && (
              <span className="cf-row" role="status">
                <LoaderCircle size={14} className="spin" />
                {busy}
              </span>
            )}
            {upload !== null && <progress aria-label="Import progress" value={upload} max={100} />}
            {!source ? (
              uploadButton
            ) : (
              <fieldset disabled={!!busy} className="cf-content">
                {tab === 'Scan' ? (
                  <>
                    <div className="cf-config">
                      <section className="cf-scroll" ref={scanInputs} aria-label="Find highlights" tabIndex={-1}>
                        <h3>What should we look for?</h3>
                        <div className="cf-row cf-wrap cf-modes" role="group" aria-label="Find clips using">
                          <button aria-pressed={!cfg.chat_scan} onClick={()=>mode(null)}>Recording only</button>
                          <button aria-pressed={chatOnly} onClick={()=>mode('only')}>Twitch chat only</button>
                          <button aria-pressed={cfg.chat_scan?.mode==='combined'} onClick={()=>mode('combined')}>Recording + Twitch</button>
                        </div>
                        {cfg.chat_scan && !cfg.chat_scan.version && chatProblem && (
                          <div role="alert" className="cf-error">{chatProblem}</div>
                        )}
                        {cfg.chat_scan && <TwitchPanel key={source.id} source={source.id} duration={source.duration} feed={scanFeed}
                          scan={cfg.chat_scan} chat={cfg.chat} update={update} issue={issue}/>}
                        {!chatOnly && <>
                        <div className="cf-row cf-between">
                          <h4>Recording highlights</h4>
                          <small aria-live="polite">{cfg.categories.length} of {categories.length} selected</small>
                        </div>
                        <div className="cf-row cf-groups cf-wrap">
                          <button onClick={() => update({ categories })}>All</button>
                          <button
                            onClick={() =>
                              update({
                                categories: ['clutch', 'ragequit', 'reaction', 'fail', 'jumpscare', 'scream'],
                              })
                            }
                          >
                            Gameplay
                          </button>
                          <button
                            onClick={() =>
                              update({
                                categories: [
                                  'joke',
                                  'fun',
                                  'hot_take',
                                  'story',
                                  'tip',
                                  'trigger',
                                  'wholesome',
                                  'laughter',
                                ],
                              })
                            }
                          >
                            Just chatting
                          </button>
                          {!!batch?.cue_count && <button onClick={findPhrase}>Find by phrase</button>}
                          <button onClick={() => update({ categories: [] })}>Clear</button>
                        </div>
                        <div className="cf-row cf-wrap cf-chips" role="group" aria-label="Highlight categories">
                          {categories.map((id) => {
                            const active = cfg.categories.includes(id);
                            return (
                              <button
                                key={id}
                                aria-pressed={active}
                                onClick={() =>
                                  update({
                                    categories: active
                                      ? cfg.categories.filter((k) => k !== id)
                                      : [...cfg.categories, id],
                                    ...(!active && (id === 'scream' || id === 'laughter' || id === 'happiness')
                                      ? { reactions: true }
                                      : {}),
                                  })
                                }
                              >
                                {active && <Check size={13} />}
                                {labels[id]}
                              </button>
                            );
                          })}
                        </div>
                        {cfg.categories.includes('trigger') && (
                          <label>
                            Trigger phrases · separate with commas
                            <input
                              ref={phraseField}
                              aria-label="Trigger phrases"
                              placeholder="Hey chat, listen"
                              value={phrases}
                              onChange={(e) => write(e.target.value)}
                            />
                          </label>
                        )}
                        <div className="cf-row cf-caption">
                          <label>
                            Captions
                            <select aria-label="Captions" value={input} onChange={(e) => read(e.target.value as typeof input)}>
                              {(Object.keys(captionModes) as (keyof typeof captionModes)[]).map((k) => (
                                <option
                                  key={k}
                                  value={k}
                                  disabled={
                                    (k === 'saved' &&
                                      (!batch?.cue_count ||
                                        cfg.audio_track !== batch.settings.audio_track)) ||
                                    (k === 'editor' && (!cues.length || cfg.audio_track !== track)) ||
                                    (k === 'auto' && !source.has_audio)
                                  }
                                >
                                  {captionModes[k]}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            Speech language
                            <select
                              value={cfg.language}
                              onChange={(e) => {
                                update({ language: e.target.value });
                                if (input === 'saved' && source.has_audio) read('auto');
                              }}
                            >
                              {Object.entries({
                                auto: 'Auto detect',
                                en: 'English',
                                pl: 'Polish',
                                de: 'German',
                                fr: 'French',
                                es: 'Spanish',
                                it: 'Italian',
                                sv: 'Swedish',
                              }).map(([k, n]) => (
                                <option key={k} value={k}>
                                  {n}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        {input === 'saved' && source.has_audio && (
                          <button onClick={() => read('auto')}>Transcribe again · use current speech model</button>
                        )}
                        {source.has_audio && <ClipModels language={cfg.language} transcribe={input==='auto'} reactions={cfg.reactions}/>}
                        {input === 'file' && (
                          <>
                            <input
                              ref={inputFile}
                              hidden
                              type="file"
                              aria-label="Timed subtitle file"
                              accept=".srt,.vtt"
                              onChange={async (e) => {
                                const file = e.target.files?.[0];
                                e.target.value = '';
                                if (!file) return;
                                const request = ++subtitleRead.current;
                                add(null);
                                try {
                                  if (file.size > 5 * 1024 * 1024)
                                    throw Error('Choose subtitles under 5 MiB.');
                                  const lines = parseCaptions(await file.text());
                                  if (request !== subtitleRead.current) return;
                                  const loaded = { id: freshId(), name: file.name, lines };
                                  add(loaded);
                                  void storeWorkFile(key + ':captions:' + loaded.id, loaded).catch(() =>
                                    saveProblem('Reattach your subtitle file when you reopen this scan.')
                                  );
                                  fail('');
                                } catch (e) {
                                  if (request === subtitleRead.current) showError(e);
                                }
                              }}
                            />
                            <button onClick={() => inputFile.current?.click()}>
                              <Captions size={15} />
                              {subs
                                ? subs.name + ' · ' + subs.lines.length + ' lines'
                                : 'Choose subtitle file'}
                            </button>
                          </>
                        )}
                        {input === 'editor' && (
                          <small>
                            Only the {cues.length} lines already in your timeline will be analyzed.
                          </small>
                        )}
                        {input === 'signals' && (
                          <small>
                            {cfg.chat_scan ? 'Twitch chat and recording signals are available without captions.'
                              : 'Without captions only changes in picture, audio level and detected reactions are available.'}
                          </small>
                        )}
                        </>}
                        {(source.audio_tracks?.length ?? 0) > 1 && (
                          <label>
                            Stream audio
                            <select
                              value={cfg.audio_track}
                              onChange={(e) => {
                                update({ audio_track: +e.target.value });
                                if (input === 'editor' || input === 'saved') read('auto');
                              }}
                            >
                              {source.audio_tracks?.map((t) => (
                                <option key={t.index} value={t.index}>
                                  Track {t.index + 1} {t.title}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                      </section>
                      <section className="cf-scroll" ref={clipSettings} aria-label="Clip settings">
                        <h3>Clip length and selection</h3>
                        <div className="cf-row cf-numbers">
                          {(['min_seconds', 'max_seconds', 'limit'] as const).map((k, i) => (
                            <label key={k}>
                              {['Min seconds', 'Max seconds', 'Clip limit'][i]}
                              <input
                                type="number"
                                min={1}
                                max={i === 2 ? 60 : 300}
                                aria-invalid={i === 2 ? invalidLimit : invalidLength || (i === 0 && cfg.min_seconds > source.duration)}
                                value={cfg[k] || ''}
                                onChange={(e) => update({ [k]: +e.target.value })}
                              />
                            </label>
                          ))}
                        </div>
                        <label>
                          <span className="cf-row cf-between">
                            Minimum score <b>{cfg.threshold} / 100</b>
                          </span>
                          <input
                            type="range"
                            min="0"
                            max="100"
                            value={cfg.threshold}
                            aria-valuetext={cfg.threshold + ' out of 100'}
                            aria-label="Minimum score"
                            onChange={(e) => update({ threshold: +e.target.value })}
                          />
                        </label>
                        <div className="cf-score-options" role="group" aria-label="Score presets">
                          {([[50, 'More clips'], [65, 'Balanced'], [80, 'Top moments']] as const).map(([value, label]) =>
                            <button key={value} aria-pressed={cfg.threshold === value} onClick={() => update({threshold: value})}>
                              {label} · {value}
                            </button>
                          )}
                        </div>
                        <small>
                          {cfg.chat_scan ? 'Raise the score for bigger bursts of chat activity. Lower it for quieter streams.'
                            : 'Raise the score to favor moments where captions, sound and picture agree.'}
                        </small>
                        <h4>Default framing</h4>
                        <Shape format={cfg.format} set={(format) => update({ format })} />
                        <Presets
                          auto
                          choice={cfg.custom_panels?.length ? '' : cfg.layout}
                          format={cfg.format}
                          select={(layout) => update({ layout, custom_panels:undefined })}
                        />
                        <ScanLayers format={cfg.format} panels={cfg.custom_panels ?? layout(cfg.layout==='auto'?'center':cfg.layout,cfg.format)}
                          replay={!!cfg.chat} commit={custom_panels=>update({custom_panels,layout:'center'})}/>
                        <LayoutLibrary save={cfg.custom_panels?.length?{format:cfg.format,panels:cfg.custom_panels}:undefined}
                          apply={item=>update({format:item.format,layout:'center',custom_panels:item.panels})}/>
                        <small>
                          {cfg.layout === 'auto'
                            ? 'For vertical and square clips, add the camera above the action when visible in every scene. Otherwise use a center crop.'
                            : 'You can change the layout of each clip during review.'}
                        </small>
                        <details open={chatOpen} onToggle={e=>openChat(e.currentTarget.open)}>
                          <summary>Chat replay{cfg.chat ? ' · On' : ' · Optional'}</summary>
                          {chatOpen && <ReplayPanel key={source.id} source={source.id} value={cfg.chat} feed={replayFeed}
                            panel={cfg.custom_panels?.some(p=>p.source==='chat')??['read','side','trio','interview'].includes(cfg.layout)} set={chat=>update({
                              chat, ...(chat && cfg.chat_scan?.version===chat.version && {chat_scan:{...cfg.chat_scan,offset:chat.offset}}),
                            })}/>}
                        </details>
                        <details>
                          <summary>Analysis options</summary>
                          {!chatOnly && <>
                          <label>
                            <input
                              type="checkbox"
                              checked={cfg.use_ai && input !== 'signals'}
                              disabled={input === 'signals'}
                              onChange={(e) => update({ use_ai: e.target.checked })}
                            />
                            Let local AI choose moments and boundaries
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={cfg.reactions && source.has_audio}
                              disabled={!source.has_audio}
                              onChange={(e) => update({ reactions: e.target.checked })}
                            />
                            Detect voice emotions, laughter, screams and cheers
                          </label>
                          </>}
                          <label>
                            <input
                              type="checkbox"
                              checked={cfg.detect_regions}
                              onChange={(e) => update({ detect_regions: e.target.checked })}
                            />
                            Detect scenes, cameras, chat and motion
                          </label>
                          {!chatOnly && <small>
                            Without a local language model, Studio can still use phrases and recorded events.
                            Sound labels need the local sound tools.
                          </small>}
                        </details>
                      </section>
                    </div>
                    <div className="cf-footer cf-row cf-between">
                      <div className="cf-row">
                        {uploadButton}
                        {!scanBlock && <small>Up to 32 GiB · 4 hours</small>}
                      </div>
                      {scanBlock ? <button className="cf-block-reason" onClick={()=>{
                        if (!issue && settingsIssue) {
                          clipSettings.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus();
                          return;
                        }
                        const area=scanInputs.current;
                        if(!area) return;
                        area.scrollTop=0;
                        area.focus({preventScroll:true});
                      }}>Check {issue?'Twitch chat':settingsIssue?'clip settings':'highlights'} · {scanBlock}</button> :
                        <small>{cfg.min_seconds}–{cfg.max_seconds}s · Up to {cfg.limit} clips · {sizes[cfg.format].join(' × ')}</small>}
                      <button
                        className="cf-primary"
                        disabled={locked || !!scanBlock}
                        onClick={scan}
                      >
                        <Scissors size={16} />
                        Find clips
                      </button>
                    </div>
                    {batch && !summary && warning && <small>{warning}</small>}
                  </>
                ) : tab === 'Review' && batch && clip && spec ? (
                  <div className="cf-review">
                    <section className="cf-rail">
                      <div className="cf-review-count">
                        <div className="cf-row cf-between">
                          <b>{batch.clips.length - remain} of {batch.clips.length} reviewed</b>
                          <small>{accepted.length} accepted</small>
                        </div>
                        <progress aria-label="Review progress" value={batch.clips.length - remain} max={batch.clips.length}/>
                      </div>
                      <div className="cf-row cf-sort">
                        <select
                          aria-label="Filter clips"
                          value={visibleFilter}
                          onChange={(e) => {
                            const f = e.target.value as typeof filter;
                            navigate(() => {
                              chooseFilter(f);
                              const i = batch.clips.findIndex((c) => (c===clip && draft?'pending':c.status) === f);
                              if (i >= 0 && (draft?'pending':clip.status) !== f) pick(i);
                            });
                          }}
                        >
                          {(['all', 'pending', 'accepted', 'rejected'] as const).map((k) => (
                            <option value={k} key={k} disabled={k!=='all' && !batch.clips.some(c=>c.status===k)}>
                              {k === 'all'
                                ? 'All clips'
                                : k === 'pending'
                                  ? 'Unreviewed'
                                  : k === 'accepted'
                                    ? 'Accepted'
                                    : 'Rejected'}
                            </option>
                          ))}
                        </select>
                        <select
                          aria-label="Sort clips"
                          value={chronological ? 'time' : 'score'}
                          onChange={(e) => sort(e.target.value === 'time')}
                        >
                          <option value="score">Score</option>
                          <option value="time">Time</option>
                        </select>
                      </div>
                      <div ref={queue} className="cf-scroll cf-list">
                        {list?.map(({ c, i }) => (
                          <button
                            key={c.id}
                            aria-current={clip.id === c.id}
                            onClick={() => navigate(() => pick(i))}
                          >
                            <span className="cf-row cf-between">
                              <b>{c.category==='twitch' ? 'Twitch clip' : c.category==='chat' ? 'Twitch chat' : labels[c.category]}</b>
                              {c.category!=='twitch' && <strong title="Highlight score out of 100">{c.score}</strong>}
                            </span>
                            <span className="cf-clamp">{c === clip ? title : c.title}</span>
                            <small className={'cf-row ' + c.status}>
                              {videoTime(c.spec?.start ?? c.start)} ·{' '}
                              {c.status === 'accepted' ? (
                                <>
                                  <Check size={13} /> Accepted
                                </>
                              ) : c.status === 'rejected' ? (
                                <>
                                  <X size={13} /> Rejected
                                </>
                              ) : (
                                'Unreviewed'
                              )}
                            </small>
                          </button>
                        ))}
                        {!list?.length && <small>No clips in this group.</small>}
                      </div>
                      <details className={warning ? 'cf-warn' : ''}>
                        <summary>
                          {warning ? 'Scan warnings · ' : ''}
                          {batch.settings.chat_scan && <>{batch.chat_peak_count ?? 0} chat {batch.chat_peak_count===1?'peak':'peaks'}{batch.cue_count ? ' · ' : ''}</>}
                          {(!batch.settings.chat_scan || !!batch.cue_count) && <>{batch.cue_count} caption {batch.cue_count === 1 ? 'line' : 'lines'}</>}
                        </summary>
                        <small>
                          {batch.methods.join(' · ')}{' '}
                          {batch.total_windows
                            ? ' · AI reviewed ' +
                              batch.ai_windows +
                              ' of ' +
                              batch.total_windows +
                              ' sections'
                            : ''}
                          {batch.cached_windows ? ' · ' + batch.cached_windows + ' cached' : ''}
                        </small>
                        {warning && <p>{warning}</p>}
                      </details>
                    </section>
                    <ClipCut
                      key={batch.id + ':' + clip.id}
                      source={source}
                      clip={clip}
                      data={batch}
                      spec={spec}
                      change={edit}
                      reset={() => edit({
                        ...initialSpec(clip, batch.settings, batch.settings.format, batch.settings.layout),
                        chat: spec.chat,
                        audio_track: spec.audio_track,
                        audio: spec.audio,
                        effects: spec.effects,
                        subtitles: spec.subtitles,
                        intro: spec.intro,
                        outro: spec.outro,
                      })}
                      dirty={dirty}
                      currentTitle={title ?? clip.title}
                      titleDraft={titleDraft}
                      rename={rename}
                      titleOnly={titleDirty && !draft}
                      locked={locked}
                      save={() => decide('pending')}
                      decide={decide}
                      track={follow}
                      allowCopy={remain > (clip.status === 'pending' ? 1 : 0)}
                      copy={copy}
                      copyEffects={copyEffects}
                      copySubtitles={copySubtitles}
                      copyScreen={copyScreen}
                      uploadScreen={uploadScreen}
                      proxy={
                        proxy?.id === clip.id && covers(proxy, spec)
                          ? proxy
                          : undefined
                      }
                      makeProxy={() => {
                        void action('Preparing preview…', async () => {
                          if (dirty) await save('pending');
                          await submit(root + '/sources/' + source.id + '/clip-preview', {
                            start: spec.start,
                            end: spec.end,
                            audio_track: spec.audio_track,
                          });
                        });
                      }}
                    />
                  </div>
                ) : (
                  batch && (
                    <div className="cf-results cf-scroll">
                      <div className="cf-row cf-between cf-result-header">
                        <div>
                          <h3>
                            {accepted.length} accepted · {batch.clips.length - accepted.length - remain}{' '}
                            rejected
                          </h3>
                          <p>
                            {accepted.length ? (accepted.length-waiting.length)+' ready to download · '+waiting.length+' waiting for export' : 'Accept a clip in Review to export it here.'}
                            {remain ? ' · ' + remain + ' left to review' : ''}
                          </p>
                        </div>
                        {!!remain && (
                          <button
                            onClick={() => {
                              chooseFilter('all');
                              pick(next(batch.clips));
                              go('Review');
                            }}
                          >
                            Continue review
                            <ChevronRight size={14} />
                          </button>
                        )}
                        {!!waiting.length && (
                          <button className="cf-primary" onClick={() => render(waiting)}>
                            <Clapperboard size={16} />
                            Export {waiting.length} {waiting.length === 1 ? 'clip' : 'clips'}
                          </button>
                        )}
                      </div>
                      {!accepted.length && (
                        <button
                          onClick={() => {
                            chooseFilter('all');
                            go('Review');
                          }}
                        >
                          Review decisions
                        </button>
                      )}
                      {accepted.map((c) => (
                        <div key={c.id} className="cf-row cf-export-item">
                          <span className={'cf-export-state'+(c.files?' ready':'')}>{c.files?'Ready':'Waiting'}</span>
                          <div>
                            <b>{c.title}</b>
                            <small>
                              {videoTime(c.spec!.start, true)} – {videoTime(c.spec!.end, true)} ·{' '}
                              {sizes[c.spec!.format].join(' × ')}
                              {c.spec!.intro?.enabled && ' · Intro'}
                              {c.spec!.outro?.enabled && ' · Outro'}
                              {' · ' + screenTimes(c.spec!).total + 's total'}
                              {styleSummary(c.spec!).map(item=><span key={item}> · {item}</span>)}
                              {c.spec!.subtitles?.enabled && c.spec!.subtitles.lines.some(l =>
                                l.words.some(w => w.effect !== 'hide' && w.start < c.spec!.end && w.end > c.spec!.start)
                              ) ? ' · Subtitles in video' : ''}
                            </small>
                          </div>
                          <button
                            onClick={() => {
                              pick(batch.clips.indexOf(c));
                              chooseFilter('all');
                              go('Review');
                            }}
                          >
                            Review
                          </button>
                          {c.files ? (
                            <>
                              {c.files.srt && (
                                <a href={mediaUrl(path + '/files/' + c.id + '/srt')} download>
                                  SRT
                                </a>
                              )}
                              <a
                                className="cf-primary"
                                href={mediaUrl(path + '/files/' + c.id + '/mp4')}
                                download
                              >
                                <Download size={15} />
                                MP4
                              </a>
                            </>
                          ) : (
                            <button onClick={() => render([c])}>Export this clip</button>
                          )}
                        </div>
                      ))}
                    </div>
                  )
                )}
              </fieldset>
            )}
          </>
        )}
      </div>
    </ChatDialog>
  );
}
