import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Copy, ImagePlus, Pause, Play, RotateCcw } from 'lucide-react';
import { mediaUrl } from '@/lib/api';
import {
  clamp,
  screenTimes,
  sizes,
  type ClipScreen,
  type ScreenSide,
  type Spec,
} from '@/lib/studio-clip-farm';

const initial: ClipScreen = {
  enabled: false,
  duration: 2,
  transition: 'fade',
  title: '',
  subtitle: '',
  background: '#111827',
  color: '#FFFFFF',
  position: 'center',
  fit: 'cover',
  shade: 0,
};
const names = { intro: 'Intro', outro: 'Outro' };

const transitions = {
  Simple: { cut: 'Cut', fade: 'Fade to black', crossfade: 'Crossfade' },
  Wipes: { wipeleft: 'Wipe left', wiperight: 'Wipe right', wipeup: 'Wipe up', wipedown: 'Wipe down' },
  Slides: {
    slideleft: 'Slide left',
    slideright: 'Slide right',
    slideup: 'Slide up',
    slidedown: 'Slide down',
  },
  Shapes: { iris: 'Iris', diagonal: 'Diagonal', blinds: 'Blinds' },
};

const joinLimit = (screen: ClipScreen) => Math.min(1, Math.floor(Math.round(screen.duration * 10) / 2) / 10);
const joinTime = (screen?: ClipScreen) =>
  screen?.enabled && screen.transition !== 'cut' && screen.transition !== 'fade'
    ? Math.min(screen.transition_seconds ?? 0.4, joinLimit(screen))
    : 0;

// Screen motion runs entirely over a held frame, preserving the cut's audio clock.
function motion(screen: ClipScreen, intro: boolean, elapsed: number): CSSProperties {
  const seconds = joinTime(screen);
  if (!seconds)
    return screen.transition === 'fade'
      ? {
          opacity: clamp(
            Math.min(elapsed, screen.duration - elapsed - 1 / 30) / Math.min(0.25, screen.duration / 3)
          ),
        }
      : {};
  const t = clamp((intro ? elapsed - screen.duration + seconds : elapsed) / seconds);
  const hidden = 100 * (intro ? t : 1 - t);
  const distance = 100 * (intro ? t : t - 1);
  switch (screen.transition) {
    case 'crossfade':
      return { opacity: 1 - hidden / 100 };
    case 'wipeleft':
      return { clipPath: intro ? `inset(0 ${hidden}% 0 0)` : `inset(0 0 0 ${hidden}%)` };
    case 'wiperight':
      return { clipPath: intro ? `inset(0 0 0 ${hidden}%)` : `inset(0 ${hidden}% 0 0)` };
    case 'wipeup':
      return { clipPath: intro ? `inset(0 0 ${hidden}% 0)` : `inset(${hidden}% 0 0 0)` };
    case 'wipedown':
      return { clipPath: intro ? `inset(${hidden}% 0 0 0)` : `inset(0 0 ${hidden}% 0)` };
    case 'slideleft':
      return { transform: `translateX(${-distance}%)` };
    case 'slideright':
      return { transform: `translateX(${distance}%)` };
    case 'slideup':
      return { transform: `translateY(${-distance}%)` };
    case 'slidedown':
      return { transform: `translateY(${distance}%)` };
    case 'iris':
      return {
        maskImage: intro
          ? `radial-gradient(circle farthest-corner, transparent ${100 * t}%, black ${100 * t}%)`
          : `radial-gradient(circle farthest-corner, black ${100 * t}%, transparent ${100 * t}%)`,
      };
    case 'diagonal': {
      const edge = 200 * t;
      return {
        clipPath: intro
          ? `polygon(${edge}% 0, 100% 0, 100% 100%, 0 100%, 0 ${edge}%)`
          : `polygon(0 0, ${edge}% 0, 0 ${edge}%)`,
      };
    }
    case 'blinds':
      return {
        maskSize: '12.5% 100%',
        maskImage: intro
          ? `linear-gradient(to right, transparent ${100 * t}%, black ${100 * t}%)`
          : `linear-gradient(to right, black ${100 * t}%, transparent ${100 * t}%)`,
      };
  }
  return {};
}

type Props = {
  source: string;
  spec: Spec;
  title: string;
  video: RefObject<HTMLVideoElement | null>;
  offset: number;
  unavailable: boolean;
  locked: boolean;
  stage: HTMLDivElement | null;
  transport: HTMLDivElement | null;
  playButton: RefObject<HTMLButtonElement | null>;
  change: (next: Spec) => void;
  upload: (file: File, side: ScreenSide) => void;
  copy?: (side: ScreenSide) => void;
};

// Render with the export renderer. Changing playback settings never re-encodes an image.
function useArtwork(source: string, screen: ClipScreen | undefined, format: Spec['format']) {
  const {
    duration: _duration,
    transition: _transition,
    transition_seconds: _speed,
    ...appearance
  } = screen ?? initial;
  const payload = screen?.enabled ? JSON.stringify({ screen: appearance, format }) : '';
  const [result, set] = useState<{ key: string; url?: string; error?: string }>();
  const [retry, restart] = useState(0);
  // Keep the previous image visible during typing. Only release it once replaced.
  const current = result?.url;
  useEffect(
    () => () => {
      if (current) URL.revokeObjectURL(current);
    },
    [current]
  );
  useEffect(() => {
    if (!payload) {
      set(undefined);
      return;
    }
    const abort = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(
          mediaUrl('/api/studio/video/sources/' + source + '/clip-farm/screen-preview'),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            signal: abort.signal,
          }
        );
        if (!response.ok) {
          const problem = await response.json().catch(() => null);
          throw Error(
            typeof problem?.detail === 'string' ? problem.detail : 'Check your screen settings and try again.'
          );
        }
        const blob = await response.blob();
        if (abort.signal.aborted) return;
        if (blob.type !== 'image/png') throw Error('Expected a screen preview. Reopen Yap! after updating.');
        set({ key: payload, url: URL.createObjectURL(blob) });
      } catch (e) {
        if (!abort.signal.aborted)
          set({
            key: payload,
            error:
              e instanceof TypeError ? 'Cannot reach Yap! to preview this screen.' : (e as Error).message,
          });
      }
    }, 160);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [source, payload, retry]);
  return {
    ...result,
    ready: !!current && result?.key === payload,
    retry: () => {
      set(undefined);
      restart((n) => n + 1);
    },
  };
}

type Segment = ScreenSide | 'clip';
// Use the media clock for the cut (including buffering) and elapsed time only for the silent screens.
function useSequence({ spec, video, offset, unavailable, locked }: Props) {
  const { intro, body, outro, total } = screenTimes(spec);
  const [position, setPosition] = useState<number | null>(null);
  const [playFrom, start] = useState<number | null>(null);
  const stopAt = useRef<number | null>(null);
  const [error, fail] = useState('');
  const playing = playFrom !== null;
  const first = spec.start - offset;
  const last = Math.max(first, first + body - 1 / 30);
  const stop = () => {
    stopAt.current = null;
    start(null);
    video.current?.pause();
  };
  function go(at: number | null) {
    stop();
    fail('');
    setPosition(at);
    const v = video.current;
    if (at !== null && v) v.currentTime = Math.max(0, clamp(first + at - intro, first, last));
  }
  function preview(side: ScreenSide) {
    const card = spec[side];
    if (!card?.enabled || playing) return;
    const transition = joinTime(card) || 0.25;
    const before = side === 'intro';
    const edge = before ? intro : intro + body;
    const from = Math.max(0, edge - (before ? transition + 0.25 : 0.45));
    go(from);
    stopAt.current = Math.min(total, edge + (before ? 0.45 : transition + 0.25));
    start(from);
  }
  const reset = () => go(null);
  useEffect(() => {
    if (!video.current || playFrom === null) return;
    const v = video.current;
    if (locked || unavailable) {
      start(null);
      return;
    }
    const end = intro + body;
    if (playFrom < intro || playFrom >= end) v.currentTime = Math.max(0, playFrom < intro ? first : last);
    let at = playFrom,
      stamp = performance.now(),
      frame = 0,
      inClip = false,
      alive = true;
    const pause = () => {
      stopAt.current = null;
      start(null);
      v.pause();
    };
    const visibility = () => {
      if (document.hidden) pause();
    };
    function tick(now: number) {
      const dt = Math.max(0, now - stamp) / 1000;
      stamp = now;
      if (at < intro) at = Math.min(intro, at + dt);
      if (at >= intro && at < end) {
        if (!inClip) {
          inClip = true;
          v.currentTime = Math.max(0, first + at - intro);
          v.play().catch(() => {
            if (alive) {
              pause();
              fail('Could not play the clip. Try a compatible preview under Cut.');
            }
          });
        } else if (!v.seeking) {
          at =
            v.ended || v.currentTime >= first + body - 0.008
              ? end
              : clamp(intro + v.currentTime - first, intro, end);
          if (at >= end) {
            v.pause();
            if (outro) v.currentTime = Math.max(0, last);
          }
        }
      } else if (at >= end) at = Math.min(total, at + dt);
      if (at >= total - 0.00001) {
        pause();
        setPosition(null);
        return;
      }
      if (stopAt.current !== null && at >= stopAt.current) {
        setPosition(stopAt.current);
        pause();
        return;
      }
      setPosition(at);
      frame = requestAnimationFrame(tick);
    }
    document.addEventListener('visibilitychange', visibility);
    frame = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', visibility);
      v.pause();
    };
  }, [video, first, last, playFrom, intro, body, outro, total, locked, unavailable]);
  return {
    position,
    playing,
    error,
    go,
    preview,
    reset,
    toggle: () => {
      fail('');
      if (playing) stop();
      else {
        stopAt.current = null;
        const from = position !== null && position < total ? position : 0;
        setPosition(from);
        start(from);
      }
    },
    intro,
    body,
    outro,
    total,
  };
}

export function ClipScreens(props: Props) {
  const { source, spec, title, stage, transport, playButton, change, upload, copy, unavailable, locked } =
    props;
  const [side, select] = useState<ScreenSide>(() =>
    spec.outro?.enabled && !spec.intro?.enabled ? 'outro' : 'intro'
  );
  const file = useRef<HTMLInputElement>(null);
  const seq = useSequence(props);
  const { intro, body, outro, total, position, playing } = seq;
  const images = {
    intro: useArtwork(source, spec.intro, spec.format),
    outro: useArtwork(source, spec.outro, spec.format),
  };
  const card = spec[side] ?? initial;
  const show = (which: ScreenSide) => {
    seq.reset();
    select(which);
  };
  function patch(value: Partial<ClipScreen>) {
    seq.reset();
    change({ ...spec, [side]: { ...card, ...value } });
  }
  const segment: Segment =
    position === null
      ? card.enabled
        ? side
        : 'clip'
      : position < intro
        ? 'intro'
        : position < intro + body || !outro
          ? 'clip'
          : 'outro';
  const display = segment === 'clip' ? undefined : spec[segment];
  const art = segment === 'clip' ? undefined : images[segment];
  const elapsed = (position ?? 0) - (segment === 'outro' ? intro + body : 0);
  const [width, height] = sizes[spec.format];
  const ready = (!intro || images.intro.ready) && (!outro || images.outro.ready);
  const label = playing
    ? 'Pause sequence'
    : position !== null && position < total
      ? 'Resume sequence'
      : 'Play sequence';
  const cursor =
    position ?? (segment === 'intro' ? intro / 2 : segment === 'outro' ? total - outro / 2 : intro);
  return (
    <div className="cf-screens">
      {stage &&
        display &&
        art &&
        createPortal(
          <div
            className="cf-screen-view"
            aria-busy={!art.ready && !art.error}
            style={{
              width: `min(100cqw, ${(100 * width) / height}cqh)`,
              height: `min(100cqh, ${(100 * height) / width}cqw)`,
              margin: 'auto',
              overflow: 'hidden',
              background: joinTime(display) && art.ready ? 'transparent' : 'black',
            }}
          >
            {art.url ? (
              <img
                alt={segment === 'intro' ? 'Intro screen preview' : 'Outro screen preview'}
                src={art.url}
                style={position !== null ? motion(display, segment === 'intro', elapsed) : undefined}
              />
            ) : (
              <small>{art.error ? 'Preview unavailable' : 'Preparing screen…'}</small>
            )}
          </div>,
          stage
        )}
      {transport &&
        createPortal(
          <div className="cf-sequence">
            <div className="cf-screen-parts">
              {intro > 0 && (
                <button aria-pressed={segment === 'intro'} onClick={() => show('intro')}>
                  Intro · {intro}s
                </button>
              )}
              <button aria-pressed={segment === 'clip'} onClick={() => seq.go(intro)}>
                Clip · {body}s
              </button>
              {outro > 0 && (
                <button aria-pressed={segment === 'outro'} onClick={() => show('outro')}>
                  Outro · {outro}s
                </button>
              )}
            </div>
            <div className="cf-row cf-control">
              <button
                ref={playButton}
                aria-label={label}
                title={label}
                disabled={!ready || unavailable || locked}
                onClick={seq.toggle}
              >
                {playing ? <Pause size={16} /> : <Play size={16} />}
              </button>
              <button aria-label="Back to start" title="Back to start" onClick={() => seq.go(0)}>
                <RotateCcw size={14} />
              </button>
              <input
                type="range"
                aria-label="Sequence position"
                min={0}
                max={total}
                step={0.01}
                value={cursor}
                onChange={(e) => seq.go(+e.target.value)}
              />
              <span>
                {cursor.toFixed(1)}s / {total}s
              </span>
            </div>
            {seq.error && <p role="alert">{seq.error}</p>}
          </div>,
          transport
        )}
      <div className="cf-screen-pair">
        {(['intro', 'outro'] as const).map((s) => (
          <button key={s} aria-label={'Edit ' + s} aria-pressed={s === side} onClick={() => show(s)}>
            {names[s]} <small>{spec[s]?.enabled ? spec[s]!.duration + 's' : 'Off'}</small>
          </button>
        ))}
      </div>
      <label>
        <input
          type="checkbox"
          checked={card.enabled}
          onChange={(e) => patch({ enabled: e.target.checked })}
        />{' '}
        Show {side} screen
      </label>
      {(['intro', 'outro'] as const).map(
        (s) =>
          images[s].error && (
            <div key={s} role="alert">
              {names[s]} · {images[s].error} <button onClick={images[s].retry}>Retry</button>
            </div>
          )
      )}
      {!card.enabled ? (
        <p>
          Add a still image, a title or both {side === 'intro' ? 'before' : 'after'} this clip. Screens are
          silent and add time outside the cut.
        </p>
      ) : (
        <>
          <div className="cf-screen-pair">
            <label>
              Duration · 0.5–10 s
              <input
                key={side}
                aria-label="Screen duration"
                type="number"
                min=".5"
                max="10"
                step=".1"
                defaultValue={card.duration}
                onChange={(e) => {
                  const v = e.target.valueAsNumber;
                  if (Number.isFinite(v)) patch({ duration: clamp(Math.round(v * 10) / 10, 0.5, 10) });
                }}
                onBlur={(e) => {
                  e.currentTarget.value = String(card.duration);
                }}
              />
            </label>
            <label>
              Transition
              <select
                aria-label="Screen transition"
                value={card.transition}
                onChange={(e) => patch({ transition: e.target.value as ClipScreen['transition'] })}
              >
                {Object.entries(transitions).map(([group, effects]) => (
                  <optgroup key={group} label={group}>
                    {Object.entries(effects).map(([key, name]) => (
                      <option key={key} value={key}>
                        {name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
          </div>
          {!!joinTime(card) && (
            <label>
              Transition · {joinTime(card).toFixed(1)} s
              <input
                type="range"
                aria-label="Transition duration (seconds)"
                min={0.1}
                max={joinLimit(card)}
                step={0.1}
                value={joinTime(card)}
                onChange={(e) => patch({ transition_seconds: +e.target.value })}
              />
              <small>
                {side === 'intro' ? 'Reveals the first frame.' : 'Covers the last frame.'} Up to half the
                screen length.
              </small>
            </label>
          )}
          <button disabled={playing || !ready || unavailable || locked} onClick={() => seq.preview(side)}>
            <Play size={14} /> Preview transition
          </button>
          <div className="cf-row">
            <input
              ref={file}
              hidden
              type="file"
              aria-label="Screen image"
              accept="image/jpeg,image/png,image/webp"
              onChange={(e) => {
                const chosen = e.target.files?.[0];
                e.target.value = '';
                if (chosen) {
                  seq.reset();
                  upload(chosen, side);
                }
              }}
            />
            <button className="cf-wide" onClick={() => file.current?.click()}>
              <ImagePlus size={15} />
              {card.image ? 'Change image' : 'Add image'}
            </button>
            {card.image && <button onClick={() => patch({ image: undefined })}>Remove</button>}
          </div>
          {!card.image ? (
            <small>PNG, JPEG or WebP · Up to 8 MiB and 16 MP</small>
          ) : (
            <div className="cf-screen-pair">
              <label>
                Image fit
                <select
                  value={card.fit}
                  onChange={(e) => patch({ fit: e.target.value as ClipScreen['fit'] })}
                >
                  <option value="cover">Fill & crop</option>
                  <option value="contain">Fit whole image</option>
                </select>
              </label>
              <label>
                Darken · {card.shade}%
                <input
                  aria-label="Darken image"
                  type="range"
                  min={0}
                  max={90}
                  value={card.shade}
                  onChange={(e) => patch({ shade: +e.target.value })}
                />
              </label>
            </div>
          )}
          <label>
            Title
            <input
              aria-label="Screen title"
              maxLength={100}
              placeholder="Optional headline"
              value={card.title}
              onChange={(e) => patch({ title: e.target.value })}
            />
          </label>
          {side === 'intro' && !card.title && title && (
            <button onClick={() => patch({ title: title.slice(0, 100) })}>Use clip title</button>
          )}
          <label>
            Second line
            <input
              aria-label="Screen subtitle"
              maxLength={180}
              placeholder="Optional message or handle"
              value={card.subtitle}
              onChange={(e) => patch({ subtitle: e.target.value })}
            />
          </label>
          <div className="cf-screen-pair">
            <label>
              Background
              <input
                type="color"
                value={card.background}
                onChange={(e) => patch({ background: e.target.value })}
              />
            </label>
            <label>
              Text color
              <input type="color" value={card.color} onChange={(e) => patch({ color: e.target.value })} />
            </label>
          </div>
          {(card.title || card.subtitle) && (
            <div role="group" aria-label="Text position" className="cf-screen-parts">
              {(['top', 'center', 'bottom'] as const).map((p) => (
                <button key={p} aria-pressed={p === card.position} onClick={() => patch({ position: p })}>
                  {p[0].toUpperCase() + p.slice(1)}
                </button>
              ))}
            </div>
          )}
          {copy && (
            <button
              onClick={() => {
                seq.reset();
                copy(side);
              }}
            >
              <Copy size={14} />
              Copy {side} to unreviewed clips
            </button>
          )}
        </>
      )}
      {unavailable && <small>Open Cut and prepare a compatible preview to play the sequence.</small>}
    </div>
  );
}
