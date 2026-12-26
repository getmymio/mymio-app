import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { Check, ChevronLeft, ChevronRight, Eye, Pause, Pencil, Play, RotateCcw, Scissors, X } from 'lucide-react';
import { BoxFields, LayerEditor, LayoutLibrary } from './studio-clip-layout';
import { ClipEffectsPanel } from './studio-clip-effects';
import { ClipAudioPanel, previewVolume } from './studio-clip-audio';
import { beatMotion, cueTime, drawVignette, motionPanel, pictureFilter } from '@/lib/studio-clip-effects';
import { paintSceneTransition } from '@/lib/studio-clip-transitions';
import { readWork, useWorkSnapshot } from '@/lib/studio-progress';
import { mediaUrl } from '@/lib/api';
import {
  atScene,
  channels,
  clamp,
  cropScene,
  dragBox,
  full,
  layout,
  reframe,
  mergeScenes,
  layouts,
  paintPanel,
  pathFor,
  fixedBox,
  setPoint,
  region,
  sizes,
  trim,
  type Box,
  type Channel,
  type Layout,
  type Panel,
  type Tracking,
  type Ratio,
  type Scene,
  type Spec,
  type ScreenSide,
  screenTimes,
  type Candidate,
  type Batch,
  type Verdict,
} from '@/lib/studio-clip-farm';
import { videoTime, parseVideoTime, type VideoSource } from '@/lib/studio-video';
import { paintReplay, ReplayPanel, useReplay } from './studio-clip-chat';
import { SubtitlePanel } from './studio-clip-subtitle-panel';
import { ClipScreens } from './studio-clip-screens';
import { paintSubtitles } from '@/lib/studio-clip-caption-paint';
import { trimSubtitleLines, type SubtitleStyle } from '@/lib/studio-clip-subtitles';

const sections = ['Cut', 'Layout', 'Regions', 'Effects', 'Audio', 'Chat', 'Subtitles', 'Screens'] as const;
type Section = typeof sections[number];

export function Shape({ format, set }: { format: Ratio; set: (f: Ratio) => void }) {
  return (
    <div className="cf-row cf-shape">
      {(['vertical', 'landscape', 'square'] as Ratio[]).map((f, i) => (
        <button key={f} aria-pressed={format === f} onClick={() => set(f)}>
          <i style={{ aspectRatio: sizes[f].join('/') }} />
          {['9:16', '16:9', '1:1'][i]}
        </button>
      ))}
    </div>
  );
}
export function Presets({
  format,
  choice,
  select,
  auto = false,
}: {
  format: Ratio;
  choice: string;
  select: (k: Layout | 'auto') => void;
  auto?: boolean;
}) {
  const names = Object.keys(layouts) as Layout[];
  return (
    <div className="cf-presets">
      {auto && (
        <button aria-pressed={choice === 'auto'} onClick={() => select('auto')}>
          <Eye size={20} />
          Automatic
        </button>
      )}
      {names.map((key) => (
        <button key={key} aria-pressed={choice === key} onClick={() => select(key)}>
          <svg aria-hidden viewBox="0 0 56 40">
            {layout(key, format).map((p, i) => (
              <rect
                key={i}
                rx="2"
                x={p.x * 56 + 1}
                y={p.y * 40 + 1}
                width={p.w * 56 - 2}
                height={p.h * 40 - 2}
                className={'cf-' + p.source}
              />
            ))}
            {key === 'fit' && <rect width="46" height="17" x="5" y="11" fill="#1e252e" />}
          </svg>
          {layouts[key]}
        </button>
      ))}
    </div>
  );
}
function TimeField({
  label,
  value,
  onApply,
}: {
  label: string;
  value: number;
  onApply: (n: number) => void;
}) {
  const [text, write] = useState(videoTime(value, true));
  useEffect(() => write(videoTime(value, true)), [value]);
  return (
    <label>
      {label}
      <input
        value={text}
        onChange={(e) => write(e.target.value)}
        onBlur={() => {
          onApply(parseVideoTime(text));
          write(videoTime(value, true));
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
      />
    </label>
  );
}
function Frame({ box, active = false }: { box: Box; active?: boolean }) {
  return (
    <span
      className={'cf-outline' + (active ? ' selected' : '')}
      style={{
        left: box.x * 100 + '%',
        top: box.y * 100 + '%',
        width: box.w * 100 + '%',
        height: box.h * 100 + '%',
      }}
    >
      {active && ['nw','ne','sw','se'].map(corner=><i key={corner} data-corner={corner} />)}
    </span>
  );
}
function pos(e: PointerEvent) {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
}
const two = (v: number) => Math.round(v * 1000) / 1000;
const code = (v: number) => videoTime(v, true);
type Props = {
  source: VideoSource;
  clip: Candidate;
  data: Batch;
  spec: Spec;
  change: (s: Spec) => void;
  reset: () => void;
  decide: (status: Verdict) => void;
  track: (box?: Box, options?: Tracking) => void;
  locked: boolean;
  dirty: boolean;
  currentTitle: string;
  titleDraft: string | null;
  titleOnly: boolean;
  rename: (title: string | null) => void;
  save: () => void;
  copy: () => void;
  copyEffects: () => void;
  copySubtitles: (style: SubtitleStyle) => void;
  copyScreen: (side: ScreenSide) => void;
  uploadScreen: (file: File, side: ScreenSide) => void;
  allowCopy: boolean;
  proxy?: { url: string; offset: number };
  makeProxy: () => void;
};
export function ClipCut({
  source,
  clip,
  data,
  spec,
  change,
  reset,
  decide,
  track,
  locked,
  dirty,
  currentTitle,
  titleDraft,
  titleOnly,
  rename,
  save,
  copy,
  copyEffects,
  copySubtitles,
  copyScreen,
  uploadScreen,
  allowCopy,
  proxy,
  makeProxy,
}: Props) {
  const offset = proxy?.offset ?? 0;
  const suggestion = clip.suggested_title ?? clip.title;
  const playbackUrl = mediaUrl(proxy?.url || source.media_url);
  const video = useRef<HTMLVideoElement>(null),
    canvas = useRef<HTMLCanvasElement>(null);
  const key = source.id + ':farm:' + data.id + ':' + clip.id;
  const [saved] = useState(() =>
    readWork(
      key,
      { time: spec.start, tab: 'Cut', view: false, repeat: true, area: 'camera', selected: 0 },
      (v) =>
        Number.isFinite(v?.time) &&
        sections.includes(v.tab as Section) &&
        Object.hasOwn(channels, v.area) &&
        Number.isInteger(v.selected)
    )
  );
  const [time, seekTo] = useState(clamp(saved.time, spec.start, spec.end)),
    [playing, playState] = useState(false),
    [repeat, loop] = useState(saved.repeat !== false);
  const [subtitleLane, setSubtitleLane] = useState<HTMLDivElement | null>(null);
  const [tab, select] = useState<Section>(saved.tab as Section),
    [view, setView] = useState(saved.view === true);
  const screens = tab === 'Screens';
  const [before,compare]=useState(false);
  const bypass=tab==='Effects' && before;
  const hasMotion=beatMotion(spec.effects);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [transport, setTransport] = useState<HTMLDivElement | null>(null);
  const sequenceButton = useRef<HTMLButtonElement>(null);
  const chatFeed = useReplay(source.id, spec.chat?.version, tab === 'Chat');
  const messages = spec.chat && chatFeed.data?.version === spec.chat.version ? chatFeed.data.entries : undefined;
  const subtitles = useMemo(() => spec.subtitles?.enabled ? {
    ...spec.subtitles,
    lines: trimSubtitleLines(spec.subtitles.lines, spec.start, spec.end),
  } : null, [spec.subtitles, spec.start, spec.end]);
  const [area, choose] = useState<Channel>(saved.area as Channel),
    [selection, index] = useState(saved.selected);
  const selected=clamp(selection,0,spec.panels.length-1);
  const [smoothing,smooth]=useState(.4);
  const [scope,setScope]=useState<'scene'|'clip'>('scene');
  useWorkSnapshot(key, { time, tab, view, repeat, area, selected });
  const [draft, setDraft] = useState<Box | null>(null),
    [error, fail] = useState(''),
    [unsupported, cantPlay] = useState(false);
  const start = useRef<{
    x: number;
    y: number;
    mode: 'crop' | 'resize' | 'move';
    corner?:string;
    base: Panel;
    idx: number;
  } | null>(null);
  const editing = tab === 'Regions',
    original = (view && !screens && tab!=='Effects') || editing;
  const { min_seconds: min, max_seconds: max } = data.settings;
  const current = atScene(spec.scenes, time),
    scene = spec.scenes[current];
  const editingPanel = spec.panels[Math.min(selected, spec.panels.length - 1)];
  const [width, height] = original ? [source.width, source.height] : sizes[spec.format];
  const scale = original ? Math.min(1, 1280 / width, 720 / height) : 1;
  const missingAt = (s: Scene) => [
    ...new Set(spec.panels.filter(p => !(p.source==='chat' && spec.chat) && !region(s,p.source,s.start,p.follow)).map(p=>p.source)),
  ];
  const missingScene = missingAt(scene).length ? current : spec.scenes.findIndex((s) => missingAt(s).length);
  const missing = missingScene < 0 ? [] : missingAt(spec.scenes[missingScene]);
  const points=pathFor(scene,area)??[];
  const activePath=points.length>0;
  const camera=area==='camera'||area==='camera2';
  const trackingStart=scope==='scene'?scene.start:spec.start;
  const previousPoint=points.findLast(p=>p.time<time-.002);
  const nextPoint=points.find(p=>p.time>time+.002);
  const keyHere=points.find(p=>Math.abs(p.time-time)<=.00201);
  const picked = region(scene, area, time);
  const canSplit = scene.end-time>=.2 && time-scene.start>=.2 && spec.scenes.length<48;
  function splitScene() {
    if(!canSplit) return;
    pause();
    const next=spec.scenes.slice();
    next.splice(current,1,cropScene(scene,scene.start,time),cropScene(scene,time,scene.end));
    changeScenes(next);
  }
  const timed = useMemo(() => data.cues?.filter((c) => c.start < spec.end && c.end > spec.start),
    [data.cues, spec.start, spec.end]);
  const choice = (Object.keys(layouts) as Layout[]).find(
    (k) =>
      layout(k, spec.format).every((p, i) =>
        Object.keys(p).every((a) => spec.panels[i]?.[a as keyof Panel] === p[a as keyof Panel])
      ) && layout(k, spec.format).length === spec.panels.length
  );
  const seek = (n: number) => {
    const t = clamp(n, spec.start, Math.max(spec.start, spec.end - 0.002));
    if (video.current) video.current.currentTime = t - offset;
    seekTo(t);
  };
  const lineEnd = useRef<number|null>(null);
  const pause = () => { lineEnd.current=null; video.current?.pause(); };
  function playLine(start:number,end:number) {
    const v=video.current;
    if(!v || unsupported || locked) return;
    setView(false);
    seek(start);
    lineEnd.current=end;
    v.play().catch(() => {
      lineEnd.current=null;
      if (v===video.current && v.error) unavailable();
    });
  }
  const unavailable = () => {
    pause();
    playState(false);
    cantPlay(true);
  };
  function toggle() {
    const v = video.current;
    if (!v || unsupported || document.hidden) return;
    lineEnd.current=null;
    if (!v.paused) {
      v.pause();
      return;
    }
    if (v.currentTime + offset < spec.start || v.currentTime + offset >= spec.end - 0.04) seek(spec.start);
    v.play().catch(() => {
      if (v === video.current && v.error) unavailable();
    });
  }
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    let frame = 0,
      last = 0;
    const filter=pictureFilter(bypass?undefined:spec.effects);
    const level = () => {
      const volume=previewVolume(spec,v.currentTime+offset);
      if(v.volume!==volume) v.volume=volume;
    };
    const draw = () => {
      level();
      const el = canvas.current,
        ctx = el?.getContext('2d');
      if (!ctx || !el || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return;
      const t = v.currentTime + offset,
        s = spec.scenes[atScene(spec.scenes, t)];
      ctx.fillStyle = 'black';
      ctx.fillRect(0, 0, el.width, el.height);
      if (original) ctx.drawImage(v, 0, 0, el.width, el.height);
      else {
        const preview=tab==='Layout' && draft
          ? {...spec,panels:spec.panels.map((p,i)=>i===selected?{...p,...draft}:p)} : spec;
        const chatLayer=preview.panels.findIndex(p=>p.source==='chat');
        for (const [i,p] of preview.panels.entries()) {
          if (p.source === 'chat' && spec.chat) {
            ctx.fillStyle = 'black';
            ctx.fillRect(p.x*el.width,p.y*el.height,p.w*el.width,p.h*el.height);
            if(messages && i===chatLayer) paintReplay(ctx,preview,messages,t,chatFeed.emotes);
          } else {
            const apply=!bypass && p.source!=='chat' && spec.effects;
            if(apply && filter!=='none') ctx.filter=filter;
            paintPanel(ctx,v,apply ? motionPanel(p,spec,t) : p,region(s,p.source,t,p.follow)??full);
            if(apply && filter!=='none') ctx.filter='none';
            if(apply && spec.effects?.vignette) drawVignette(ctx,p,spec.effects.vignette);
          }
        }
        if (messages && chatLayer<0) paintReplay(ctx,spec,messages,t,chatFeed.emotes);
        if(!bypass) paintSceneTransition(ctx,spec,t);
        if (subtitles) paintSubtitles(ctx, subtitles, t);
      }
    };
    const tick = () => {
      if (lineEnd.current !== null && !v.seeking && v.currentTime + offset >= lineEnd.current) {
        const end=lineEnd.current;
        lineEnd.current=null;
        v.pause();
        v.currentTime = Math.max(0, end-offset);
        seekTo(end);
        return;
      }
      if (v.currentTime + offset >= spec.end - 0.008 && !v.seeking) {
        if (repeat && !screens && !v.paused) {
          v.currentTime = spec.start - offset;
        } else {
          v.pause();
          seekTo(spec.end);
          return;
        }
      }
      if (!v.seeking) draw();
      if (performance.now() - last > 65) {
        last = performance.now();
        seekTo(v.currentTime + offset);
      }
      if (!v.paused) frame = requestAnimationFrame(tick);
    };
    const run = () => {
      cancelAnimationFrame(frame);
      tick();
    };
    const settle = () => {
      draw();
      seekTo(v.currentTime + offset);
    };
    v.addEventListener('play', run);
    v.addEventListener('seeked', settle);
    v.addEventListener('loadeddata', draw);
    if (!v.paused) run();
    else draw();
    return () => {
      cancelAnimationFrame(frame);
      v.removeEventListener('play', run);
      v.removeEventListener('seeked', settle);
      v.removeEventListener('loadeddata', draw);
    };
  }, [spec, original, repeat, proxy, messages, chatFeed.emotes, subtitles, screens, draft, selected, tab, bypass]);
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    playState(!v.paused);
    cantPlay(!!v.error || (v.readyState >= 2 && (!v.videoWidth || !v.videoHeight)));
    // Hidden tabs can suspend the animation loop that enforces the cut boundary.
    const pauseHidden = () => {
      if (document.hidden) v.pause();
    };
    document.addEventListener('visibilitychange', pauseHidden);
    return () => {
      v.pause();
      document.removeEventListener('visibilitychange', pauseHidden);
    };
  }, [playbackUrl]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.repeat ||
        locked ||
        !(e.target instanceof HTMLElement) ||
        e.target.closest('input,select,textarea,summary,[contenteditable]')
      )
        return;
      if (e.code === 'Space' && !e.target.closest('button')) {
        if (screens) sequenceButton.current?.click();
        else toggle();
      }
      else if (!screens && e.key === 'ArrowRight') seek(time + 1);
      else if (!screens && e.key === 'ArrowLeft') seek(time - 1);
      else if (e.key.toLowerCase() === 'a') decide('accepted');
      else if (e.key.toLowerCase() === 'r') decide('rejected');
      else return;
      e.stopPropagation();
      e.preventDefault();
    }
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  });
  function editRange(a: number, b: number) {
    if (
      !Number.isFinite(a + b) ||
      a < 0 ||
      b > source.duration + 0.001 ||
      b - a < min - 0.001 ||
      b - a > max + 0.001 ||
      a >= spec.end ||
      b <= spec.start
    ) {
      fail('Keep this cut inside the stream and between ' + min + ' and ' + max + ' seconds.');
      return;
    }
    if (a === spec.start && b === spec.end) return;
    pause();
    fail('');
    change(trim(spec, a, b));
    seekTo(a);
    if (video.current) video.current.currentTime = Math.max(0, a - offset);
  }
  function setScene(s: Scene) {
    change({ ...spec, scenes: spec.scenes.map((x, i) => (i === current ? s : x)) });
  }
  function changeScenes(scenes:Scene[]) {
    for (const source of ['camera','camera2','object'] as const) {
      if(scenes.reduce((n,s)=>n+(pathFor(s,source)?.length??0),0)>1200) {
        fail(channels[source]+' has too many points. Remove a keyframe before changing scenes.');
        return;
      }
    }
    fail('');
    change({...spec,scenes});
  }
  function setRegion(box?: Box) {
    if(activePath && box) correctPoint(box);
    else setScene(fixedBox(scene,area,box));
  }
  function correctPoint(box?:Box) {
    pause();
    if(!keyHere && box && spec.scenes.reduce((n,s)=>n+(pathFor(s,area)?.length??0),0)>=1200) {
      fail('This track has 1,200 points. Remove one before adding another.');
      return;
    }
    fail('');
    setScene(setPoint(scene,area,keyHere?.time??time,box));
  }
  function editPanel(p: Partial<Panel>, idx = selected) {
    change({ ...spec, panels: spec.panels.map((x, i) => (idx === i ? { ...x, ...p } : x)) });
  }
  function begin(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || locked) return;
    if (screens) {
      sequenceButton.current?.click();
      return;
    }
    const { x, y } = pos(e);
    let idx = selected;
    const corner=(e.target as HTMLElement).dataset.corner;
    if (!editing) {
      if (tab !== 'Layout' || original) {
        toggle();
        return;
      }
      if(!corner) idx = spec.panels.findLastIndex((p) => x >= p.x && y >= p.y && x <= p.x + p.w && y <= p.y + p.h);
      if (idx < 0) return;
      index(idx);
    }
    pause();
    e.currentTarget.setPointerCapture(e.pointerId);
    const base = editing&&picked ? {...editingPanel,...picked} : spec.panels[idx] ?? editingPanel;
    const inside = picked && (picked.w < 1 || picked.h < 1) &&
      x >= picked.x && y >= picked.y && x <= picked.x + picked.w && y <= picked.y + picked.h;
    start.current = {
      x,
      y,
      idx,
      base,
      corner,
      mode: corner?'resize':editing && (!inside || e.altKey) ? 'crop' : 'move',
    };
  }
  function move(e: PointerEvent<HTMLDivElement>, end = false) {
    const a = start.current;
    if (!a || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const b = pos(e),
      p = a.base;
    const rect:Box =
      a.mode === 'crop'
        ? { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
        : dragBox(p,b.x-a.x,b.y-a.y,a.corner,e.shiftKey);
    if (!end) {
      setDraft(rect);
      return;
    }
    start.current = null;
    setDraft(null);
    if (Math.hypot(b.x-a.x,b.y-a.y)<=.003) return;
    if (editing) {
      if (rect.w >= .01 && rect.h >= .01) setRegion(rect);
    } else editPanel(rect, a.idx);
  }
  const seconds = two(spec.end - spec.start);
  const box = draft ?? (editing ? picked : editingPanel);
  const human = spec.scenes.length > 1 ? 'Scene ' + (current + 1) + ' of ' + spec.scenes.length : 'One scene';
  const segment = timed?.find((c) => time >= c.start && time < c.end);
  function jump(n: number) {
    pause();
    seek(spec.scenes[n].start);
  }
  return (
    <>
      <section className="cf-player">
        <div className="cf-row cf-between">
          <strong>{screens ? 'Finished sequence' : bypass ? 'Before effects' : human}</strong>
          {screens ? <small>{screenTimes(spec).total}s total</small> : <span className="cf-row">
            {!editing && tab!=='Effects' && (
              <button aria-pressed={view} onClick={() => setView(!view)}>
                {view ? 'Show clip' : 'Show source'}
              </button>
            )}
            <button aria-pressed={repeat} onClick={() => loop(!repeat)}>
              Loop
            </button>
          </span>}
        </div>
        <div className="cf-stage" ref={setStage}>
          <video
            ref={video}
            key={playbackUrl}
            playsInline
            preload="auto"
            src={playbackUrl}
            onPlay={() => playState(true)}
            onPause={() => playState(false)}
            onEnded={() => {
              if(lineEnd.current!==null) {lineEnd.current=null;return;}
              if (repeat && !screens && !document.hidden) {
                seek(spec.start);
                void video.current?.play().catch(() => {});
              }
            }}
            onLoadedMetadata={() => seek(time)}
            onLoadedData={({ currentTarget: v }) => {
              if (!v.videoWidth || !v.videoHeight) unavailable();
            }}
            onError={unavailable}
          />
          {!unsupported ? (
            <div
              className={'cf-picture' + (editing ? ' draw' : tab === 'Layout' && !original ? ' arrange' : '')}
              style={{
                aspectRatio: width + '/' + height,
                width: 'min(100cqw, ' + (100 * width) / height + 'cqh)',
              }}
              onPointerDown={begin}
              onPointerMove={(e) => move(e)}
              onPointerUp={(e) => move(e, true)}
              onPointerCancel={() => {
                start.current = null;
                setDraft(null);
              }}
            >
              <canvas
                ref={canvas}
                width={Math.round(width * scale)}
                height={Math.round(height * scale)}
                aria-label={original ? 'Source picture' : 'Clip preview'}
              />
              {editing &&
                (Object.keys(channels) as Channel[]).map(k=>{
                  const other=region(scene,k,time);
                  return k!==area && other && (k!=='screen'||scene.regions.screen) && <Frame key={k} box={other}/>;
                })}
              {box && (editing || (tab === 'Layout' && !original)) && <Frame box={box} active />}
            </div>
          ) : (
            <div className="cf-unavailable">
              {proxy ? 'The preview could not play. Try again or use a browser with H.264 and AAC support.'
                : 'This browser can’t play the source video.'}
              <button disabled={locked} onClick={makeProxy}>
                {proxy ? 'Retry compatible preview' : 'Prepare compatible preview'}
              </button>
            </div>
          )}
        </div>
        {tab==='Subtitles' && subtitles && <div ref={setSubtitleLane} className="cf-sub-lane"/>}
        {screens ? <div ref={setTransport} /> : <>
        <div className="cf-row cf-control">
          <button aria-label={playing ? 'Pause clip' : 'Play clip'} disabled={unsupported} onClick={toggle}>
            {playing ? <Pause size={17} /> : <Play size={17} />}
          </button>
          <span title="Elapsed clip time">{videoTime(time-spec.start,true)}</span>
          <div className="cf-ruler">
            <input
              type="range"
              aria-label="Clip position"
              min={spec.start}
              max={spec.end}
              step=".01"
              value={clamp(time, spec.start, spec.end)}
              onChange={(e) => {lineEnd.current=null;seek(+e.target.value);}}
            />
            {spec.scenes.slice(1).map((s) => (
              <i key={s.start} style={{ left: ((s.start - spec.start) / seconds) * 100 + '%' }} />
            ))}
            {hasMotion && <span className="cf-cue" title="Motion peak" style={{left:(cueTime(spec)-spec.start)/seconds*100+'%'}}/>}
            {clip.peak > spec.start && clip.peak < spec.end && (
              <b style={{ left: ((clip.peak - spec.start) / seconds) * 100 + '%' }} />
            )}
          </div>
          <span title="Clip duration">{code(seconds)}</span>
        </div>
        <div className="cf-row cf-between">
          <small>
            Recording · {code(time)}
          </small>
          <button
            onClick={() => {
              pause();
              seek(clip.peak);
            }}
            disabled={clip.peak < spec.start || clip.peak > spec.end}
          >
            Go to highlight
          </button>
        </div>
        </>}
        {!!missing.length && tab !== 'Regions' && !screens && (
          <button
            className="cf-missing"
            onClick={() => {
              choose(missing[0]);
              jump(missingScene);
              select('Regions');
            }}
          >
            Scene {missingScene + 1} uses the screen for {missing.map((k) => channels[k]).join(', ')}. Set
            region
          </button>
        )}
        {source.has_audio && !proxy && !unsupported && !screens && tab!=='Audio' && (
          <button className="cf-wide" disabled={locked} onClick={makeProxy}>
            Browser audio · Preview selected track {spec.audio_track + 1}
          </button>
        )}
        {proxy && !unsupported && !screens && (
          <small role="status">
            Compatible preview{source.has_audio && ' · Track ' + (spec.audio_track + 1)} · Export uses the original
          </small>
        )}
        <div className="cf-row cf-decide">
          <button
            className="cf-no"
            onClick={() => decide('rejected')}
            disabled={locked}
            aria-keyshortcuts="R"
          >
            <X size={16} />
            Reject <kbd>R</kbd>
          </button>
          <button
            className="cf-yes"
            onClick={() => decide('accepted')}
            disabled={locked}
            aria-keyshortcuts="A"
          >
            <Check size={16} />
            Accept <kbd>A</kbd>
          </button>
        </div>
      </section>
      <aside className="cf-detail">
        <div className="cf-row cf-tabs">
          {sections.map((t) => (
            <button
              key={t}
              aria-pressed={tab === t}
              title={t === 'Screens' ? 'Intro and outro screens' : undefined}
              onClick={() => {
                if (t === tab) return;
                if (t === 'Screens' || screens) pause();
                select(t);
                compare(false);
                lineEnd.current=null;
                setView(false);
                fail('');
              }}
            >
              {t}
            </button>
          ))}
        </div>
        <div className="cf-scroll" key={tab}>
          {error && <p role="alert">{error}</p>}
          {tab==='Effects' && <ClipEffectsPanel key={playbackUrl} spec={spec} time={time} peak={clip.peak} change={change}
            video={video} play={playLine} canSplit={canSplit} split={splitScene} copy={allowCopy?copyEffects:undefined}
            compare={before} setCompare={compare}/>}
          {tab==='Audio' && <ClipAudioPanel source={source} spec={spec} change={change} proxy={!!proxy}
            makeProxy={makeProxy} locked={locked}/>}
          {screens && (
            <ClipScreens
              source={source.id} spec={spec} title={currentTitle}
              video={video} offset={offset} unavailable={unsupported} locked={locked}
              stage={stage} transport={transport} playButton={sequenceButton}
              change={change} upload={uploadScreen} copy={allowCopy ? copyScreen : undefined}
            />
          )}
          {tab !== 'Chat' && spec.chat && chatFeed.error && <p role="alert">Open Chat to restore replay or turn it off.</p>}
          {tab === 'Subtitles' && (
            <SubtitlePanel
              spec={spec} cues={timed ?? []} time={time} locked={locked}
              play={unsupported ? undefined : playLine}
              lane={subtitleLane}
              jump={t => { pause(); setView(false); seek(t); }}
              set={subtitles => { setView(false); change({...spec, subtitles}); }}
              copy={allowCopy ? copySubtitles : undefined}
            />
          )}
          {tab === 'Chat' && (
            <ReplayPanel source={source.id} value={spec.chat} feed={chatFeed} set={chat=>change({...spec,chat})}
              start={spec.start} end={spec.end} playhead={time} panel={spec.panels.some(p=>p.source==='chat')}
              jump={t=>{pause();seek(t);}}/>
          )}
          {tab === 'Cut' && (
            <>
              <div className="cf-clip-title">
                {titleDraft === null ? (
                  <>
                    <div className="cf-row cf-between">
                      <small>{clip.title === suggestion ? 'Suggested title' : 'Clip title'}</small>
                      <button disabled={locked} onClick={() => rename(clip.title)}>
                        <Pencil size={14} aria-hidden="true"/> Edit title
                      </button>
                    </div>
                    <h3>{clip.title}</h3>
                  </>
                ) : (
                  <>
                    <label>
                      Clip title
                      <textarea rows={2} maxLength={84} value={titleDraft} autoFocus disabled={locked}
                        placeholder={suggestion} onChange={e => rename(e.target.value)}
                        onKeyDown={e => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === 'Escape' || e.key === 'Enter') {
                            e.preventDefault();
                            e.stopPropagation();
                            if (e.key === 'Enter' && dirty) save();
                            else rename(null);
                          }
                        }}/>
                    </label>
                    <div className="cf-row cf-wrap">
                      <button disabled={locked || titleDraft === suggestion} title={suggestion}
                        onClick={() => rename(suggestion)}>
                        <RotateCcw size={14} aria-hidden="true"/> Use suggestion
                      </button>
                      <button disabled={locked} onClick={() => rename(null)}>Cancel</button>
                      <small>{titleDraft.trim() ? titleDraft.length + '/84' : 'Using suggestion'}</small>
                    </div>
                  </>
                )}
              </div>
              <p>{clip.reason}</p>
              {clip.chat_peak && <div className="cf-row cf-wrap" aria-label="Twitch highlights">
                {([['Moment',clip.chat_peak.time],['Chat reaction',clip.chat_peak.chat_time]] as const).map(([label,at])=>
                  <button key={label} disabled={at < spec.start || at >= spec.end} onClick={()=>{pause();seek(at);}}>
                    {label} · {videoTime(at)}
                  </button>)}
              </div>}
              {!!clip.voice_emotions?.length && (
                <div className="cf-row cf-wrap" aria-label="Estimated voice expression">
                  {clip.voice_emotions.filter(m=>m.start<spec.end && m.end>spec.start).slice(0,6).map((m,i)=>
                    <button key={i} title="Jump to estimated vocal expression" onClick={()=>{pause();seek(m.start);}}>
                      {m.label} · {videoTime(m.start)}
                    </button>)}
                </div>
              )}
              <div className="cf-signals">
                {clip.signals.map((s, i) => (
                  <span key={i}>{s}</span>
                ))}
              </div>
              <div className="cf-times">
                <TimeField label="Start" value={spec.start} onApply={(v) => editRange(v, spec.end)} />
                <TimeField label="End" value={spec.end} onApply={(v) => editRange(spec.start, v)} />
                <button onClick={() => editRange(two(time), spec.end)}>Start here</button>
                <button onClick={() => editRange(spec.start, two(time))}>End here</button>
              </div>
              <small>
                {min}–{max} seconds · Arrow keys move 1 second
              </small>
              {!!timed?.length && (
                <>
                  <h4>Transcript</h4>
                  <div className="cf-script">
                    {timed.map((c, i) => (
                      <button key={i} aria-current={segment === c} onClick={() => seek(c.start)}>
                        <time>{videoTime(c.start)}</time>
                        {c.text}
                      </button>
                    ))}
                  </div>
                </>
              )}
              {clip.warnings.map((w) => (
                <p key={w}>{w}</p>
              ))}
            </>
          )}
          {tab === 'Layout' && (
            <>
              <Shape
                format={spec.format}
                set={(format) => {
                  const panels=choice ? reframe(choice,format,spec.panels) : spec.panels;
                  setView(false);
                  change({ ...spec, format, panels });
                  index(0);
                }}
              />
              <details open className="cf-preset-bank">
                <summary>Layout presets · {choice ? layouts[choice] : 'Custom'}</summary>
                <Presets
                format={spec.format}
                choice={choice ?? ''}
                select={(key) => {
                  if (key !== 'auto') {
                    setView(false);
                    change({ ...spec, panels: reframe(key, spec.format,spec.panels) });
                    index(0);
                  }
                }}
              />
              </details>
              <LayerEditor panels={spec.panels} selected={selected} format={spec.format} scene={scene} replay={!!spec.chat}
                select={index} commit={panels=>change({...spec,panels})} setup={channel=>{
                  pause(); choose(channel); setView(false); select('Regions'); jump(current);
                }}/>
              <LayoutLibrary save={{format:spec.format,panels:spec.panels}} apply={({panels,format})=>{
                change({...spec,panels,format}); index(0);setView(false);
              }}/>
              {allowCopy && (
                <button className="cf-wide" onClick={copy} disabled={locked}>
                  Use layout for other unreviewed clips
                </button>
              )}
            </>
          )}
          {tab === 'Regions' && (
            <>
              <div className="cf-row cf-between">
                <button
                  aria-label="Previous scene"
                  disabled={current === 0}
                  onClick={() => jump(current - 1)}
                >
                  <ChevronLeft size={16} />
                </button>
                <strong>{human}</strong>
                <button
                  aria-label="Next scene"
                  disabled={current === spec.scenes.length - 1}
                  onClick={() => jump(current + 1)}
                >
                  <ChevronRight size={16} />
                </button>
              </div>
              <p>
                {code(scene.start)} – {code(scene.end)}
              </p>
              <h4>Draw on the original picture</h4>
              <div className="cf-row cf-wrap">
                {(Object.keys(channels) as Channel[]).map((k) => (
                  <button key={k} aria-pressed={area === k} onClick={() => choose(k)}>
                    {channels[k]}
                    {(scene.regions[k] || !!pathFor(scene,k)?.length) && <Check size={13} />}
                  </button>
                ))}
              </div>
              <p>
                {activePath
                  ? 'Drag the box or a corner to correct this frame. Hold Alt and drag to redraw.'
                  : picked && (picked.w < 1 || picked.h < 1)
                    ? 'Drag the box to move it. Resize from a corner or hold Alt and drag to redraw.'
                  : 'Drag around ' +
                    channels[area].toLowerCase() +
                    ' to correct this scene. Layout uses the box on every frame until the next cut.'}
              </p>
              {(camera || area==='object') && <>
                <div className="cf-tracking">
                  <div className="cf-row cf-between">
                    <h4>{camera?channels[area]:'Object'} tracking</h4>
                    <span>{activePath?points.length+' points':picked?'Fixed':'Draw a box'}</span>
                  </div>
                  {spec.scenes.length>1 && <label>Track across
                    <select value={scope} onChange={e=>setScope(e.target.value as typeof scope)}>
                      <option value="scene">Current scene</option><option value="clip">Whole clip</option>
                    </select>
                  </label>}
                  {camera && <label>Tracking smoothing · {Math.round(smoothing*100)}%
                    <input aria-label="Tracking smoothing" type="range" min={0} max={1} step={.05} value={smoothing} onChange={e=>smooth(+e.target.value)}/>
                    <small>Higher values soften jitter on the next tracking run.</small>
                  </label>}
                  <small>Start on the first frame. Include a little background around the subject. Tracking saves your draft.</small>
                  <div className="cf-row cf-wrap">
                    <button onClick={()=>{pause();seek(trackingStart)}}>Go to first frame</button>
                    <button className="cf-yes" disabled={locked||Math.abs(time-trackingStart)>.06||!picked||(scope==='scene'&&scene.end-scene.start<.5)}
                      onClick={()=>{pause();track(picked,{channel:area,scene_index:scope==='scene'?current:undefined,...(camera&&{smoothing})});}}>
                      {camera?'Track '+channels[area]:'Track selected object'}
                    </button>
                  </div>
                  {scope==='scene' && scene.end-scene.start<.5 && <small>Scenes under half a second need a fixed box or manual keyframes.</small>}
                  {activePath && <div className="cf-row cf-between">
                    <button aria-label="Previous keyframe" disabled={!previousPoint} onClick={()=>{pause();if(previousPoint)seek(previousPoint.time)}}><ChevronLeft size={15}/></button>
                    <strong>{code(time)}</strong>
                    <button aria-label="Next keyframe" disabled={!nextPoint} onClick={()=>{pause();if(nextPoint)seek(Math.min(nextPoint.time,scene.end-.001))}}><ChevronRight size={15}/></button>
                  </div>}
                  <div className="cf-row cf-wrap">
                    <button disabled={!picked} onClick={()=>correctPoint(keyHere?undefined:picked)}>{keyHere?'Remove keyframe':'Add keyframe'}</button>
                    {activePath && <button onClick={()=>setScene(fixedBox(scene,area,picked))}>Freeze here</button>}
                    <button onClick={()=>{pause();setView(false);select('Layout')}}>View layout</button>
                  </div>
                  {clip.warnings.map(w=><small key={w} role="status">{w}</small>)}
                </div>
              </>}
              <details><summary>Source box · position and size</summary>
                <BoxFields label="Source" box={picked??full} set={setRegion}/>
                {!picked && <button onClick={()=>setRegion({x:.25,y:.25,w:.5,h:.5})}>Insert centered box</button>}
              </details>
              <div className="cf-row cf-wrap">
                <button onClick={() => setRegion()} disabled={!picked}>
                  Clear box
                </button>
                <button
                  disabled={!picked || spec.scenes.length < 2}
                  onClick={() => {
                    if (!picked) return;
                    change({
                      ...spec,
                      scenes: spec.scenes.map((s) => fixedBox(s,area,picked)),
                    });
                  }}
                >
                  Use box in all scenes
                </button>
                <button
                  disabled={!canSplit}
                  onClick={splitScene}
                >
                  <Scissors size={14} />
                  Split scene here
                </button>
                <button
                  disabled={current === 0}
                  onClick={() => {
                    const next = spec.scenes.slice();
                    next.splice(current - 1, 2, mergeScenes(next[current - 1],scene));
                    changeScenes(next);
                  }}
                >
                  Merge into previous
                </button>
              </div>
              <h4>Automatic framing</h4>
              <p>Detect all scenes again resets your region edits. Your cut and layout stay the same.</p>
              <button className="cf-wide" disabled={locked} onClick={() => track()}>
                Detect all scenes again
              </button>
            </>
          )}
        </div>
        <div className="cf-row cf-between">
          {(tab==='Cut'||tab==='Layout'||tab==='Regions') && <button
            onClick={() => {
              pause();
              reset();
              seekTo(clip.start);
              index(0);
              fail('');
              if (video.current) video.current.currentTime = Math.max(0, clip.start - offset);
            }}
          >
            Reset cut & layout
          </button>}
          {dirty && !titleOnly && clip.status==='accepted' && <small className="cf-warn" role="status">Accept again to export edits</small>}
          <button className="cf-save" disabled={!dirty || locked} onClick={save}>
            {titleOnly ? 'Save title' : 'Save draft'}
          </button>
        </div>
      </aside>
    </>
  );
}
