'use client';
import { useEffect, useRef, useState } from 'react';
import {
  Captions,
  Check,
  ChevronRight,
  Clapperboard,
  Download,
  Film,
  History,
  LoaderCircle,
  Scissors,
  Upload,
  X,
} from 'lucide-react';
import { api, mediaUrl, type Job } from '@/lib/api';
import { validStudioId, videoTime, VIDEO_ACCEPT, type VideoSource, type VideoCue } from '@/lib/studio-video';
import {
  categories,
  sizes,
  labels,
  startConfig,
  parseCaptions,
  initialSpec,
  type Ratio,
  type Layout,
  type Spec,
  type Batch,
  type Candidate,
  type Config,
  type Verdict,
  type Box,
} from '@/lib/studio-clip-farm';
import { loadWorkFile, readWork, saveProblem, storeWorkFile, useWorkSnapshot } from '@/lib/studio-progress';
import { ChatDialog } from './chat-dialog';
import { ClipCut, Presets, Shape } from './studio-clip-cut';
import './studio-clip-farm.css';

const root = '/api/studio/video';
type Props = {
  source: VideoSource | null;
  track: number;
  cues: VideoCue[];
  language?: string | null;
  onOpen: (source: VideoSource) => void;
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
type Preview = { url: string; offset: number; end: number; id: string };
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
  busy,
  onOpen,
  disabled,
  error,
}: {
  busy: (n: number | null) => void;
  disabled: boolean;
  onOpen: Props['onOpen'];
  error: (e: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);
  const [over, hover] = useState(false);
  useEffect(() => () => xhr.current?.abort(), []);
  function upload(file?: File) {
    if (!file || xhr.current || disabled) return;
    if (
      !file.size ||
      file.size > 32 * 1024 ** 3 ||
      !VIDEO_ACCEPT.split(',').some((s) => file.name.toLowerCase().endsWith(s))
    ) {
      error('Choose MP4, MOV, M4V, MKV or WebM, up to 32 GiB.');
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
      else onOpen(value);
    };
    request.send(file);
  }
  return (
    <>
      <input
        ref={picker}
        type="file"
        hidden
        aria-label="Upload stream recording"
        accept={VIDEO_ACCEPT}
        onChange={(e) => {
          upload(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <button
        className={'cf-drop' + (over ? ' dragging' : '')}
        disabled={disabled}
        onDragOver={(e) => {
          e.preventDefault();
          hover(true);
        }}
        onDragLeave={() => hover(false)}
        onDrop={(e) => {
          e.preventDefault();
          hover(false);
          upload(e.dataTransfer.files[0]);
        }}
        onClick={() => picker.current?.click()}
      >
        <Upload size={18} /> {disabled ? 'Importing stream…' : 'Upload stream'}
      </button>
      {disabled && <button onClick={() => xhr.current?.abort()}>Cancel import</button>}
    </>
  );
}

export function StudioClipFarm({ source, track, cues, language, onOpen, onClose, onSetup }: Props) {
  const [tab, go] = useState<Tab>('Scan'),
    [history, setHistory] = useState<ReviewList['history']>([]);
  const [cfg, configure] = useState<Config>(() => startConfig(source?.duration ?? 120, track));
  const [phrases, write] = useState(cfg.triggers.join(', '));
  const [input, read] = useState<'auto' | 'file' | 'editor' | 'saved' | 'signals'>('auto');
  const [subs, add] = useState<Subtitles | null>(null);
  const subtitleRead = useRef(0);
  const [batch, show] = useState<Batch | null>(null),
    [at, pick] = useState(0),
    [draft, edit] = useState<Spec | null>(null);
  const [job, setJob] = useState<Job | null>(null),
    [busy, loading] = useState(''),
    [upload, percent] = useState<number | null>(null);
  const [error, fail] = useState(''),
    [notice, note] = useState(''),
    [setup, requestSetup] = useState(false);
  const [proxy, prepare] = useState<Preview | null>(null);
  const [filter, chooseFilter] = useState<'all' | Verdict>('all'),
    [chronological, sort] = useState(false);
  const inputFile = useRef<HTMLInputElement>(null),
    queue = useRef<HTMLDivElement>(null);
  const phraseField = useRef<HTMLInputElement>(null);
  const clip = batch?.clips[at],
    base = source ? root + '/sources/' + source.id + '/clip-farm' : '';
  const spec = batch && clip ? (draft ?? resolve(clip, batch)) : null,
    dirty = !!draft;
  const active = !!job && pending(job);
  const accepted = batch?.clips.filter((c) => c.status === 'accepted') ?? [],
    remain = batch?.clips.filter((c) => c.status === 'pending').length ?? 0;
  const waiting = accepted.filter((c) => !c.files);
  const path = base + '/' + batch?.id;
  const locked = active || !!busy || upload !== null;
  const update = (v: Partial<Config>) => configure((s) => ({ ...s, ...v }));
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
    chooseFilter('all');
    prepare(null);
    if (!list.batch) return;
    const { clips, settings } = list.batch;
    const idx = id ? clips.findIndex((c) => c.id === id) : next(clips);
    pick(Math.max(0, idx));
    if (batch?.id !== list.batch.id) {
      read(list.batch.cue_count ? 'saved' : settings.transcribe && source?.has_audio ? 'auto' : 'signals');
      configure(settings);
      write(settings.triggers.join(', '));
    }
    go(mode ?? (clips.length ? (idx >= 0 ? 'Review' : 'Exports') : 'Scan'));
    if (!clips.length)
      note('No clips reached your threshold. Try more categories or lower the minimum score.');
  }
  async function historyFor(key?: string) {
    return api<ReviewList>(base + (key ? '?batch=' + key : ''), { cache: 'no-store' });
  }
  useEffect(() => {
    if (!base || !source) return;
    let here = true;
    loading('Opening recording…');
    fail('');
    note('');
    show(null);
    prepare(null);
    setJob(null);
    edit(null);
    go('Scan');
    setHistory([]);
    const initial = startConfig(source.duration, track);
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
        ready(base);
        if (list.last && pending(list.last)) setJob(list.last);
        if (list.last?.status === 'failed') fail(list.last.message);
      })
      .catch((e) => {
        if (here) showError(e);
      })
      .finally(() => {
        if (here) loading('');
      });
    return () => {
      here = false;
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
          prepare({ url: result.preview_url, offset: Number(result.offset), end: spec.end, id: clip.id });
          note('Playing the compatible preview. Export always uses the original.');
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
      const lines = input === 'editor' ? cues : input === 'file' ? subs?.lines : undefined;
      if (!cfg.categories.length) throw Error('Choose at least one type of moment.');
      if (
        cfg.categories.every((k) => k === 'scream' || k === 'laughter') &&
        (!cfg.reactions || !source?.has_audio)
      )
        throw Error(
          'These events need audio. Enable reaction detection under Analysis options or choose a recording with sound.'
        );
      if (cfg.min_seconds < 1 || cfg.max_seconds > 300 || cfg.min_seconds > cfg.max_seconds)
        throw Error('Choose a duration between 1 and 300 seconds, with the minimum first.');
      if (input === 'file' && !subs?.lines.length) throw Error('Choose an SRT or WebVTT file.');
      const triggers = phrases
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (cfg.categories.length === 1 && cfg.categories[0] === 'trigger' && !triggers.length)
        throw Error('Enter at least one phrase to find.');
      if (triggers.length > 60 || triggers.some((t) => t.length > 100))
        throw Error('Use up to 60 phrases, each at most 100 characters.');
      await submit(base, {
        ...cfg,
        triggers,
        transcribe: input === 'auto',
        reuse_captions: input === 'saved' ? batch?.id : undefined,
        captions: lines?.map(({ start, end, text }) => ({ start, end, text })) ?? [],
      });
    });
  }
  async function save(status: Verdict, chosen = clip, cut = spec) {
    if (!batch || !chosen || !cut) throw Error('Select a clip first.');
    const saved = await api<Candidate>(path + '/clips/' + chosen.id, {
      method: 'POST',
      body: JSON.stringify({ status, revision: chosen.revision, spec: cut }),
    });
    show((b) => b && { ...b, clips: b.clips.map((c) => (c.id === saved.id ? saved : c)) });
    if (chosen.id === clip?.id) edit(null);
    return saved;
  }
  function navigate(fn: () => void | Promise<void>) {
    if (!dirty) {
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
  function follow(target?: Box) {
    void action('Preparing tracking…', async () => {
      const saved = await save('pending');
      await submit(path + '/clips/' + saved.id + '/frame', { revision: saved.revision, target });
    });
  }
  function copy() {
    if (!clip || !spec || !batch) return;
    void action('Applying layout to unreviewed clips…', async () => {
      if (dirty) await save('pending');
      for (const c of batch.clips)
        if (c.id !== clip.id && c.status === 'pending') {
          await save('pending', c, { ...resolve(c, batch), panels: spec.panels, format: spec.format });
        }
      note('Layout applied. Each clip keeps its own scene detections and timing.');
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
  const uploadButton = (
    <UploadStream busy={percent} disabled={upload !== null} onOpen={onOpen} error={fail} />
  );
  const summary = !!batch && batch.clips.length > 0;
  const rowFilter = (c: Candidate) => filter === 'all' || c.status === filter;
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
          </div>
        </div>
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
          <div className="cf-processing">
            <LoaderCircle className="spin" size={32} />
            <h3>{job.message}</h3>
            <progress max={100} value={job.progress ?? 0} />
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
            {upload !== null && <progress value={upload} max={100} />}
            {!source ? (
              <div className="cf-start">
                <Film size={42} />
                <h3>From one stream to a shortlist</h3>
                <p>
                  Drop a recording here. Choose the moments to look for, then watch each suggestion and keep
                  your favorites.
                </p>
                {uploadButton}
                <small>MP4, MOV, MKV, M4V or WebM · up to 32 GiB and 4 hours</small>
              </div>
            ) : (
              <fieldset disabled={!!busy} className="cf-content">
                {tab === 'Scan' ? (
                  <>
                    <div className="cf-config cf-scroll">
                      <section>
                        <h3>What should we look for?</h3>
                        <p>Find moments across the entire stream. Pick any combination.</p>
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
                        <div className="cf-row cf-wrap cf-chips">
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
                                    ...(!active && (id === 'scream' || id === 'laughter')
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
                            <select value={input} onChange={(e) => read(e.target.value as typeof input)}>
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
                              onChange={(e) => update({ language: e.target.value })}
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
                            Without captions only changes in picture, audio level and detected reactions are
                            available.
                          </small>
                        )}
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
                      <section>
                        <h3>Clip length and selection</h3>
                        <div className="cf-row cf-numbers">
                          {(['min_seconds', 'max_seconds', 'limit'] as const).map((k, i) => (
                            <label key={k}>
                              {['Min seconds', 'Max seconds', 'Clip limit'][i]}
                              <input
                                type="number"
                                min={1}
                                max={i === 2 ? 60 : 300}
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
                            aria-label="Minimum score"
                            onChange={(e) => update({ threshold: +e.target.value })}
                          />
                        </label>
                        <small>
                          Higher scores favor stronger signals and agreement between captions, sound and
                          picture.
                        </small>
                        <h4>Default framing</h4>
                        <Shape format={cfg.format} set={(format) => update({ format })} />
                        <Presets
                          auto
                          choice={cfg.layout}
                          format={cfg.format}
                          select={(layout) => update({ layout })}
                        />
                        <small>
                          {cfg.layout === 'auto'
                            ? 'For vertical and square clips, add the camera above the action when visible in every scene. Otherwise use a center crop.'
                            : 'You can change the layout of each clip during review.'}
                        </small>
                        <details>
                          <summary>Analysis options</summary>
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
                            Listen for laughter, screams and cheers
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={cfg.detect_regions}
                              onChange={(e) => update({ detect_regions: e.target.checked })}
                            />
                            Detect scenes, cameras, chat and motion
                          </label>
                          <small>
                            Without a local language model, Studio can still use phrases and recorded events.
                            Sound labels need the local sound tools.
                          </small>
                        </details>
                      </section>
                    </div>
                    <div className="cf-footer cf-row cf-between">
                      <div className="cf-row">
                        {uploadButton}
                        <small>Up to 32 GiB · 4 hours</small>
                      </div>
                      <button
                        className="cf-primary"
                        disabled={locked || !cfg.categories.length}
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
                      <div className="cf-row cf-sort">
                        <select
                          aria-label="Filter clips"
                          value={filter}
                          onChange={(e) => {
                            const f = e.target.value as typeof filter;
                            navigate(() => {
                              chooseFilter(f);
                              const i = batch.clips.findIndex((c) => c.status === f);
                              if (i >= 0 && clip.status !== f) pick(i);
                            });
                          }}
                        >
                          {(['all', 'pending', 'accepted', 'rejected'] as const).map((k) => (
                            <option value={k} key={k}>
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
                              <b>{labels[c.category]}</b>
                              <strong>{c.score}</strong>
                            </span>
                            <span className="cf-clamp">{c.title}</span>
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
                          {batch.cue_count} caption lines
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
                      reset={() =>
                        edit(initialSpec(clip, batch.settings, batch.settings.format, batch.settings.layout))
                      }
                      dirty={dirty}
                      locked={locked}
                      save={() => decide('pending')}
                      decide={decide}
                      track={follow}
                      allowCopy={remain > (clip.status === 'pending' ? 1 : 0)}
                      copy={copy}
                      proxy={
                        proxy?.id === clip.id && proxy.offset <= spec.start && proxy.end >= spec.end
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
                      <div className="cf-row cf-between">
                        <div>
                          <h3>
                            {accepted.length} accepted · {batch.clips.length - accepted.length - remain}{' '}
                            rejected
                          </h3>
                          <p>
                            {remain ? 'You still have ' + remain + ' to review. ' : 'Review complete. '}Only
                            accepted clips can be exported.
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
                          <div>
                            <b>{c.title}</b>
                            <small>
                              {videoTime(c.spec!.start, true)} – {videoTime(c.spec!.end, true)} ·{' '}
                              {sizes[c.spec!.format].join(' × ')}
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
