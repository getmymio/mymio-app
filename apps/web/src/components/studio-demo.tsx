'use client';

import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Clapperboard,
  Download,
  EyeOff,
  Film,
  ImagePlus,
  LoaderCircle,
  Mic,
  Monitor,
  Pause,
  Play,
  Save,
  Scan,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { api, mediaUrl } from '@/lib/api';
import {
  clamp,
  demoScript,
  demoSrt,
  demoChapters,
  draftDb,
  namedDemos,
  localPresentation,
  DEFAULT_SCREEN_ZOOM,
  MAX_STEPS,
  MAX_TIME,
  newDemo,
  reorder,
  sceneAt,
  scenesFor,
  type Box,
  type Demo,
  type SavedDemo,
  type Point,
  type Step,
} from '@/lib/studio-demo';
import { decodeStyle, demoStyle, demoVtt, encodeStyle, releaseNotes } from '@/lib/studio-demo-delivery';
import { demoSize, palettes, protectedPicture } from '@/lib/studio-demo-paint';
import {
  captureStill,
  findSteps,
  frameAt,
  readScreenshot,
  watchScreens,
  type DemoStill,
} from '@/lib/studio-demo-input';
import { timelineItems, reconcileScenes, type TimelineItem } from '@/lib/studio-scene-bridge';
import { StudioScenePlan, type Walkthrough } from './studio-scene-plan';
import { DemoConflict, DemoSession } from '@/lib/studio-demo-session';
import { StudioScenes, joins, type SceneOptions } from './studio-scenes';
import {
  PreviewFrames,
  RenderFrames,
  movingStep,
  sceneSound,
  type Selection,
} from '@/lib/studio-scene-media';
import { SceneRuntime } from '@/lib/studio-scene-runtime';
import { renderDemo } from '@/lib/studio-demo-export';
import { videoTime, type VideoCue, type VideoRange, type VideoSource } from '@/lib/studio-video';
import { ChatDialog } from './chat-dialog';
import type { StudioNarrationVideo } from './studio-narration-handoff';
import { MousePanel, type MouseTool } from './studio-demo-mouse';
import {
  defaultMouse,
  gesturePreview,
  mouseFor,
  mouseTime,
  mouseUnavailable,
  recordMousePath,
  splitMouse,
  type MouseStyle,
} from '@/lib/studio-demo-mouse';
import { hasClickAudio, previewClickAudio } from '@/lib/studio-demo-click-audio';
import './studio-demo.css';

type Props = {
  mixRequired?: boolean;
  finalEdit?: import('@/lib/studio-video').VideoResult | null;
  cuts?: import('@/lib/studio-video').VideoCut[];
  source: VideoSource | null;
  range: VideoRange;
  position: number;
  cues: VideoCue[];
  language?: string | null;
  onImport: (file: File) => Promise<boolean>;
  onNarrate?: (video: StudioNarrationVideo) => void;
  onClose: () => void;
};
type Copy = Pick<Demo, 'title' | 'subtitle' | 'closing'>;
const panels = ['Screens', 'Scenes', 'Mouse', 'Story', 'Design', 'Export'] as const;
type Panel = (typeof panels)[number];
type DemoEdit = SavedDemo & {
  settings?: {
    panel: Panel;
    time: number;
    hd: boolean;
    version: string;
    brief: string;
    locale: string;
    copy: Copy | null;
    notes: { original: string; text: string } | null;
    walkthrough: Walkthrough | null;
    sceneOptions: SceneOptions;
  };
  render?: File | null;
  dubId?: string;
};
const label = (e: unknown) =>
  e instanceof Error ? e.message : 'Studio could not finish that step. Try again.';
const clock = (t: number) =>
  Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0') + '.' + (Math.floor(t * 10) % 10);
function useURL(blob: Blob | null) {
  const [value, setValue] = useState('');
  useEffect(() => {
    if (!blob) {
      setValue('');
      return;
    }
    const url = URL.createObjectURL(blob);
    setValue(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return value;
}

function Shot({ step, bitmap }: { step: Step; bitmap: ImageBitmap }) {
  const thumb = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = thumb.current?.getContext('2d');
    if (!c) return;
    c.drawImage(protectedPicture(bitmap, step, step.time ?? 0), 0, 0, 144, 81);
    c.fillStyle = '#10141c';
    for (const r of step.hidden) c.fillRect(144 * r.x - 1, 81 * r.y - 1, 144 * r.w + 2, 81 * r.h + 2);
  }, [step, bitmap]);
  return <canvas width="144" height="81" ref={thumb} />;
}

export function StudioDemo({
  source,
  cuts,
  mixRequired,
  finalEdit,
  position,
  range,
  cues,
  language,
  onImport,
  onNarrate,
  onClose,
}: Props) {
  const [demo, setDemo] = useState<Demo>(() => ({
    ...newDemo(),
    still: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  }));
  const [panel, setPanel] = useState<Panel>('Screens');
  const reviewPlayer = useRef<HTMLVideoElement>(null);
  const [notes, setNotes] = useState<{ original: string; text: string } | null>(null);
  const originalNotes = useMemo(() => releaseNotes(demo), [demo]);
  const notesChanged = notes !== null && notes.original !== originalNotes;
  const notesText = notes?.text ?? originalNotes;
  const [time, setTime] = useState(0),
    [play, setPlay] = useState(false);
  const [tool, setTool] = useState<
    'focus' | 'hide' | 'startFocus' | 'endFocus' | 'plane' | 'correct' | MouseTool | null
  >(null);
  const [audio, setAudio] = useState<File | null>(null),
    [volume, setVolume] = useState(0.75);
  const [dub, setDub] = useState<{ source: File; id: string } | null>(null);
  const [hd, setHd] = useState(false),
    [file, setFile] = useState<File | null>(null);
  const [sharing, setSharing] = useState(false),
    [busy, setBusy] = useState(''),
    [progress, setProgress] = useState<number | null>(null);
  const [message, setMessage] = useState(''),
    [error, setError] = useState('');
  const [saved, setSaved] = useState<boolean | null>(null),
    [dirty, setDirty] = useState(false);
  const [recoverable, setRecoverable] = useState(false);
  const [walkthrough, setWalkthrough] = useState<Walkthrough | null>(null);
  const [sceneOptions, setSceneOptions] = useState<SceneOptions>({ query: '', preset: 'walk' });
  const [omitted, omit] = useState<File | null>(null);
  const [planKey, resetPlan] = useState(0);
  const dbSession = useRef<DemoSession<DemoEdit> | null>(null);
  const [opening, setOpening] = useState(true);
  const [auto, setAuto] = useState(true);
  const [savedAt, setSavedAt] = useState<number>();
  const [writing, setWriting] = useState(false);
  const [problem, setProblem] = useState('');
  const latest = useRef<Promise<boolean> | null>(null);
  const [storageFailed, setStorageFailed] = useState(false);
  const [version, setVersion] = useState(''),
    [versions, setVersions] = useState<string[]>([]);
  const [brief, setBrief] = useState(''),
    [copy, setCopy] = useState<Copy | null>(null);
  const [locale, setLocale] = useState(language || 'auto');
  const undo = useRef<Demo[]>([]),
    redo = useRef<Demo[]>([]);
  const [history, historyVersion] = useState(0);
  const videoPick = useRef<HTMLInputElement>(null);
  const latestFrame = useRef<null | (() => Promise<void>)>(null),
    painting = useRef(false);
  const preview = useRef<PreviewFrames | null>(null),
    runtime = useRef<SceneRuntime | null>(null);
  const [refresh, refreshFrame] = useState(0);
  const input = useRef<HTMLInputElement>(null),
    monitor = useRef<HTMLCanvasElement>(null);
  const capture = useRef<HTMLVideoElement>(null),
    song = useRef<HTMLAudioElement>(null);
  const stream = useRef<MediaStream | null>(null),
    work = useRef<AbortController | null>(null);
  const finish = useRef<AbortController | null>(null);
  const [watching, setWatching] = useState<number | null>(null);
  const bitmaps = useRef(new Map<Blob, ImageBitmap>()),
    rect = useRef<Box | undefined>(undefined);
  const inspector = useRef<HTMLDivElement>(null);
  useEffect(() => {
    inspector.current?.scrollTo(0, 0);
  }, [panel]);
  const stroke = useRef<{ id: number; start: number; points: (Point & { t: number })[] } | null>(null);
  const traceLine = useRef<SVGPolylineElement>(null);
  const anchor = useRef<Point | null>(null);
  useEffect(() => {
    stroke.current = null;
    traceLine.current?.removeAttribute('points');
  }, [tool]);
  const [rubber, setRubber] = useState<Box | null>(null);
  const soundtrack = useURL(audio),
    result = useURL(file);
  const scenes = useMemo(() => scenesFor(demo), [demo]);
  const total = scenes[scenes.length - 1]?.end ?? 0;
  const scene = sceneAt(scenes, time);
  const index = scene?.index ?? -1,
    step = demo.steps[index];
  const remaining = MAX_STEPS - demo.steps.length;
  const { w, h } = demoSize(demo);
  const name = (demo.product.trim() || 'product-demo').replace(/[^\p{L}\d _.\-]/gu, '-');
  const chapters = useURL(
    useMemo(() => new Blob([demoChapters(demo)], { type: 'text/plain;charset=utf-8' }), [demo])
  );
  const srt = useMemo(() => demoSrt(demo), [demo]);
  const captions = useURL(
    useMemo(() => (srt ? new Blob([srt], { type: 'text/plain;charset=utf-8' }) : null), [srt])
  );
  function saveFile(blob: Blob, suffix: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name + suffix;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  function saveFrame() {
    const player = reviewPlayer.current;
    if (!player || player.readyState < 2 || player.seeking) {
      setError('Play the finished video and pause on the frame to save.');
      return;
    }
    player.pause();
    const canvas = document.createElement('canvas');
    canvas.width = player.videoWidth;
    canvas.height = player.videoHeight;
    const context = canvas.getContext('2d');
    if (!context) return setError('The frame could not be saved on this computer.');
    context.drawImage(player, 0, 0);
    const at = Math.round(player.currentTime * 1000);
    canvas.toBlob((blob) => {
      if (blob) saveFile(blob, '-' + at + 'ms.png');
      else setError('Try pausing the video and saving this frame again.');
    }, 'image/png');
  }
  function stopShare() {
    finish.current?.abort();
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    if (capture.current) capture.current.srcObject = null;
    setSharing(false);
  }
  function snapshot(): DemoEdit {
    return {
      demo,
      audio,
      volume,
      settings: { panel, time, hd, version, brief, locale, copy, notes, walkthrough, sceneOptions },
    };
  }
  function restore(data: DemoEdit, key?: string) {
    const prefs = data.settings;
    stopShare();
    undo.current = [];
    redo.current = [];
    setPlay(false);
    setTool(null);
    setDemo(data.demo);
    setAudio(data.audio);
    setVolume(data.volume);
    setFile(data.render ?? null);
    setDub(data.render && data.dubId ? { source: data.render, id: data.dubId } : null);
    setNotes(prefs?.notes ?? null);
    setVersion(key?.startsWith('version:') ? key.slice(8) : (prefs?.version ?? ''));
    setCopy(prefs?.copy ?? null);
    setBrief(prefs?.brief ?? '');
    setLocale(prefs?.locale || language || 'auto');
    setHd(!!prefs?.hd);
    setWalkthrough(prefs?.walkthrough ?? null);
    setSceneOptions(prefs?.sceneOptions ?? { query: '', preset: 'walk' });
    omit(null);
    resetPlan((n) => n + 1);
    setPanel(prefs && panels.includes(prefs.panel) && data.demo.steps.length ? prefs.panel : 'Screens');
    setTime(clamp(prefs?.time || 0, 0, scenesFor(data.demo).at(-1)?.end ?? 0));
    setDirty(false);
  }
  useEffect(() => {
    let alive = true;
    const cancel = new AbortController();
    const restoreSession = async () => {
      let local: DemoSession<DemoEdit> | undefined;
      try {
        const db = await draftDb();
        if (!alive) {
          db.close();
          return;
        }
        local = new DemoSession<DemoEdit>(db, source?.id);
        dbSession.current = local;
        const data = await local.read();
        if (!alive || !data) return;
        await prepare(data.edit.demo.steps, cancel.signal, data.edit.demo.logo);
        if (!alive) return;
        restore(data.edit);
        setSavedAt(data.at);
        setMessage('Restored your last edit on this device.');
      } catch {
        if (!alive) return;
        setAuto(false);
        if (local) setProblem('The last edit could not be opened. Check the saved versions in Screens.');
        else setStorageFailed(true);
      } finally {
        if (alive) setOpening(false);
      }
    };
    void restoreSession();
    const session = new SceneRuntime();
    runtime.current = session;
    preview.current = new PreviewFrames(() => {
      if (alive) refreshFrame((n) => n + 1);
    }, setError);
    localPresentation('read', undefined, 'recovery')
      .then((x) => {
        if (alive) setRecoverable(!!x);
      })
      .catch(() => {});
    namedDemos()
      .then((names) => {
        if (alive) setVersions(names);
      })
      .catch(() => {});
    localPresentation('read')
      .then((d) => {
        if (alive) setSaved(!!d);
      })
      .catch(() => {
        if (alive) setStorageFailed(true);
      });
    return () => {
      alive = false;
      cancel.abort();
      dbSession.current?.close();
      dbSession.current = null;
      latestFrame.current = null;
      runtime.current?.dispose();
      preview.current?.close();
      work.current?.abort();
      stream.current?.getTracks().forEach((track) => track.stop());
      const retire = bitmaps.current;
      // A hot refresh can remount the effects while preserving the edit.
      queueMicrotask(() => {
        if (runtime.current === session) {
          for (const b of retire.values()) b.close();
          retire.clear();
        }
      });
    };
  }, []);
  // Save edits as they happen. During playback checkpoint the cursor every two
  // seconds, then persist the exact time on pause. Never resume playback on load.
  const cursor = play ? Math.floor(time / 2) * 2 : time;
  useEffect(() => {
    const local = dbSession.current;
    if (!auto || opening || !local) return;
    const content = snapshot();
    const edit =
      file && file !== omitted
        ? { ...content, render: file, dubId: dub?.source === file ? dub?.id : undefined }
        : content;
    const keep = demo.steps.length || dirty || audio || brief || walkthrough || notes || version;
    if (!keep && !latest.current) return;
    setWriting(true);
    const task: Promise<boolean> = local
      .save(edit)
      .catch((error) => {
        if (!file || edit === content || latest.current !== task || error instanceof DemoConflict)
          throw error;
        // An export may be too large. Preserve the editable presentation first.
        if (dbSession.current === local) omit(file);
        return local.save(content);
      })
      .then((at) => {
        if (latest.current === task && dbSession.current === local) {
          setSavedAt(at);
          setWriting(false);
          setProblem('');
        }
        return true;
      })
      .catch((error) => {
        if (latest.current === task && dbSession.current === local) {
          setWriting(false);
          setAuto(false);
          setProblem(
            error instanceof DemoConflict
              ? error.message
              : 'Autosave paused. Check free browser storage and save a named version.'
          );
        }
        return false;
      });
    latest.current = task;
  }, [
    opening,
    auto,
    demo,
    volume,
    audio,
    brief,
    walkthrough,
    notes,
    locale,
    copy,
    version,
    panel,
    hd,
    file,
    dub,
    cursor,
    sceneOptions,
  ]);
  const atRisk = !auto && (dirty || !!brief || !!notes || !!walkthrough || !!file);
  useEffect(() => {
    if (!writing && !atRisk && !busy) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [atRisk, busy, writing]);
  useEffect(() => {
    for (const [blob, b] of bitmaps.current) {
      if (demo.logo !== blob && !demo.steps.some((s) => s.image === blob || s.inset?.image === blob)) {
        bitmaps.current.delete(blob);
        b.close();
      }
    }
  }, [demo.steps, demo.logo]);
  useEffect(() => {
    const c = monitor.current?.getContext('2d');
    if (!c || !step) {
      preview.current?.close();
      return;
    }
    latestFrame.current = async () => {
      const frames = preview.current?.at(demo, scenes, bitmaps.current, time, play);
      if (!frames) return;
      rect.current = await runtime.current?.paint(c, demo, scenes, frames, time, !!tool);
    };
    async function pump() {
      if (painting.current) return;
      painting.current = true;
      try {
        while (latestFrame.current) {
          const frame = latestFrame.current;
          latestFrame.current = null;
          await frame();
        }
      } catch (e) {
        setError(label(e));
        setPlay(false);
      } finally {
        painting.current = false;
      }
    }
    void pump();
  }, [demo, scenes, time, step, tool, play, refresh]);
  useEffect(() => {
    if (song.current) song.current.volume = volume;
  }, [volume, soundtrack]);
  const mouseUntil = useRef<number | null>(null);
  const startAt = useRef(0);
  useEffect(() => {
    if (!play) return;
    const from = startAt.current;
    const until = mouseUntil.current ?? total;
    const stopClicks = previewClickAudio(demo, from, until);
    const track = song.current;
    if (track && (!Number.isFinite(track.duration) || from < track.duration)) {
      track.currentTime = from;
      void track.play().catch((e) => {
        if (e.name !== 'AbortError') setError('This audio file could not play. Try an MP3 or WAV.');
      });
    }
    const base = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const t = from + (now - base) / 1000;
      setTime(Math.min(until, t));
      if (t >= until) {
        setPlay(false);
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      track?.pause();
      stopClicks();
    };
  }, [play, total, demo]);

  function seek(t: number) {
    setPlay(false);
    setTool(null);
    setRubber(null);
    anchor.current = null;
    setTime(clamp(t, 0, total));
  }
  useEffect(() => {
    const clip = step?.clip;
    if (!clip || clip.offset === step.time || busy || play || work.current) return;
    const action = new AbortController();
    const delay = setTimeout(async () => {
      try {
        const poster = await movingStep(
          { ...clip, start: clip.offset, end: Math.min(clip.offset + step.seconds, clip.duration) },
          action.signal
        );
        await prepare([poster], action.signal);
        if (!action.signal.aborted)
          setDemo((d) => ({
            ...d,
            steps: d.steps.map((s) => (s === step ? { ...s, image: poster.image, time: clip.offset } : s)),
          }));
      } catch (e) {
        if (!action.signal.aborted) setError(label(e));
      }
    }, 250);
    return () => {
      clearTimeout(delay);
      action.abort();
    };
  }, [step, busy, play]);
  function toggle() {
    if (play) {
      setPlay(false);
      return;
    }
    mouseUntil.current = null;
    startAt.current = time >= total - 0.05 ? 0 : time;
    setTool(null);
    setPlay(true);
  }
  function selectStep(i: number, d = demo) {
    const s = scenesFor(d).find((a) => a.kind === 'step' && a.index === i);
    setTime(s ? (s.start + s.end) / 2 : 0);
    setPlay(false);
    setTool(null);
    setRubber(null);
    anchor.current = null;
  }
  function invalidate() {
    setDub(null);
    setDirty(true);
    setFile(null);
    setMessage('');
    setError('');
    setPlay(false);
    setCopy(null);
  }
  function update(patch: Partial<Demo>, selected?: number) {
    const next = { ...demo, ...patch };
    invalidate();
    undo.current = [...undo.current.slice(-29), demo];
    redo.current = [];
    setDemo(next);
    if (selected !== undefined) selectStep(selected, next);
    else {
      const list = scenesFor(next);
      const same = list.find((s) => s.kind === scene?.kind && s.index === index);
      setTime(same ? clamp(same.start + time - scene.start, same.start, same.end - 0.01) : 0);
    }
  }
  function changeStep(patch: Partial<Step>) {
    update({ steps: demo.steps.map((s, i) => (i === index ? { ...s, ...patch } : s)) });
    setPlay(false);
    setTool(null);
  }
  function restoreHistory(back: boolean) {
    const list = back ? undo : redo,
      other = back ? redo : undo;
    const next = list.current.at(-1);
    if (!next) return;
    void run('Opening edit', async (signal) => {
      await prepare(next.steps, signal, next.logo);
      list.current.pop();
      other.current.push(demo);
      invalidate();
      setDemo(next);
      selectStep(Math.max(0, Math.min(index, next.steps.length - 1)), next);
      historyVersion(history + 1);
      if (!next.steps.length) setPanel('Screens');
    });
  }
  function switchPanel(p: Panel) {
    seek(time);
    setPanel(p);
    if (p !== 'Screens') stopShare();
    if (p === 'Mouse' && scene?.kind === 'step') {
      const mouse = mouseFor(step);
      setTime(scene.start + mouseTime(mouse ?? defaultMouse, scene.end - scene.start));
    }
    if ((p === 'Screens' || p === 'Scenes' || p === 'Mouse') && scene?.kind !== 'step' && hasSteps)
      selectStep(0);
  }
  async function run(title: string, fn: (signal: AbortSignal) => Promise<void>) {
    if (work.current) return;
    const action = new AbortController();
    work.current = action;
    setBusy(title);
    setMessage('');
    setError('');
    seek(time);
    try {
      await fn(action.signal);
    } catch (e) {
      if (!action.signal.aborted) setError(label(e));
    } finally {
      work.current = null;
      setBusy('');
      setProgress(null);
    }
  }
  async function prepare(steps: Step[], signal: AbortSignal, logo?: Blob) {
    const loaded = new Map<Blob, ImageBitmap>();
    try {
      for (const blob of [...steps.flatMap((s) => [s.image, s.inset?.image]), logo]) {
        if (blob && !bitmaps.current.has(blob) && !loaded.has(blob))
          loaded.set(blob, await createImageBitmap(blob));
        signal.throwIfAborted();
      }
      for (const [blob, b] of loaded) bitmaps.current.set(blob, b);
    } catch (e) {
      loaded.forEach((b) => b.close());
      throw e;
    }
  }
  async function append(items: DemoStill[], signal: AbortSignal) {
    if (!items.length) throw Error('No usable screens were found. Choose a frame or add a screenshot.');
    if (items.length > remaining)
      throw Error('A presentation holds 24 screens. Add fewer images or remove a step first.');
    const additions = items.map((s) => {
      const at = s.time;
      const match = at === undefined ? null : cues.find((c) => c.start <= at && c.end > at);
      const title = match && match.text.length <= 140 ? match.text : '';
      return {
        ...s,
        id: crypto.randomUUID(),
        title,
        seconds: 4,
        hidden: [],
        zoom: s.focus ? 1.55 : DEFAULT_SCREEN_ZOOM,
        marker: true,
      };
    });
    await prepare(additions, signal);
    signal.throwIfAborted();
    update({ steps: [...demo.steps, ...additions] }, demo.steps.length);
    setMessage(
      additions.length === 1
        ? 'Screen added.'
        : 'Added ' + additions.length + ' screens. Select a thumbnail to edit it.'
    );
    if (additions.length === remaining) stopShare();
  }
  const connected =
    !!source &&
    !!demo.steps.length &&
    demo.steps.every((s) => s.occurrence?.source === source.id) &&
    new Set(demo.steps.map((s) => s.occurrence?.key)).size === demo.steps.length;
  function importTimeline(refresh = false) {
    if (!source || !cuts?.length || (mixRequired && !finalEdit)) return;
    const items = timelineItems(source, cuts, finalEdit);
    if (!refresh) {
      addClips(items);
      return;
    }
    const reuse = reconcileScenes(demo.steps, items);
    const reset = demo.steps.filter((s) => !reuse.includes(s));
    if (reset.some((s) => s.locked || s.hidden.length || s.follow === 'privacy')) {
      setError(
        'This update would replace a pinned or covered scene. Save a separate version and add the new timeline in an empty edit.'
      );
      return;
    }
    if (
      !confirm(
        'Follow the edit order and reuse ' +
          reuse.filter(Boolean).length +
          ' scenes? ' +
          reset.length +
          ' old scenes will be replaced or removed. Undo is available.'
      )
    )
      return;
    addClips(items, reuse);
  }
  function addClips(
    items: (Selection & { focus?: Point; hidden?: Box[]; occurrence?: TimelineItem['occurrence'] })[],
    reuse?: (Step | null)[]
  ) {
    if (!items.length) return;
    void run('Preparing video scenes', async (signal) => {
      if (items.length > (reuse ? MAX_STEPS : remaining))
        throw Error('This timeline needs more scene slots. Use a shorter sequence or the finished video.');
      const additions: Step[] = [];
      for (const [i, item] of items.entries()) {
        const kept = reuse?.[i];
        if (kept) {
          additions.push(kept);
          continue;
        }
        const next = await movingStep(item, signal);
        if (item.occurrence) next.occurrence = item.occurrence;
        if (item.focus) {
          next.focus = item.focus;
          next.marker = true;
        }
        if (item.hidden?.length) next.hidden = item.hidden;
        additions.push(next);
        setProgress(additions.length / items.length);
      }
      if (
        additions.reduce(
          (n, s) => s.seconds + n,
          reuse ? total - demo.steps.reduce((n, s) => n + s.seconds, 0) : total
        ) >
        MAX_TIME + 0.01
      )
        throw Error(
          'Choose a shorter range. This presentation has ' +
            Math.max(0, MAX_TIME - total).toFixed(1) +
            ' seconds left.'
        );
      await prepare(additions, signal);
      signal.throwIfAborted();
      stopShare();
      update({ steps: reuse ? additions : [...demo.steps, ...additions] }, reuse ? 0 : demo.steps.length);
      setPanel('Scenes');
      setMessage('Video added. Adjust the view or open Screens to trim and mix.');
    });
  }
  function readFiles(files: File[]) {
    if (!files.length) return;
    if (files.some((f) => f.type.startsWith('video/')) && !files.every((f) => f.type.startsWith('video/'))) {
      void run('Adding scenes', async (signal) => {
        if (files.length > remaining) throw Error('Add fewer scenes. Each presentation holds up to 24.');
        const additions: Step[] = [];
        for (const f of files) {
          signal.throwIfAborted();
          if (f.type.startsWith('video/'))
            additions.push(await movingStep({ asset: f, start: 0, name: f.name }, signal));
          else
            additions.push({
              ...(await readScreenshot(f)),
              id: crypto.randomUUID(),
              seconds: 4,
              hidden: [],
              zoom: DEFAULT_SCREEN_ZOOM,
              marker: true,
            });
        }
        if (total + additions.reduce((n, s) => n + s.seconds, 0) > MAX_TIME + 0.01)
          throw Error('Choose a shorter set of clips. The presentation limit is two minutes.');
        await prepare(additions, signal);
        signal.throwIfAborted();
        stopShare();
        update({ steps: [...demo.steps, ...additions] }, demo.steps.length);
        setPanel('Scenes');
      });
      return;
    }
    if (files.every((f) => f.type.startsWith('video/'))) {
      addClips(files.map((asset) => ({ asset, name: asset.name, start: 0 })));
      return;
    }
    void run('Preparing screens', async (signal) => {
      if (files.length > remaining) throw Error('Choose up to ' + remaining + ' more screenshots.');
      const list: DemoStill[] = [];
      for (const file of files) {
        list.push(await readScreenshot(file));
        signal.throwIfAborted();
      }
      await append(list, signal);
    });
  }
  async function share(signal: AbortSignal) {
    if (!navigator.mediaDevices?.getDisplayMedia)
      throw Error('Tab capture needs a secure browser window. Open Studio on localhost or use screenshots.');
    const selected = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }).catch(() => {
      throw Error('Sharing did not start. Choose a tab or window, or add screenshots instead.');
    });
    if (signal.aborted || !capture.current) {
      selected.getTracks().forEach((t) => t.stop());
      return;
    }
    stream.current = selected;
    selected.getVideoTracks()[0].addEventListener('ended', stopShare, { once: true });
    capture.current.srcObject = selected;
    try {
      await capture.current.play();
      setSharing(true);
    } catch {
      stopShare();
      throw Error('The shared tab could not be displayed. Try another window.');
    }
  }
  function watch() {
    void run('Watching for screen changes', async (signal) => {
      const done = new AbortController();
      finish.current = done;
      setWatching(0);
      try {
        const screens = await watchScreens(capture.current!, remaining, done.signal, signal, setWatching);
        signal.throwIfAborted();
        await append(screens, signal);
      } finally {
        finish.current = null;
        setWatching(null);
        stopShare();
      }
    });
  }

  function atPointer(e: PointerEvent<HTMLCanvasElement>): Point | null {
    const r = rect.current;
    if (!r) return null;
    const b = e.currentTarget.getBoundingClientRect();
    const x = (((e.clientX - b.left) * w) / b.width - r.x) / r.w;
    const y = (((e.clientY - b.top) * h) / b.height - r.y) / r.h;
    if (!anchor.current && (x < 0 || y < 0 || x > 1 || y > 1)) return null;
    return { x: clamp(x), y: clamp(y) };
  }
  const mouseDestinations = demo.steps.filter(
    (s, i) => i !== index && !s.locked && !mouseUnavailable(s) && (mouseFor(s) || s.focus)
  );
  const prior = index > 0 ? demo.steps[index - 1] : undefined;
  const pointerStyle = step && mouseFor(step);
  function setMouse(mouse?: MouseStyle) {
    // Turning on a pointer shouldn't also introduce a second, persistent halo.
    changeStep({
      mouse,
      pointer: false,
      ...(!pointerStyle && mouse && step.emphasis === undefined ? { marker: false } : {}),
    });
    if (mouse) setTime(scene.start + mouseTime(mouse, scene.end - scene.start));
  }
  function copyMouse() {
    if (!pointerStyle) return;
    const { cursor, movement, size, feedback, sound, volume, stay, aside } = pointerStyle;
    const steps = demo.steps.map((s) => {
      if (!mouseDestinations.includes(s)) return s;
      const before = mouseFor(s) ?? defaultMouse;
      const mouse = {
        ...before,
        cursor: before.action === 'hover' && cursor === 'none' ? before.cursor : cursor,
        size,
        feedback,
        sound,
        volume,
        stay,
        aside,
        movement:
          before.path || (before.action === 'drag' && movement === 'still') ? before.movement : movement,
      };
      return {
        ...s,
        mouse,
        pointer: false,
        ...(!mouseFor(s) && s.emphasis === undefined ? { marker: false } : {}),
      };
    });
    update({ steps });
    setTool(null);
    setMessage('Pointer style applied. Pinned scenes and scenes without a target stayed unchanged.');
  }
  function tracePointer(e: PointerEvent<HTMLCanvasElement>, done: boolean) {
    const data = stroke.current;
    const r = rect.current;
    if (tool !== 'mouseRecord' || !r || !data || data.id !== e.pointerId) return;
    const p = atPointer(e);
    if (!p) return;
    const t = Math.max(0.001, (e.timeStamp - data.start) / 1000);
    const last = data.points[data.points.length - 1];
    if (!done && (t - last.t < 0.016 || data.points.length >= 500)) return;
    data.points.push({ ...p, t });
    if (!done) {
      traceLine.current?.setAttribute(
        'points',
        data.points.map((q) => r.x + q.x * r.w + ',' + (r.y + q.y * r.h)).join(' ')
      );
      return;
    }
    stroke.current = null;
    anchor.current = null;
    traceLine.current?.removeAttribute('points');
    const recording = recordMousePath(data.points);
    if (!recording || !data.points.some((q) => Math.hypot(p.x - q.x, p.y - q.y) > 0.008)) {
      setMessage('Hold down and move from a starting point to the control, then release.');
      return;
    }
    setMouse({ ...defaultMouse, ...pointerStyle, ...recording, movement: 'natural' });
    setMessage('Path saved. Preview the gesture to check the timing.');
  }
  function mark(e: PointerEvent<HTMLCanvasElement>, done: boolean) {
    const a = anchor.current,
      p = atPointer(e),
      r = rect.current;
    if (!a || !p || !r) return;
    const box = {
      x: Math.min(p.x, a.x),
      y: Math.min(p.y, a.y),
      w: Math.abs(p.x - a.x),
      h: Math.abs(p.y - a.y),
    };
    if (!done) {
      setRubber({
        x: (r.x + r.w * box.x) / w,
        y: (r.y + r.h * box.y) / h,
        w: (r.w * box.w) / w,
        h: (r.h * box.h) / h,
      });
      return;
    }
    anchor.current = null;
    setRubber(null);
    if (box.w * r.w < 4 || box.h * r.h < 4) {
      setMessage('Drag a box over the information to hide.');
      return;
    }
    if (tool === 'plane') changeStep({ layout: 'planar', plane: { area: box } });
    else changeStep({ hidden: [...step.hidden, box] });
  }
  function divide() {
    const cut = Math.round((time - scene.start) * 30) / 30;
    const end = scene.end - scene.start;
    if (!remaining || cut < 0.099 || end - cut < 0.099) return;
    void run('Splitting at the playhead', async (signal) => {
      const right: Step = {
        ...step,
        occurrence: undefined,
        id: crypto.randomUUID(),
        seconds: end - cut,
        join: 'cut',
        image: step.image.slice(),
      };
      if (step.clip) {
        const start = step.clip.offset + cut;
        const fresh = await movingStep(
          { ...step.clip, start, end: Math.min(step.clip.duration, step.clip.offset + end) },
          signal
        );
        right.image = fresh.image;
        right.clip = fresh.clip;
        right.time = start;
      }
      if (step.inset) {
        const { image, clip } = step.inset;
        right.inset = {
          image: image.slice(),
          clip: clip && { ...clip, offset: Math.min(clip.duration - 0.001, clip.offset + cut) },
        };
      }
      const steps = demo.steps.slice();
      const [leftMouse, rightMouse] = splitMouse(step, cut, end);
      steps.splice(
        index,
        1,
        { ...step, ...leftMouse, occurrence: undefined, seconds: cut },
        { ...right, ...rightMouse }
      );
      await prepare([right], signal);
      update({ steps }, index + 1);
      setTime(scene.start + cut);
      setMessage('Split into two scenes. Each side can have its own view and effects.');
    });
  }
  function saveVariants() {
    const title = version.trim() || demo.product.trim() || demo.title.trim() || 'Presentation';
    void run('Saving alternate sizes', async (signal) => {
      const sizes = ['Wide', 'Square', 'Portrait'] as const;
      const id = new Date().toISOString().slice(0, 19).replace('T', ' ');
      const names = sizes.map((size) => title.slice(0, 30) + ' · ' + size + ' · ' + id);
      for (const [i, size] of sizes.entries()) {
        signal.throwIfAborted();
        const variant = { ...demo, project: id, portrait: size === 'Portrait', square: size === 'Square' };
        await localPresentation('save', { ...snapshot(), demo: variant }, 'version:' + names[i], false);
      }
      setVersions(await namedDemos());
      setMessage('Three editable copies saved. Open them in Screens → Named versions.');
    });
  }
  function correctTrack(p: Point) {
    const { clip, track } = step;
    if (!clip || !track) return;
    setTool(null);
    void run('Correcting motion', async (signal) => {
      const [{ withAsset }, { trackScene }] = await Promise.all([
        import('@/lib/studio-scene-media'),
        import('@/lib/studio-scene-track'),
      ]);
      const end = Math.min(clip.duration, clip.offset + step.seconds);
      const anchorTime = Math.min(end - 0.001, clip.offset + time - scene.start);
      const points = await withAsset(clip.asset, signal, (v) =>
        trackScene(v, {
          kind: track.kind,
          prior: track.points,
          x: p.x,
          y: p.y,
          start: clip.offset,
          end,
          anchorTime,
          progress: setProgress,
          signal,
        })
      );
      if (!points.some((pt) => pt.time >= anchorTime && pt.confidence > 0.35))
        throw Error('No match at this point. Try a clearer frame.');
      signal.throwIfAborted();
      changeStep({ track: { kind: track.kind, points } });
    });
  }
  function save() {
    if (saved && !window.confirm('Replace the previous demo saved in this browser?')) return;
    void run('Saving this project', async () => {
      await localPresentation('save', snapshot(), 'current', !!saved);
      setSaved(true);
      setDirty(false);
      setMessage('Project saved in this browser, including the original screens.');
    });
  }
  function manageVersion(action: 'open' | 'save' | 'clear') {
    const id = version.trim();
    if (!id) return;
    const key = 'version:' + id;
    if (action === 'open') {
      load(key);
      return;
    }
    if (action === 'clear' && !confirm('Delete “' + id + '” from this browser?')) return;
    if (action === 'save' && versions.includes(id) && !confirm('Replace “' + id + '” with the current edit?'))
      return;
    void run('Updating versions', async () => {
      await localPresentation(action, action === 'save' ? snapshot() : undefined, key, versions.includes(id));
      setVersions(await namedDemos());
      if (action === 'save') setDirty(false);
      else setVersion('');
      setMessage(
        action === 'save' ? 'Version saved in this browser.' : 'Version deleted. Your open edit is unchanged.'
      );
    });
  }
  function brand(apply: boolean) {
    void run(apply ? 'Applying style' : 'Saving style', async (signal) => {
      if (apply) {
        const savedStyle = await localPresentation('read', undefined, 'brand');
        if (!savedStyle) throw Error('Save a style first in Design.');
        await prepare([], signal, savedStyle.demo.logo);
        update(demoStyle(savedStyle.demo));
        return;
      }
      await localPresentation(
        'save',
        { demo: { ...newDemo(), ...demoStyle(demo) }, audio: null, volume: 1 },
        'brand'
      );
      setMessage('Logo, name, colors, type and default transition saved for other projects.');
    });
  }
  function load(key = 'current') {
    if (dirty && !window.confirm('Open the saved project and discard unsaved edits?')) return;
    void run('Opening saved project', async (signal) => {
      const data = await localPresentation('read', undefined, key);
      if (!data) throw Error('The saved project is no longer in this browser.');
      await prepare(data.demo.steps, signal, data.demo.logo);
      signal.throwIfAborted();
      restore(data, key);
    });
  }
  function discard() {
    if (!window.confirm('Delete the saved project from this browser? The open edit will stay on screen.'))
      return;
    void run('Deleting saved copy', async () => {
      await localPresentation('clear');
      setSaved(false);
      setDirty(!!step);
      setMessage('Saved copy deleted.');
    });
  }
  async function mayClose() {
    if (auto && latest.current && (await latest.current)) return true;
    return (
      (!atRisk && !dirty && (!auto || !latest.current)) ||
      window.confirm('Leave without saving the editable project? Downloaded videos stay on your computer.')
    );
  }
  function newPresentation() {
    if (
      !confirm(
        'Start a new demo and clear this working copy? Your saved draft and named versions will stay available.'
      )
    )
      return;
    void run('Starting a new demo', async () => {
      await dbSession.current?.save(null);
      latest.current = null;
      restore({
        demo: { ...newDemo(), still: window.matchMedia('(prefers-reduced-motion: reduce)').matches },
        audio: null,
        volume: 0.75,
      });
      setSavedAt(undefined);
      setProblem('');
      setWriting(false);
    });
  }
  const recordingOk =
    Number.isFinite(range.start) &&
    Number.isFinite(range.end) &&
    range.end > range.start &&
    range.start >= 0 &&
    range.end - range.start <= 120;
  const hasSteps = !!demo.steps.length;
  function render() {
    void run('Rendering presentation', async (signal) => {
      const scale = (hd ? 1080 : 720) / (demo.square ? 1200 : 900);
      const frames = new RenderFrames(demo, scenes, bitmaps.current, signal),
        stage = new SceneRuntime();
      let output: File;
      try {
        const dialogue = await sceneSound(demo, signal);
        output = await renderDemo({
          demo,
          width: Math.round(w * scale),
          height: Math.round(h * scale),
          duration: total,
          audio,
          volume,
          signal,
          progress: setProgress,
          dialogue,
          duck: demo.duck,
          draw: async (ctx, t) => {
            await stage.paint(ctx, demo, scenes, await frames.frame(t), t, false, signal);
          },
        });
      } finally {
        frames.close();
        stage.dispose();
      }
      signal.throwIfAborted();
      setFile(
        new File([output], name + output.name.slice(output.name.lastIndexOf('.')), { type: output.type })
      );
      setMessage(
        output.type.startsWith('video/webm')
          ? 'Your browser used WebM. Open it in Studio to export an MP4.'
          : 'Your MP4 is ready.'
      );
    });
  }
  function textField(key: 'product' | 'title' | 'subtitle' | 'closing', caption: string, example: string) {
    return (
      <label>
        {caption}
        <input
          value={demo[key]}
          maxLength={key === 'subtitle' ? 120 : key === 'product' ? 40 : 70}
          placeholder={example}
          onChange={(e) => {
            update({ [key]: e.target.value });
            if (key === 'title' || key === 'subtitle') setTime(1);
            if (key === 'closing' && demo.outro && e.target.value.trim())
              setTime(scenesFor({ ...demo, closing: e.target.value }).at(-1)!.end - 1);
          }}
        />
      </label>
    );
  }
  const addScreens = (
    <div className="sdp-actions">
      <button type="button" className="button" disabled={!remaining} onClick={() => input.current?.click()}>
        <ImagePlus size={16} />
        Add screenshots
      </button>
      <button className="button" disabled={!remaining} onClick={() => videoPick.current?.click()}>
        <Film size={15} />
        Add video
      </button>
      {!sharing && (
        <button
          className="button"
          disabled={!remaining}
          onClick={() => void run('Choose a tab or window', share)}
        >
          <Monitor size={16} />
          Share tab
        </button>
      )}
    </div>
  );
  const fromSource = source && (
    <div className="sdp-source">
      <strong>From your recording</strong>
      <small>
        {source.name} · Marked video uses the source.{' '}
        {finalEdit ? 'Timeline clips use your finished mix.' : 'Choose raw frames or add footage with sound.'}
      </small>
      <div className="sdp-actions">
        <button
          className="button"
          disabled={!remaining || !recordingOk}
          onClick={() => addClips([{ asset: source.media_url, name: source.name, ...range }])}
        >
          Use marked video
        </button>
        {!!cuts?.length &&
          (mixRequired && !finalEdit ? (
            <small>
              Export the edit first to keep your audio changes. Marked video uses the original sound.
            </small>
          ) : (
            <>
              {connected && (
                <button
                  className="button"
                  disabled={cuts.length > MAX_STEPS}
                  onClick={() => importTimeline(true)}
                >
                  Refresh linked scenes
                </button>
              )}
              <button className="button" disabled={cuts.length > remaining} onClick={() => importTimeline()}>
                Use timeline cuts
              </button>
              {finalEdit && (
                <button
                  className="button"
                  disabled={!remaining || finalEdit.duration > MAX_TIME - total}
                  onClick={() =>
                    addClips([
                      { asset: finalEdit.video_url, start: 0, end: finalEdit.duration, name: source.name },
                    ])
                  }
                >
                  Use finished edit
                </button>
              )}
              {cuts.length > remaining && (
                <small>Only {remaining} slots left. Export the edit and bring it in as one clip.</small>
              )}
            </>
          ))}
        <button
          className="button"
          disabled={!remaining}
          onClick={() =>
            void run('Saving frame', async (signal) =>
              append([await frameAt(mediaUrl(source.media_url), position, signal)], signal)
            )
          }
        >
          <Camera size={15} />
          Frame at {videoTime(position, true)}
        </button>
        <button
          className="button"
          disabled={!remaining || !recordingOk}
          onClick={() =>
            void run('Looking for screen changes', async (signal) =>
              append(
                await findSteps(
                  mediaUrl(source.media_url),
                  range.start,
                  range.end,
                  Math.min(remaining, 8),
                  signal,
                  setProgress
                ),
                signal
              )
            )
          }
        >
          <Scan size={15} />
          Find steps
        </button>
      </div>
      <small>
        {recordingOk
          ? 'Scan ' +
            videoTime(range.start, true) +
            ' – ' +
            videoTime(range.end, true) +
            ' for up to ' +
            Math.min(remaining, 8) +
            ' distinct screens.'
          : 'Mark a range of up to two minutes in the editor to find steps.'}
      </small>
    </div>
  );
  if (opening)
    return (
      <ChatDialog id="studio-product-demo" title="Product demo" eyebrow="YAP! STUDIO" onClose={onClose}>
        <p role="status">Opening your working copy…</p>
      </ChatDialog>
    );
  return (
    <ChatDialog
      id="studio-product-demo"
      title="Product demo"
      eyebrow="YAP! STUDIO"
      onClose={async () => {
        if (busy) {
          if (busy !== 'Opening video in Studio') work.current?.abort();
          return;
        }
        if (await mayClose()) onClose();
      }}
    >
      <div
        className="sdp"
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!busy) readFiles(Array.from(e.dataTransfer.files));
        }}
        onPaste={(e) => {
          if (!busy && e.clipboardData.files.length) {
            e.preventDefault();
            readFiles(Array.from(e.clipboardData.files));
          }
        }}
      >
        <input
          type="file"
          multiple
          accept="image/png,image/jpeg,image/webp"
          aria-label="Choose demo screenshots"
          hidden
          ref={input}
          onChange={(e) => {
            readFiles(Array.from(e.currentTarget.files ?? []));
            e.currentTarget.value = '';
          }}
        />
        <input
          type="file"
          multiple
          hidden
          ref={videoPick}
          aria-label="Choose scene videos"
          accept="video/mp4,video/webm,video/quicktime"
          onChange={(e) => {
            const videos = Array.from(e.target.files ?? []);
            e.target.value = '';
            addClips(videos.map((asset) => ({ asset, start: 0, name: asset.name })));
          }}
        />
        {soundtrack && <audio ref={song} src={soundtrack} preload="metadata" />}
        <fieldset disabled={!!busy}>
          <div className="sdp-top">
            <div className="sdp-tabs" aria-label="Presentation panels" role="group">
              {panels.map((p) => (
                <button
                  key={p}
                  aria-pressed={panel === p}
                  disabled={!hasSteps && p !== 'Screens'}
                  onClick={() => switchPanel(p)}
                >
                  {p}
                </button>
              ))}
            </div>
            <div className="sdp-actions">
              <button
                className="icon-button"
                disabled={!undo.current.length}
                onClick={() => restoreHistory(true)}
                aria-label="Undo scene edit"
                title="Undo scene edit"
              >
                <Undo2 size={15} />
              </button>
              <button
                className="icon-button"
                disabled={!redo.current.length}
                onClick={() => restoreHistory(false)}
                aria-label="Redo scene edit"
                title="Redo scene edit"
              >
                <Undo2 size={15} style={{ transform: 'scaleX(-1)' }} />
              </button>
              {saved && (
                <>
                  <button className="button" onClick={() => load()}>
                    Open saved
                  </button>
                  <button
                    aria-label="Delete saved demo"
                    title="Delete saved demo"
                    className="icon-button"
                    onClick={discard}
                  >
                    <Trash2 size={14} />
                  </button>
                </>
              )}
              <button
                className="button"
                title="Save one project in this browser. Includes original screens and audio."
                disabled={!hasSteps || saved === null}
                onClick={save}
              >
                <Save size={15} />
                Save draft
              </button>
            </div>
          </div>
          <div className="sdp-body">
            <div className="sdp-work">
              <div className="sdp-monitor">
                {!hasSteps ? (
                  <div className="sdp-empty">
                    <div className="sdp-art" aria-hidden="true">
                      <div />
                      <div />
                      <div>
                        <span />
                        <span />
                        <span />
                      </div>
                    </div>
                    <h3>Show one task from start to finish</h3>
                    <p>
                      Drop video clips or screenshots here. You can also capture a tab and show each step as
                      you go.
                    </p>
                    {addScreens}
                  </div>
                ) : (
                  <div
                    className="sdp-film"
                    data-portrait={demo.portrait}
                    data-square={!!demo.square}
                    style={{ aspectRatio: w + '/' + h }}
                  >
                    <canvas
                      width={w}
                      height={h}
                      ref={monitor}
                      aria-label="Presentation preview"
                      className={tool ? 'marking' : ''}
                      onPointerDown={(e) => {
                        if (!tool || busy || e.button !== 0) return;
                        const p = atPointer(e);
                        if (!p) return;
                        if (tool === 'mouseStart' || tool === 'mouseTarget') {
                          const m = pointerStyle ?? defaultMouse;
                          setMouse({
                            ...m,
                            path: undefined,
                            ...(tool === 'mouseStart' ? { from: p } : { target: p }),
                          });
                          return;
                        }
                        if (tool === 'mouseRecord') {
                          if (stroke.current) return;
                          e.currentTarget.setPointerCapture(e.pointerId);
                          anchor.current = p;
                          stroke.current = { id: e.pointerId, start: e.timeStamp, points: [{ ...p, t: 0 }] };
                          return;
                        }
                        if (tool === 'correct') {
                          correctTrack(p);
                          return;
                        }
                        if (tool === 'startFocus' || tool === 'endFocus') {
                          changeStep({ [tool]: p, marker: true, zoom: Math.max(1.45, step.zoom) });
                          return;
                        }
                        if (tool === 'focus') {
                          changeStep({ focus: p, zoom: Math.max(1.5, step.zoom), marker: true });
                          return;
                        }
                        e.currentTarget.setPointerCapture(e.pointerId);
                        anchor.current = p;
                      }}
                      onPointerMove={(e) =>
                        tool === 'mouseRecord' ? tracePointer(e, false) : mark(e, false)
                      }
                      onPointerUp={(e) => (tool === 'mouseRecord' ? tracePointer(e, true) : mark(e, true))}
                      onPointerCancel={() => {
                        stroke.current = null;
                        traceLine.current?.removeAttribute('points');
                        anchor.current = null;
                        setRubber(null);
                      }}
                    />
                    {tool === 'mouseRecord' && (
                      <svg
                        viewBox={'0 0 ' + w + ' ' + h}
                        preserveAspectRatio="none"
                        className="sdp-pointer-route"
                        aria-hidden="true"
                      >
                        <polyline
                          ref={traceLine}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="5"
                          strokeDasharray="8 12"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                    {rubber && (
                      <i
                        style={{
                          left: rubber.x * 100 + '%',
                          top: rubber.y * 100 + '%',
                          width: rubber.w * 100 + '%',
                          height: rubber.h * 100 + '%',
                        }}
                      />
                    )}
                  </div>
                )}
              </div>
              {hasSteps && (
                <>
                  <div className="sdp-transport">
                    <button
                      className="icon-button"
                      aria-label={play ? 'Pause demo' : 'Play demo'}
                      onClick={toggle}
                    >
                      {play ? <Pause size={16} /> : <Play size={16} />}
                    </button>
                    <span>{clock(time)}</span>
                    <input
                      type="range"
                      min={0}
                      max={total}
                      value={time}
                      step="0.01"
                      aria-label="Demo playhead"
                      onChange={(e) => seek(+e.target.value)}
                    />
                    <span>{clock(total)}</span>
                    {scene?.kind === 'step' && (
                      <button
                        className="button"
                        disabled={!remaining || time - scene.start < 0.1 || scene.end - time < 0.1 || play}
                        onClick={divide}
                      >
                        Split here
                      </button>
                    )}
                    <button
                      className="button"
                      onClick={() => {
                        mouseUntil.current = null;
                        startAt.current = 0;
                        setTime(0);
                        setTool(null);
                        setPlay(true);
                      }}
                      disabled={play}
                    >
                      From start
                    </button>
                  </div>
                  <div className="sdp-steps" role="group" aria-label="Presentation sequence">
                    {scenes.map((s) => {
                      const screen = demo.steps[s.index],
                        b = bitmaps.current.get(screen.image);
                      return (
                        <button
                          key={s.kind === 'step' ? screen.id : s.kind}
                          aria-pressed={s === scene}
                          ref={(el) => {
                            if (play && s === scene && el) {
                              const p = el.parentElement!;
                              if (
                                el.offsetLeft < p.scrollLeft ||
                                el.offsetLeft + el.offsetWidth > p.scrollLeft + p.clientWidth
                              )
                                p.scrollLeft = el.offsetLeft;
                            }
                          }}
                          onClick={() => {
                            if (s.kind !== 'step') stopShare();
                            seek(
                              s.kind === 'step' && panel === 'Mouse'
                                ? s.start + mouseTime(mouseFor(screen) ?? defaultMouse, s.end - s.start)
                                : (s.start + s.end) / 2
                            );
                            setPanel(
                              s.kind === 'step'
                                ? panel === 'Scenes' || panel === 'Mouse'
                                  ? panel
                                  : 'Screens'
                                : 'Story'
                            );
                          }}
                        >
                          {s.kind === 'step' && b ? (
                            <Shot step={screen} bitmap={b} />
                          ) : (
                            <Clapperboard size={18} />
                          )}
                          <span>
                            {s.kind === 'step'
                              ? 'Step ' + (s.index + 1)
                              : s.kind === 'intro'
                                ? 'Opening'
                                : 'Closing'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
            <div className="sdp-side" ref={inspector}>
              <div hidden={panel !== 'Screens'}>
                {hasSteps && (
                  <>
                    {addScreens}
                    <small>
                      Drag or paste more screens. {demo.steps.length} of {MAX_STEPS} used.
                    </small>
                  </>
                )}
                <video hidden={!sharing} ref={capture} playsInline muted aria-label="Shared tab preview" />
                {sharing && (
                  <>
                    <div className="sdp-actions">
                      <button
                        className="button primary"
                        onClick={() =>
                          void run('Capturing screen', async (signal) =>
                            append([await captureStill(capture.current!, '')], signal)
                          )
                        }
                      >
                        Capture step
                      </button>
                      <button className="button" onClick={watch}>
                        Auto capture
                      </button>
                      <button className="button" onClick={stopShare}>
                        Stop sharing
                      </button>
                    </div>
                    <small>
                      Auto capture saves up to {Math.min(12, remaining)} distinct screens over two minutes.
                      Pause briefly after each action, then stop sharing to review. Keep private tabs closed.
                    </small>
                  </>
                )}
                {!hasSteps && (
                  <>
                    <h3>Build a walkthrough</h3>
                    <ol>
                      <li>
                        {source
                          ? 'Find key moments in the recording or choose your own clips below.'
                          : 'Add the parts you want to show.'}
                      </li>
                      <li>Arrange the scenes and highlight important details.</li>
                      <li>Review the result, then export your video.</li>
                    </ol>
                    <small>
                      Drafts include the original media or links to local recordings. Review private details
                      before sharing.
                    </small>
                  </>
                )}
                {scene?.kind === 'step' && (
                  <div className="sdp-controls">
                    <div className="sdp-row">
                      <strong>
                        Step {index + 1}
                        {step.time !== undefined ? ' · ' + videoTime(step.time, true) : ''}
                      </strong>
                      <button
                        aria-label="Move step earlier"
                        title="Move earlier"
                        className="icon-button"
                        disabled={!index}
                        onClick={() => update({ steps: reorder(demo.steps, index, index - 1) }, index - 1)}
                      >
                        <ArrowLeft size={14} />
                      </button>
                      <button
                        aria-label="Move step later"
                        title="Move later"
                        className="icon-button"
                        disabled={index === demo.steps.length - 1}
                        onClick={() => update({ steps: reorder(demo.steps, index, index + 1) }, index + 1)}
                      >
                        <ArrowRight size={14} />
                      </button>
                      <button
                        aria-label="Remove step"
                        title="Remove step"
                        className="icon-button"
                        onClick={() => {
                          const next = demo.steps.filter((_, i) => i !== index);
                          update({ steps: next }, Math.max(0, Math.min(index, next.length - 1)));
                        }}
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                    <label>
                      Step caption
                      <input
                        placeholder="Choose a workspace"
                        maxLength={140}
                        value={step.title}
                        onChange={(e) => changeStep({ title: e.target.value })}
                      />
                    </label>
                    {step.clip ? (
                      <>
                        <small>{step.clip.name}</small>
                        <label>
                          In point · {clock(step.clip.offset)}
                          <input
                            type="range"
                            min={0}
                            max={Math.max(0, step.clip.duration - step.seconds)}
                            step=".01"
                            value={step.clip.offset}
                            disabled={!!step.track || !!step.plane?.paths}
                            onChange={(e) => changeStep({ clip: { ...step.clip!, offset: +e.target.value } })}
                          />
                        </label>
                        <label>
                          Length · {step.seconds.toFixed(2)} s
                          <input
                            aria-label="Video length"
                            type="range"
                            min=".1"
                            max={Math.min(120, step.clip.duration - step.clip.offset)}
                            step=".01"
                            disabled={!!step.track || !!step.plane?.paths}
                            value={step.seconds}
                            onChange={(e) => changeStep({ seconds: +e.target.value })}
                          />
                        </label>
                        {(step.track || step.plane?.paths) && (
                          <small>Remove tracking in Scenes to change source timing.</small>
                        )}
                        <label>
                          Original sound · {Math.round(step.clip.gain * 100)}%
                          <input
                            type="range"
                            min={0}
                            max={1}
                            step=".01"
                            value={step.clip.gain}
                            onChange={(e) => changeStep({ clip: { ...step.clip!, gain: +e.target.value } })}
                          />
                        </label>
                      </>
                    ) : (
                      <label>
                        Hold · {step.seconds} s
                        <input
                          type="range"
                          min="1.5"
                          max="12"
                          step=".5"
                          value={step.seconds}
                          onChange={(e) => changeStep({ seconds: +e.target.value })}
                        />
                      </label>
                    )}
                    <div className="sdp-actions">
                      <button
                        aria-pressed={tool === 'focus'}
                        className="button"
                        onClick={() => {
                          setPlay(false);
                          setTool(tool === 'focus' ? null : 'focus');
                        }}
                      >
                        <Scan size={15} />
                        Set focus
                      </button>
                      <button
                        aria-pressed={tool === 'hide'}
                        className="button"
                        onClick={() => {
                          setPlay(false);
                          setTool(tool === 'hide' ? null : 'hide');
                        }}
                      >
                        <EyeOff size={15} />
                        Hide area
                      </button>
                    </div>
                    <small>
                      {tool === 'focus'
                        ? 'Click the control in the full screen to focus on it.'
                        : tool === 'hide'
                          ? 'Drag a rectangle over private details on this step.'
                          : 'Use focus to follow an action. Hide private details separately on each screen.'}
                    </small>
                    {!!step.hidden.length && (
                      <button
                        className="button"
                        onClick={() => changeStep({ hidden: step.hidden.slice(0, -1) })}
                      >
                        <Undo2 size={14} />
                        Undo last cover ({step.hidden.length})
                      </button>
                    )}
                    <label>
                      Zoom · {step.zoom.toFixed(2)}×
                      <input
                        type="range"
                        min="1"
                        max="2.5"
                        step=".05"
                        value={step.zoom}
                        onChange={(e) => changeStep({ zoom: +e.target.value })}
                      />
                    </label>
                    {step.focus && (
                      <div className="sdp-row">
                        <label>
                          <input
                            type="checkbox"
                            checked={step.marker}
                            onChange={(e) => changeStep({ marker: e.target.checked })}
                          />{' '}
                          Show ring
                        </label>
                        <button className="button" onClick={() => changeStep({ focus: undefined, zoom: 1 })}>
                          Reset view
                        </button>
                      </div>
                    )}
                    <button type="button" className="button" onClick={() => switchPanel('Mouse')}>
                      {mouseFor(step) ? 'Edit mouse & clicks' : 'Add mouse or tap'}
                    </button>
                  </div>
                )}
                {step && scene?.kind !== 'step' && (
                  <button className="button" onClick={() => switchPanel('Story')}>
                    Edit this card in Story
                  </button>
                )}
                {source && (
                  <StudioScenePlan
                    key={planKey}
                    session={walkthrough}
                    onSession={setWalkthrough}
                    source={source}
                    cues={cues}
                    language={language}
                    range={range}
                    available={remaining}
                    seconds={Math.max(0, MAX_TIME - total)}
                    onBuild={(items) =>
                      addClips(items.map((item) => ({ ...item, asset: source.media_url, name: source.name })))
                    }
                  />
                )}
                {source &&
                  (hasSteps ? (
                    <details>
                      <summary>Recording & timeline</summary>
                      {fromSource}
                    </details>
                  ) : (
                    fromSource
                  ))}
                {!source && !hasSteps && (
                  <small>To find steps in a video, open a recording in Studio first.</small>
                )}
                {!storageFailed && (
                  <details>
                    <summary>Working copy · {auto ? 'Autosave on' : 'Autosave off'}</summary>
                    <small>
                      Original media and settings stay in this browser. Keep linked recordings in Studio.
                      Saved drafts and named versions are separate.
                    </small>
                    <label>
                      <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />{' '}
                      Autosave while editing this demo
                    </label>
                    {(hasSteps || savedAt || walkthrough) && (
                      <button className="button" onClick={newPresentation}>
                        Start a new demo
                      </button>
                    )}
                  </details>
                )}
                {!storageFailed && recoverable && (
                  <button className="button" onClick={() => load('recovery')}>
                    Recover last edit
                  </button>
                )}
                {!storageFailed && (hasSteps || !!versions.length || recoverable) && (
                  <details>
                    <summary>Named versions · {versions.length}</summary>
                    {!!versions.length && (
                      <label>
                        Saved versions
                        <select
                          value={versions.includes(version) ? version : ''}
                          onChange={(e) => setVersion(e.target.value)}
                        >
                          <option value="">New version</option>
                          {versions.map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label>
                      Version name
                      <input
                        value={version}
                        maxLength={70}
                        onChange={(e) => setVersion(e.target.value)}
                        placeholder="Short launch edit"
                      />
                    </label>
                    <div className="sdp-actions">
                      {hasSteps && (
                        <button
                          className="button"
                          disabled={!version.trim()}
                          onClick={() => manageVersion('save')}
                        >
                          Save version
                        </button>
                      )}
                      {versions.includes(version) && (
                        <>
                          <button className="button" onClick={() => manageVersion('open')}>
                            Open version
                          </button>
                          <button
                            className="icon-button"
                            aria-label="Delete version"
                            onClick={() => manageVersion('clear')}
                          >
                            <Trash2 size={14} />
                          </button>
                        </>
                      )}
                    </div>
                    <small>
                      Files stay in this browser. Clips from Studio still need their original recording.
                    </small>
                    {recoverable && (
                      <button
                        className="button"
                        onClick={() =>
                          void run('Removing recovery copy', async () => {
                            if (!confirm('Remove this browser’s recovery copy?')) return;
                            await localPresentation('clear', undefined, 'recovery');
                            setRecoverable(false);
                          })
                        }
                      >
                        Remove recovery copy
                      </button>
                    )}
                  </details>
                )}
              </div>
              {panel === 'Scenes' && scene?.kind === 'step' && (
                <StudioScenes
                  settings={sceneOptions}
                  setSettings={setSceneOptions}
                  demo={demo}
                  step={step}
                  index={index}
                  source={source}
                  update={update}
                  change={changeStep}
                  run={run}
                  prepare={prepare}
                  progress={setProgress}
                  correct={() => {
                    setPlay(false);
                    setTool('correct');
                    setMessage('Click the correct target here. Earlier tracking will stay in place.');
                  }}
                  mark={(mode) => {
                    setPlay(false);
                    setTime(scene.start);
                    setTool(tool === mode ? null : mode);
                    setMessage(
                      mode === 'plane'
                        ? 'Drag a rectangle on the screen to place your second view.'
                        : mode === 'hide'
                          ? 'Drag a cover on the preview.'
                          : 'Click the target in the preview.'
                    );
                  }}
                  playJoin={() => {
                    setTool(null);
                    mouseUntil.current = null;
                    startAt.current = Math.max(0, scene.start - 0.45);
                    setTime(startAt.current);
                    setPlay(true);
                  }}
                />
              )}
              {panel === 'Scenes' && scene?.kind !== 'step' && (
                <button className="button" onClick={() => selectStep(index)}>
                  Select a scene to edit
                </button>
              )}
              {panel === 'Mouse' && scene?.kind === 'step' && (
                <MousePanel
                  step={step}
                  duration={scene.end - scene.start}
                  elapsed={time - scene.start}
                  active={
                    tool === 'mouseStart' || tool === 'mouseTarget' || tool === 'mouseRecord' ? tool : null
                  }
                  playing={play}
                  reduced={demo.still}
                  previous={prior ? (mouseFor(prior)?.target ?? prior.focus) : undefined}
                  others={mouseDestinations.length}
                  apply={copyMouse}
                  change={setMouse}
                  design={() => switchPanel('Design')}
                  pick={(mode) => {
                    setPlay(false);
                    setTool(mode === tool ? null : mode);
                    setMessage('');
                    anchor.current = null;
                  }}
                  preview={() => {
                    if (play) {
                      setPlay(false);
                      return;
                    }
                    setTool(null);
                    const span = gesturePreview(pointerStyle ?? defaultMouse, scene.end - scene.start);
                    startAt.current = scene.start + span.from;
                    mouseUntil.current = scene.start + span.until;
                    setTime(startAt.current);
                    setPlay(true);
                  }}
                />
              )}
              {panel === 'Mouse' && scene?.kind !== 'step' && (
                <button type="button" className="button" onClick={() => selectStep(index)}>
                  Return to a screen
                </button>
              )}
              {panel === 'Story' && (
                <>
                  <h3>Lead with the result</h3>
                  <small>Opening and closing cards show your last screen. Use a visible result there.</small>
                  {textField('product', 'Product name', 'Your app')}
                  <details open={!!brief || !!copy}>
                    <summary>Suggest text with local AI</summary>
                    <label>
                      What should viewers learn?
                      <textarea
                        maxLength={320}
                        value={brief}
                        onChange={(e) => {
                          setBrief(e.target.value);
                          setCopy(null);
                        }}
                        placeholder="Show how to save an alert and test it."
                      />
                    </label>
                    <label>
                      Language
                      <select
                        value={locale}
                        onChange={(e) => {
                          setLocale(e.target.value);
                          setCopy(null);
                        }}
                      >
                        {Object.entries({
                          auto: 'Yap! default',
                          pl: 'Polski',
                          en: 'English',
                          de: 'Deutsch',
                          es: 'Español',
                          fr: 'Français',
                          it: 'Italiano',
                          sv: 'Svenska',
                        }).map(([value, text]) => (
                          <option key={value} value={value}>
                            {text}
                          </option>
                        ))}
                      </select>
                    </label>
                    <small>
                      Uses your brief and captions. Check suggestions against the screens before using them.
                    </small>
                    <button
                      className="button"
                      disabled={brief.trim().length < 3}
                      onClick={() =>
                        void run('Drafting text', async (signal) => {
                          const data = await api<Copy>('/api/studio/video/demo-copy', {
                            method: 'POST',
                            signal,
                            body: JSON.stringify({
                              brief,
                              language: locale,
                              steps: demo.steps.map((s) => s.title),
                            }),
                          });
                          signal.throwIfAborted();
                          setCopy(data);
                        })
                      }
                    >
                      Suggest wording
                    </button>
                    {copy && (
                      <div className="sdp-suggestion">
                        <strong>{copy.title}</strong>
                        <p>{copy.subtitle}</p>
                        <p>{copy.closing}</p>
                        <button
                          className="button"
                          onClick={() => {
                            update({ ...copy, intro: true, outro: true });
                            setTime(1);
                          }}
                        >
                          <Check size={15} />
                          Use these lines
                        </button>
                      </div>
                    )}
                  </details>
                  <label>
                    <input
                      type="checkbox"
                      checked={demo.intro}
                      onChange={(e) => {
                        update({ intro: e.target.checked });
                        setTime(e.target.checked && demo.title ? 1 : 0);
                      }}
                    />{' '}
                    Opening card · 3.5 s
                  </label>
                  {demo.intro && (
                    <>
                      {textField('title', 'Headline', 'What can the viewer achieve?')}
                      {textField('subtitle', 'Supporting line', 'One short sentence')}
                    </>
                  )}
                  <label>
                    <input
                      type="checkbox"
                      checked={demo.outro}
                      onChange={(e) => update({ outro: e.target.checked })}
                    />{' '}
                    Closing card · 3 s
                  </label>
                  {demo.outro && textField('closing', 'Next action', 'Try the alert in your own channel')}
                  <small>Empty cards are skipped.</small>
                </>
              )}
              {panel === 'Design' && (
                <>
                  <h3>Presentation style</h3>
                  <div className="sdp-colors">
                    {(Object.keys(palettes) as Demo['theme'][]).map((theme) => (
                      <button
                        key={theme}
                        aria-pressed={demo.theme === theme}
                        onClick={() => update({ theme })}
                      >
                        <span style={{ background: palettes[theme].wash, color: palettes[theme].accent }}>
                          Aa
                        </span>
                        {theme}
                      </button>
                    ))}
                  </div>
                  <details>
                    <summary>Brand & typography</summary>
                    <label>
                      Logo
                      <input
                        aria-label="Brand logo"
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          void run('Preparing logo', async (signal) => {
                            const { image } = await readScreenshot(file);
                            await prepare([], signal, image);
                            update({ logo: image });
                          });
                        }}
                      />
                    </label>
                    {demo.logo && (
                      <button className="button" onClick={() => update({ logo: undefined })}>
                        Remove logo
                      </button>
                    )}
                    <label>
                      Accent
                      <input
                        type="color"
                        value={demo.accent ?? palettes[demo.theme].accent}
                        onChange={(e) => update({ accent: e.target.value })}
                      />
                    </label>
                    <label>
                      Typeface
                      <select
                        value={demo.font ?? 'system'}
                        onChange={(e) => update({ font: e.target.value as Demo['font'] })}
                      >
                        <option value="system">Sans serif</option>
                        <option value="serif">Editorial serif</option>
                        <option value="mono">Monospace</option>
                      </select>
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={demo.progress !== false}
                        onChange={(e) => update({ progress: e.target.checked })}
                      />{' '}
                      Progress strip
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={demo.subtitles !== false}
                        onChange={(e) => update({ subtitles: e.target.checked })}
                      />{' '}
                      Scene captions
                    </label>
                    <div className="sdp-actions">
                      <button className="button" onClick={() => brand(false)}>
                        Save style
                      </button>
                      <button className="button" onClick={() => brand(true)}>
                        Use saved style
                      </button>
                    </div>
                    <details>
                      <summary>Share a style</summary>
                      <small>
                        Includes the logo, product name, colors, type and transition. Scenes and audio stay
                        here.
                      </small>
                      <button
                        className="button"
                        onClick={() =>
                          void run('Preparing style', async (signal) => {
                            const blob = await encodeStyle(demo);
                            signal.throwIfAborted();
                            saveFile(blob, '.yap-style.json');
                          })
                        }
                      >
                        Download style
                      </button>
                      <label>
                        Import style
                        <input
                          type="file"
                          accept=".json,application/json"
                          onChange={(e) => {
                            const selected = e.target.files?.[0];
                            e.target.value = '';
                            if (!selected) return;
                            void run('Reading style', async (signal) => {
                              const kit = await decodeStyle(selected);
                              await prepare([], signal, kit.logo);
                              signal.throwIfAborted();
                              update(kit);
                              setMessage('Style applied. Undo to go back.');
                            });
                          }}
                        />
                      </label>
                    </details>
                  </details>
                  <label>
                    Canvas
                    <select
                      value={demo.square ? 'square' : demo.portrait ? 'vertical' : 'landscape'}
                      onChange={(e) =>
                        update({
                          portrait: e.target.value === 'vertical',
                          square: e.target.value === 'square',
                        })
                      }
                    >
                      <option value="landscape">Landscape · 16∶9</option>
                      <option value="vertical">Portrait · 9∶16</option>
                      <option value="square">Square · 1∶1</option>
                    </select>
                  </label>
                  <label>
                    Transition
                    <select
                      disabled={demo.still}
                      value={demo.transition}
                      onChange={(e) => update({ transition: e.target.value as Demo['transition'] })}
                    >
                      {Object.entries(joins).map(([key, name]) => (
                        <option key={key} value={key}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={demo.still}
                      onChange={(e) => update({ still: e.target.checked })}
                    />{' '}
                    Reduced motion
                  </label>
                  <label>
                    Music or narration
                    <input
                      type="file"
                      aria-label="Presentation audio"
                      accept="audio/*"
                      onChange={(e) => {
                        const track = e.target.files?.[0];
                        e.target.value = '';
                        if (!track) return;
                        if (track.size > 64 * 1024 ** 2) {
                          setError('Choose an audio file under 64 MB.');
                          return;
                        }
                        invalidate();
                        setAudio(track);
                      }}
                    />
                  </label>
                  {audio && (
                    <>
                      <div className="sdp-row">
                        <small>{audio.name}</small>
                        <button
                          className="icon-button"
                          aria-label="Remove audio"
                          onClick={() => {
                            invalidate();
                            setAudio(null);
                          }}
                        >
                          <X size={15} />
                        </button>
                      </div>
                      {demo.steps.some((s) => s.clip?.gain || s.inset?.clip?.gain) && (
                        <label>
                          <input
                            type="checkbox"
                            checked={!!demo.duck}
                            onChange={(e) => update({ duck: e.target.checked })}
                          />{' '}
                          Lower music under clip sound on export
                        </label>
                      )}
                      <label>
                        Volume · {Math.round(volume * 100)}%
                        <input
                          type="range"
                          min={0}
                          max={1}
                          step=".01"
                          value={volume}
                          onChange={(e) => {
                            invalidate();
                            setVolume(+e.target.value);
                          }}
                        />
                      </label>
                    </>
                  )}
                  <small>
                    One mono or stereo track up to 5 minutes and 64 MB. Longer audio fades at the end of the
                    video. Shorter audio ends in silence.
                  </small>
                </>
              )}
              {panel === 'Export' && (
                <>
                  <h3>Finish the video</h3>
                  <small>
                    {demo.steps.length} screens · {total} s ·{' '}
                    {audio ||
                    hasClickAudio(demo) ||
                    demo.steps.some((s) => s.clip?.gain || s.inset?.clip?.gain)
                      ? 'Audio enabled'
                      : 'Silent'}{' '}
                    · 30 fps
                  </small>
                  <label>
                    Resolution
                    <select
                      value={hd ? '1080' : '720'}
                      onChange={(e) => {
                        setHd(e.target.value === '1080');
                        setFile(null);
                        setMessage('');
                      }}
                    >
                      <option value="720">
                        {demo.square ? '720 × 720' : demo.portrait ? '720 × 1280' : '1280 × 720'} · Preview
                      </option>
                      <option value="1080">
                        {demo.square ? '1080 × 1080' : demo.portrait ? '1080 × 1920' : '1920 × 1080'} · Full
                        HD
                      </option>
                    </select>
                  </label>
                  {!storageFailed && (
                    <button className="button" onClick={saveVariants}>
                      Save wide, square and portrait drafts
                    </button>
                  )}
                  <small>
                    Check names, private details and legibility on every screen. Rendering stays in this tab.
                  </small>
                  {total > MAX_TIME ? (
                    <p role="alert">Shorten the demo by {total - MAX_TIME} s. The limit is two minutes.</p>
                  ) : (
                    <button className="button primary" onClick={render}>
                      <Film size={16} />
                      {file ? 'Render again' : 'Render video'}
                    </button>
                  )}
                  {file && result && (
                    <>
                      <video
                        controls
                        playsInline
                        preload="metadata"
                        ref={reviewPlayer}
                        aria-label="Review rendered presentation"
                        src={result}
                      />
                      <a className="button primary" download={file.name} href={result}>
                        <Download size={16} />
                        Download {file.name.endsWith('.mp4') ? 'MP4' : 'WebM'}
                      </a>
                      <button className="button" onClick={saveFrame}>
                        Save current frame as PNG
                      </button>
                      <button
                        className="button"
                        onClick={async () => {
                          if (await mayClose())
                            void run('Opening video in Studio', async () => {
                              if (await onImport(file)) onClose();
                              else
                                throw Error(
                                  'Studio could not import this render. Download your file here and check the local engine.'
                                );
                            });
                        }}
                      >
                        Open as a new recording
                      </button>
                      {dub?.source === file ? (
                        <a
                          className="button"
                          href={mediaUrl('/live/revoice/?upload=' + encodeURIComponent(dub.id))}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Open translation draft ↗
                        </a>
                      ) : (
                        <button
                          type="button"
                          className="button"
                          disabled={!audio && !demo.steps.some((s) => s.clip?.gain || s.inset?.clip?.gain)}
                          onClick={() =>
                            void run('Saving a local dubbing copy', async (signal) => {
                              const form = new FormData();
                              form.append('file', file);
                              const result = await api<{ id: string }>('/api/revoice/uploads', {
                                method: 'POST',
                                body: form,
                                headers: { 'X-Mymio-Revoice': '1' },
                                signal,
                              });
                              signal.throwIfAborted();
                              setDub({ source: file, id: result.id });
                              setMessage('Open the copy in Revoice to select speakers and language.');
                            })
                          }
                        >
                          Prepare for translation
                        </button>
                      )}
                      {onNarrate && file.type.startsWith('video/mp4') && (
                        <button
                          className="button"
                          onClick={async () => {
                            if (!(await mayClose())) return;
                            onNarrate({
                              url: '',
                              localFile: file,
                              name: file.name,
                              script: demoScript(demo).filter(Boolean).join('\n'),
                            });
                            onClose();
                          }}
                        >
                          <Mic size={15} />
                          Narrate in Voiceover
                        </button>
                      )}
                    </>
                  )}
                  <a className="button" download={name + '-chapters.txt'} href={chapters}>
                    Download chapter notes
                  </a>
                  {srt && (
                    <a className="button" download={name + '.srt'} href={captions}>
                      Download screen text · SRT
                    </a>
                  )}
                  <details open={!!notes}>
                    <summary>Publishing notes & web captions</summary>
                    {srt && (
                      <button
                        className="button"
                        onClick={() =>
                          saveFile(new Blob([demoVtt(demo)], { type: 'text/vtt;charset=utf-8' }), '.vtt')
                        }
                      >
                        Download WebVTT
                      </button>
                    )}
                    <small>
                      Check the suggested summary, chapter times and any question and answer pairs before
                      publishing. Edits here last until you leave this presentation.
                    </small>
                    {notesChanged && (
                      <p role="status">The scenes changed. Refresh the notes to update their timing.</p>
                    )}
                    <label>
                      Publishing notes
                      <textarea
                        rows={8}
                        value={notesText}
                        onChange={(e) =>
                          setNotes({ original: notes?.original ?? originalNotes, text: e.target.value })
                        }
                      />
                    </label>
                    <div className="sdp-actions">
                      <button
                        className="button"
                        disabled={!notesText.trim()}
                        onClick={() =>
                          saveFile(new Blob([notesText], { type: 'text/plain;charset=utf-8' }), '-notes.txt')
                        }
                      >
                        Download notes
                      </button>
                      {notes && (
                        <button className="button" onClick={() => setNotes(null)}>
                          Reset to current scenes
                        </button>
                      )}
                    </div>
                  </details>
                  <small>Save draft keeps a separate copy of the editable screens.</small>
                </>
              )}
            </div>
          </div>
        </fieldset>
        <div className="sdp-status" role="status">
          {busy ? (
            <>
              <LoaderCircle className="spin" size={16} />
              {busy}
              {progress !== null && (
                <>
                  <progress value={progress} max={1} />
                  {Math.round(progress * 100)}%
                </>
              )}
              {watching !== null && (
                <>
                  <span> · {watching} captured</span>
                  <button className="button primary" onClick={stopShare}>
                    Finish capture
                  </button>
                </>
              )}
              {busy !== 'Opening video in Studio' && (
                <button className="button" onClick={() => work.current?.abort()}>
                  Cancel
                </button>
              )}
            </>
          ) : error ? (
            <span role="alert">{error}</span>
          ) : problem ? (
            <span role="alert">{problem}</span>
          ) : (
            <>
              {message && <span>{message}</span>}
              <span style={{ marginLeft: 'auto' }}>
                {storageFailed
                  ? 'Local draft storage unavailable. Download before closing.'
                  : !auto
                    ? 'Autosave off · Save a draft before closing.'
                    : writing
                      ? 'Saving…'
                      : file && omitted === file
                        ? 'Edit saved. Download the rendered video before closing.'
                        : savedAt
                          ? 'Autosaved · ' + new Date(savedAt).toLocaleTimeString()
                          : 'Autosave on · Screens stay in this browser.'}
              </span>
            </>
          )}
        </div>
      </div>
    </ChatDialog>
  );
}
