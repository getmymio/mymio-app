'use client';

import { useEffect, useRef, type RefObject } from 'react';
import { Play, Scissors } from 'lucide-react';
import { channels, type Spec } from '@/lib/studio-clip-farm';
import { videoTime } from '@/lib/studio-video';
import {
  beatMotion,
  cueTime,
  looks,
  motions,
  pictureFilter,
  transitions,
  type ClipEffects,
} from '@/lib/studio-clip-effects';

type Props = {
  spec: Spec;
  time: number;
  peak: number;
  change: (s: Spec) => void;
  video: RefObject<HTMLVideoElement | null>;
  play: (start: number, end: number) => void;
  split: () => void;
  canSplit: boolean;
  copy?: () => void;
  compare: boolean;
  setCompare: (before: boolean) => void;
};

function Slider({
  label,
  value,
  min = 0,
  max = 1,
  step = 0.01,
  set,
  seconds = false,
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  set: (n: number) => void;
  seconds?: boolean;
}) {
  return (
    <label>
      <span className="cf-row cf-between">
        {label}
        <span className="cf-fx-value">{seconds ? value.toFixed(1) + ' s' : Math.round(value * 100) + '%'}</span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        aria-label={label}
        value={value}
        onChange={(e) => set(+e.target.value)}
      />
    </label>
  );
}

function Looks({
  video,
  fx,
  choose,
}: {
  video: Props['video'];
  fx: ClipEffects;
  choose: (look: ClipEffects['look']) => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  // Refresh the swatches on a settled frame, never nine video decodes per tick.
  useEffect(() => {
    const source = video.current;
    if (!source) return;
    function update() {
      if (!source || source.readyState < 2 || !source.videoHeight || !source.videoWidth) return;
      group.current?.querySelectorAll('canvas').forEach((canvas) => {
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const scale = Math.max(canvas.width / source.videoWidth, canvas.height / source.videoHeight);
        const w = source.videoWidth * scale,
          h = source.videoHeight * scale;
        ctx.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
      });
    }
    update();
    const events = ['loadeddata', 'seeked', 'pause'];
    for (const event of events) source.addEventListener(event, update);
    return () => {
      for (const event of events) source.removeEventListener(event, update);
    };
  }, [video]);
  return (
    <div ref={group} className="cf-fx-looks" role="group" aria-label="Color looks">
      {(Object.keys(looks) as (keyof typeof looks)[]).map((look) => (
        <button key={look} aria-pressed={(fx.look ?? 'natural') === look} onClick={() => choose(look)}>
          <canvas width="156" height="66" aria-hidden style={{ filter: pictureFilter({ look }) }} />
          {looks[look]}
        </button>
      ))}
    </div>
  );
}

export function ClipEffectsPanel({
  spec,
  time,
  peak,
  change,
  video,
  play,
  split,
  canSplit,
  copy,
  compare,
  setCompare,
}: Props) {
  const fx = spec.effects ?? {};
  const timed = beatMotion(fx),
    cue = cueTime(spec),
    span = fx.span ?? 1;
  const targets = [...new Set(spec.panels.map((p) => p.source).filter((c) => c !== 'chat'))];
  const cuts = spec.scenes.slice(1);
  const nearest = cuts.reduce(
    (best, s) => (Math.abs(time - s.start) < Math.abs(time - best.start) ? s : best),
    cuts[0]
  );
  function patch(values: ClipEffects) {
    setCompare(false);
    change({ ...spec, effects: { ...fx, ...values } });
  }
  const bounded = (t: number) => Math.max(spec.start, Math.min(t, spec.end));
  const timestamp = (t: number) => videoTime(t - spec.start, true);
  return (
    <div className="cf-fx">
      <div className="cf-row cf-between">
        <h3>Effects</h3>
        <button
          disabled={!spec.effects}
          onClick={() => {
            setCompare(false);
            change({ ...spec, effects: undefined });
          }}
        >
          Reset effects
        </button>
      </div>
      <div className="cf-row cf-fx-compare" role="group" aria-label="Compare effects">
        <button aria-pressed={compare} onClick={() => setCompare(true)}>
          Before
        </button>
        <button aria-pressed={!compare} onClick={() => setCompare(false)}>
          After
        </button>
      </div>
      <Looks video={video} fx={fx} choose={(look) => patch({ look })} />
      {fx.look && fx.look !== 'natural' && (
        <Slider label="Look strength" value={fx.strength ?? 1} set={(strength) => patch({ strength })} />
      )}
      <details>
        <summary>Fine-tune color and light</summary>
        <Slider
          label="Brightness"
          min={-0.5}
          max={0.5}
          value={fx.brightness ?? 0}
          set={(brightness) => patch({ brightness })}
        />
        <Slider
          label="Contrast"
          min={0.5}
          max={1.5}
          value={fx.contrast ?? 1}
          set={(contrast) => patch({ contrast })}
        />
        <Slider
          label="Saturation"
          max={2}
          value={fx.saturation ?? 1}
          set={(saturation) => patch({ saturation })}
        />
        <Slider label="Vignette" value={fx.vignette ?? 0} set={(vignette) => patch({ vignette })} />
        <button onClick={() => patch({ brightness: 0, contrast: 1, saturation: 1, vignette: 0 })}>
          Reset adjustments
        </button>
      </details>
      {!!targets.length && (
        <section>
          <h4>Motion</h4>
          <div className="cf-fx-grid" role="group" aria-label="Motion effects">
            {(Object.keys(motions) as (keyof typeof motions)[]).map((motion) => (
              <button
                key={motion}
                aria-pressed={motion === (fx.motion ?? 'none')}
                onClick={() => patch({ motion, cue: fx.cue ?? bounded(peak) })}
              >
                {motions[motion]}
              </button>
            ))}
          </div>
          {fx.motion && fx.motion !== 'none' && (
            <>
              <label>
                Move
                <select
                  aria-label="Motion target"
                  value={fx.target ?? 'all'}
                  onChange={(e) => patch({ target: e.target.value as ClipEffects['target'] })}
                >
                  <option value="all">All video layers</option>
                  {targets.map((s) => (
                    <option value={s} key={s}>
                      {channels[s]}
                    </option>
                  ))}
                  {fx.target && fx.target !== 'all' && !targets.includes(fx.target) && (
                    <option disabled value={fx.target}>
                      {channels[fx.target]} · missing
                    </option>
                  )}
                </select>
              </label>
              {fx.target && fx.target !== 'all' && !targets.includes(fx.target) && (
                <small role="status">Select a visible layer for motion to appear.</small>
              )}
              <Slider label="Motion amount" value={fx.amount ?? 0.5} set={(amount) => patch({ amount })} />
              {timed ? (
                <>
                  <div className="cf-row cf-between">
                    <strong>Peak at {timestamp(cue)}</strong>
                    <button onClick={() => patch({ cue: bounded(time) })}>Set at playhead</button>
                  </div>
                  <Slider
                    label="Motion duration"
                    min={0.2}
                    max={5}
                    step={0.1}
                    seconds
                    value={span}
                    set={(span) => patch({ span })}
                  />
                </>
              ) : (
                <small>Moves gradually over the whole clip. Set the crop focus in Layout.</small>
              )}
              <div className="cf-row cf-wrap">
                <button
                  onClick={() => {
                    setCompare(false);
                    play(
                      timed ? bounded(cue - span / 2 - 0.4) : spec.start,
                      timed ? bounded(cue + span / 2 + 0.4) : spec.end
                    );
                  }}
                >
                  <Play size={13} />
                  Preview motion
                </button>
                {timed && <button onClick={() => patch({ cue: bounded(peak) })}>Use highlight</button>}
              </div>
            </>
          )}
        </section>
      )}
      <section>
        <div className="cf-row cf-between">
          <h4>Scene transitions</h4>
          <button
            disabled={!canSplit}
            title="Divide this scene at the playhead without trimming the clip"
            onClick={split}
          >
            <Scissors size={14} />
            Split here
          </button>
        </div>
        {!cuts.length ? (
          <small>
            One continuous scene. Move the playhead and split here to add a transition. Edit the intro and
            outro in Screens.
          </small>
        ) : (
          <>
            <small>
              Applies at {cuts.length === 1 ? 'the cut' : 'all ' + cuts.length + ' cuts'}. Intro and outro
              transitions are in Screens.
            </small>
            <div className="cf-fx-grid" role="group" aria-label="Scene transition">
              {(Object.keys(transitions) as (keyof typeof transitions)[]).map((transition) => (
                <button
                  key={transition}
                  aria-pressed={transition === (fx.transition ?? 'cut')}
                  onClick={() => patch({ transition })}
                >
                  {transitions[transition]}
                </button>
              ))}
            </div>
            {fx.transition && fx.transition !== 'cut' && (
              <>
                <Slider
                  label="Scene transition duration"
                  seconds
                  min={0.2}
                  max={1.2}
                  step={0.1}
                  value={fx.transition_seconds ?? 0.4}
                  set={(transition_seconds) => patch({ transition_seconds })}
                />
                <button
                  onClick={() => {
                    setCompare(false);
                    play(bounded(nearest.start - 1), bounded(nearest.start + 1));
                  }}
                >
                  <Play size={14} />
                  Preview cut at {timestamp(nearest.start)}
                </button>
                <small>
                  Short scenes shorten the transition. Cuts with fewer than four frames on either side stay
                  sharp.
                </small>
              </>
            )}
          </>
        )}
      </section>
      {copy && spec.effects && (
        <details>
          <summary>Use effects on other clips</summary>
          <small>Replace effects on unreviewed clips. Timed moves follow each clip’s highlight.</small>
          <button onClick={copy}>Apply to unreviewed clips</button>
        </details>
      )}
    </div>
  );
}
