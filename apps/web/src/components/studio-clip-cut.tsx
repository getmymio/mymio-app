import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Check, ChevronLeft, ChevronRight, Eye, Pause, Play, Plus, Scissors, Trash2, X } from 'lucide-react';
import { readWork, useWorkSnapshot } from '@/lib/studio-progress';
import { mediaUrl } from '@/lib/api';
import {
  atScene,
  channels,
  clamp,
  cropScene,
  full,
  layout,
  layouts,
  paintPanel,
  panel,
  region,
  sizes,
  trim,
  type Box,
  type Channel,
  type Layout,
  type Panel,
  type Ratio,
  type Scene,
  type Spec,
  type Candidate,
  type Batch,
  type Verdict,
} from '@/lib/studio-clip-farm';
import { videoTime, parseVideoTime, type VideoSource } from '@/lib/studio-video';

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
    />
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
  track: (box?: Box) => void;
  locked: boolean;
  dirty: boolean;
  save: () => void;
  copy: () => void;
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
  save,
  copy,
  allowCopy,
  proxy,
  makeProxy,
}: Props) {
  const offset = proxy?.offset ?? 0;
  const video = useRef<HTMLVideoElement>(null),
    canvas = useRef<HTMLCanvasElement>(null);
  const key = source.id + ':farm:' + data.id + ':' + clip.id;
  const [saved] = useState(() =>
    readWork(
      key,
      { time: spec.start, tab: 'Cut', view: false, repeat: true, area: 'camera', selected: 0 },
      (v) =>
        Number.isFinite(v?.time) &&
        ['Cut', 'Layout', 'Regions'].includes(v.tab) &&
        Object.hasOwn(channels, v.area) &&
        Number.isInteger(v.selected)
    )
  );
  const [time, seekTo] = useState(clamp(saved.time, spec.start, spec.end)),
    [playing, playState] = useState(false),
    [repeat, loop] = useState(saved.repeat !== false);
  const [tab, select] = useState<'Cut' | 'Layout' | 'Regions'>(saved.tab as 'Cut' | 'Layout' | 'Regions'),
    [view, setView] = useState(saved.view === true);
  const [area, choose] = useState<Channel>(saved.area as Channel),
    [selected, index] = useState(clamp(saved.selected, 0, spec.panels.length - 1));
  useWorkSnapshot(key, { time, tab, view, repeat, area, selected });
  const [draft, setDraft] = useState<Box | null>(null),
    [error, fail] = useState(''),
    [unsupported, cantPlay] = useState(false);
  const start = useRef<{
    x: number;
    y: number;
    mode: 'crop' | 'resize' | 'move';
    base: Panel;
    idx: number;
  } | null>(null);
  const editing = tab === 'Regions',
    original = view || editing;
  const { min_seconds: min, max_seconds: max } = data.settings;
  const current = atScene(spec.scenes, time),
    scene = spec.scenes[current];
  const editingPanel = spec.panels[Math.min(selected, spec.panels.length - 1)];
  const [width, height] = original ? [source.width, source.height] : sizes[spec.format];
  const scale = original ? Math.min(1, 1280 / width, 720 / height) : 1;
  const missingAt = (s: Scene) => [
    ...new Set(spec.panels.map((p) => p.source).filter((k) => !region(s, k, s.start))),
  ];
  const missingScene = missingAt(scene).length ? current : spec.scenes.findIndex((s) => missingAt(s).length);
  const missing = missingScene < 0 ? [] : missingAt(spec.scenes[missingScene]);
  const activePath = !!scene.track?.length && area === 'object';
  const hasTrack = !!scene.track?.length;
  const picked = region(scene, area, time);
  const timed = data.cues?.filter((c) => c.start < spec.end && c.end > spec.start);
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
  const pause = () => video.current?.pause();
  function toggle() {
    const v = video.current;
    if (!v) return;
    if (!v.paused) {
      v.pause();
      return;
    }
    if (v.currentTime + offset < spec.start || v.currentTime + offset >= spec.end - 0.04) seek(spec.start);
    v.play().catch(() => {
      if (v === video.current && v.error) cantPlay(true);
    });
  }
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    let frame = 0,
      last = 0;
    const draw = () => {
      const el = canvas.current,
        ctx = el?.getContext('2d');
      if (!ctx || !el || v.readyState < 2) return;
      const t = v.currentTime + offset,
        s = spec.scenes[atScene(spec.scenes, t)];
      ctx.fillStyle = 'black';
      ctx.fillRect(0, 0, el.width, el.height);
      if (original) ctx.drawImage(v, 0, 0, el.width, el.height);
      else for (const p of spec.panels) paintPanel(ctx, v, p, region(s, p.source, t) ?? full);
    };
    const tick = () => {
      if (v.currentTime + offset >= spec.end - 0.008 && !v.seeking) {
        if (repeat && !v.paused) {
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
  }, [spec, original, repeat, proxy]);
  useEffect(() => {
    cantPlay(false);
  }, [proxy]);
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
      if (e.code === 'Space' && !e.target.closest('button')) toggle();
      else if (e.key === 'ArrowRight') seek(time + 1);
      else if (e.key === 'ArrowLeft') seek(time - 1);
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
    if (video.current) video.current.currentTime = a - offset;
  }
  function setScene(s: Scene) {
    change({ ...spec, scenes: spec.scenes.map((x, i) => (i === current ? s : x)) });
  }
  function setRegion(box?: Box) {
    const regions = { ...scene.regions };
    if (box) regions[area] = box;
    else delete regions[area];
    setScene({ ...scene, regions, track: area === 'object' ? [] : scene.track });
  }
  function editPanel(p: Partial<Panel>, idx = selected) {
    change({ ...spec, panels: spec.panels.map((x, i) => (idx === i ? { ...x, ...p } : x)) });
  }
  function begin(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || locked) return;
    const { x, y } = pos(e);
    let idx = selected;
    if (!editing) {
      if (tab !== 'Layout' || original) {
        toggle();
        return;
      }
      idx = spec.panels.findLastIndex((p) => x >= p.x && y >= p.y && x <= p.x + p.w && y <= p.y + p.h);
      if (idx < 0) return;
      index(idx);
    }
    pause();
    e.currentTarget.setPointerCapture(e.pointerId);
    const base = spec.panels[idx] ?? editingPanel;
    start.current = {
      x,
      y,
      idx,
      base,
      mode: editing ? 'crop' : x > base.x + base.w - 0.045 && y > base.y + base.h - 0.05 ? 'resize' : 'move',
    };
  }
  function move(e: PointerEvent<HTMLDivElement>, end = false) {
    const a = start.current;
    if (!a || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const b = pos(e),
      p = a.base;
    const rect =
      a.mode === 'crop'
        ? { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
        : a.mode === 'resize'
          ? { x: p.x, y: p.y, w: clamp(b.x - p.x, 0.06, 1 - p.x), h: clamp(b.y - p.y, 0.06, 1 - p.y) }
          : { x: clamp(p.x + b.x - a.x, 0, 1 - p.w), y: clamp(p.y + b.y - a.y, 0, 1 - p.h), w: p.w, h: p.h };
    if (!end) {
      setDraft(rect);
      return;
    }
    start.current = null;
    setDraft(null);
    if (a.mode === 'crop') {
      if (rect.w > 0.012 && rect.h > 0.012) setRegion(rect);
    } else if (Math.hypot(b.x - a.x, b.y - a.y) > 0.003) editPanel(rect, a.idx);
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
          <strong>{human}</strong>
          <span className="cf-row">
            {!editing && (
              <button aria-pressed={view} onClick={() => setView(!view)}>
                {view ? 'Show clip' : 'Show source'}
              </button>
            )}
            <button aria-pressed={repeat} onClick={() => loop(!repeat)}>
              Loop
            </button>
          </span>
        </div>
        <div className="cf-stage">
          <video
            ref={video}
            key={proxy?.url || source.media_url}
            playsInline
            preload="auto"
            src={mediaUrl(proxy?.url || source.media_url)}
            onPlay={() => playState(true)}
            onPause={() => playState(false)}
            onEnded={() => {
              if (repeat) {
                seek(spec.start);
                void video.current?.play().catch(() => {});
              }
            }}
            onLoadedMetadata={() => seek(time)}
            onError={() => cantPlay(true)}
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
                Object.keys(scene.regions).map(
                  (k) => k !== area && <Frame key={k} box={region(scene, k as Channel, time)!} />
                )}
              {box && (editing || (tab === 'Layout' && !original)) && <Frame box={box} active />}
            </div>
          ) : (
            <div className="cf-unavailable">
              This browser can’t play the source format.{' '}
              <button disabled={!!proxy} onClick={makeProxy}>
                Prepare compatible preview
              </button>
            </div>
          )}
        </div>
        <div className="cf-row cf-control">
          <button aria-label={playing ? 'Pause clip' : 'Play clip'} disabled={unsupported} onClick={toggle}>
            {playing ? <Pause size={17} /> : <Play size={17} />}
          </button>
          <span>{videoTime(time)}</span>
          <div className="cf-ruler">
            <input
              type="range"
              aria-label="Clip position"
              min={spec.start}
              max={spec.end}
              step=".01"
              value={clamp(time, spec.start, spec.end)}
              onChange={(e) => seek(+e.target.value)}
            />
            {spec.scenes.slice(1).map((s) => (
              <i key={s.start} style={{ left: ((s.start - spec.start) / seconds) * 100 + '%' }} />
            ))}
            {clip.peak > spec.start && clip.peak < spec.end && (
              <b style={{ left: ((clip.peak - spec.start) / seconds) * 100 + '%' }} />
            )}
          </div>
          <span>{seconds}s</span>
        </div>
        <div className="cf-row cf-between">
          <small>
            {original ? 'Source' : 'Preview'} · {code(time)}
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
        {!!missing.length && tab !== 'Regions' && (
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
        {!!spec.audio_track && !proxy && !unsupported && (
          <button className="cf-wide" onClick={makeProxy}>
            Playing browser audio · Preview selected track {spec.audio_track + 1}
          </button>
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
          {(['Cut', 'Layout', 'Regions'] as const).map((t) => (
            <button
              key={t}
              aria-pressed={tab === t}
              onClick={() => {
                select(t);
                setView(false);
                fail('');
              }}
            >
              {t}
            </button>
          ))}
        </div>
        <div className="cf-scroll">
          {error && <p role="alert">{error}</p>}
          {tab === 'Cut' && (
            <>
              <h3>{clip.title}</h3>
              <p>{clip.reason}</p>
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
                  change({ ...spec, format, panels: choice ? layout(choice, format) : spec.panels });
                  index(0);
                }}
              />
              <Presets
                format={spec.format}
                choice={choice ?? ''}
                select={(key) => {
                  if (key !== 'auto') {
                    change({ ...spec, panels: layout(key, spec.format) });
                    index(0);
                  }
                }}
              />
              <h4>Layers · back to front</h4>
              <div className="cf-row cf-wrap">
                {spec.panels.map((p, i) => (
                  <button key={i} aria-pressed={i === selected} onClick={() => index(i)}>
                    {i + 1} · {channels[p.source]}
                  </button>
                ))}
                {spec.panels.length < 6 && (
                  <button
                    aria-label="Add layer"
                    onClick={() => {
                      index(spec.panels.length);
                      change({ ...spec, panels: [...spec.panels, panel('camera', 0.1, 0.1, 0.34, 0.25)] });
                    }}
                  >
                    <Plus size={15} />
                  </button>
                )}
              </div>
              <div className="cf-row cf-props">
                <label>
                  Content
                  <select
                    value={editingPanel.source}
                    onChange={(e) => editPanel({ source: e.target.value as Channel })}
                  >
                    {Object.entries(channels).map(([k, s]) => (
                      <option key={k} value={k}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Scale
                  <select
                    value={editingPanel.fit}
                    onChange={(e) => editPanel({ fit: e.target.value as Panel['fit'] })}
                  >
                    <option value="cover">Fill</option>
                    <option value="contain">Fit</option>
                    <option value="stretch">Stretch</option>
                  </select>
                </label>
                <button
                  aria-label="Remove layer"
                  disabled={spec.panels.length === 1}
                  onClick={() => {
                    change({ ...spec, panels: spec.panels.filter((_, i) => i !== selected) });
                    index(0);
                  }}
                >
                  <Trash2 size={15} />
                </button>
              </div>
              <small>Drag a layer to move it. Resize with its bottom right handle.</small>
              <details>
                <summary>Position and size</summary>
                {(['w', 'h', 'x', 'y'] as const).map((k, i) => (
                  <label key={k}>
                    {['Width', 'Height', 'Left', 'Top'][i]} · {Math.round(editingPanel[k] * 100)}%
                    <input
                      type="range"
                      step=".005"
                      min={i < 2 ? 0.06 : 0}
                      max={1 - editingPanel[(['x', 'y', 'w', 'h'] as const)[i]]}
                      value={editingPanel[k]}
                      onChange={(e) => editPanel({ [k]: +e.target.value })}
                    />
                  </label>
                ))}
                <button
                  disabled={selected === spec.panels.length - 1}
                  onClick={() => {
                    change({
                      ...spec,
                      panels: [...spec.panels.filter((_, i) => i !== selected), editingPanel],
                    });
                    index(spec.panels.length - 1);
                  }}
                >
                  Bring to front
                </button>
              </details>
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
                    {(scene.regions[k] || (k === 'object' && hasTrack)) && <Check size={13} />}
                  </button>
                ))}
              </div>
              <p>
                {activePath
                  ? 'Following motion in this scene. Drawing a box replaces tracking with a fixed crop.'
                  : 'Drag around ' +
                    channels[area].toLowerCase() +
                    ' to correct this scene. Layout uses the box on every frame until the next cut.'}
              </p>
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
                      scenes: spec.scenes.map((s) => ({
                        ...s,
                        regions: { ...s.regions, [area]: picked },
                        track: area === 'object' ? [] : s.track,
                      })),
                    });
                  }}
                >
                  Use box in all scenes
                </button>
                <button
                  disabled={scene.end - time < 0.2 || time - scene.start < 0.2 || spec.scenes.length >= 48}
                  onClick={() => {
                    const next = spec.scenes.slice();
                    next.splice(
                      current,
                      1,
                      cropScene(scene, scene.start, time),
                      cropScene(scene, time, scene.end)
                    );
                    change({ ...spec, scenes: next });
                  }}
                >
                  <Scissors size={14} />
                  Split scene here
                </button>
                <button
                  disabled={current === 0}
                  onClick={() => {
                    const next = spec.scenes.slice();
                    next.splice(current - 1, 2, { ...next[current - 1], end: scene.end });
                    change({ ...spec, scenes: next });
                  }}
                >
                  Merge into previous
                </button>
              </div>
              <h4>Automatic framing</h4>
              <p>Detect all scenes again resets your region edits. Your cut and layout stay the same.</p>
              {area === 'object' && (
                <>
                  <button
                    onClick={() => {
                      pause();
                      seek(spec.start);
                    }}
                  >
                    Go to first frame
                  </button>
                  <p>
                    Draw around the subject on the first frame, then track it. This keeps your camera and chat
                    boxes. Choose Follow object in Layout.
                  </p>
                  <button
                    disabled={locked || time > spec.start + 0.06 || !picked || hasTrack}
                    onClick={() => track(picked)}
                  >
                    Track selected object
                  </button>
                </>
              )}
              <button className="cf-wide" disabled={locked} onClick={() => track()}>
                Detect all scenes again
              </button>
            </>
          )}
        </div>
        <div className="cf-row cf-between">
          <button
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
          </button>
          <button disabled={!dirty || locked} onClick={save}>
            Save draft
          </button>
        </div>
      </aside>
    </>
  );
}
