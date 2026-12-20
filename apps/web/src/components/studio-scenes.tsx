'use client';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Focus,
  ScanFace,
  Copy,
  Lock,
  Unlock,
  Play,
  Video,
  PictureInPicture2,
} from 'lucide-react';
import type { Step, Demo, Layout, Join, Motion } from '@/lib/studio-demo';

import { movingStep, withAsset } from '@/lib/studio-scene-media';
import { readScreenshot } from '@/lib/studio-demo-input';
import { corners } from '@/lib/studio-scene-plane';
import { trackScene } from '@/lib/studio-scene-track';
import type { VideoSource } from '@/lib/studio-video';
import './studio-scenes.css';

export const joins: Record<Join, string> = {
  slide: 'Wipe',
  fade: 'Fade through color',
  cut: 'Cut',
  dissolve: 'Dissolve',
  push: 'Push',
  iris: 'Circle reveal',
  split: 'Open from center',
  zoom: 'Zoom in',
  curtain: 'Vertical reveal',
  dip: 'Dip to black',
};
const motion: Record<Motion, string> = {
  static: 'Hold still',
  focus: 'Zoom to detail',
  rise: 'Slide in',
  drift: 'Pan across',
  path: 'Follow a path',
  depth: 'Layered close-up',
  laptop: 'Laptop',
  tablet: 'Tablet',
  phone: 'Phone',
  object: '3D object',
};
const layouts: Partial<Record<Layout, string>> = {
  screen: 'Screen',
  full: 'Full bleed',
  left: 'Text left',
  right: 'Text right',
  title: 'Title',
  detail: 'Detail',
  pip: 'Inset',
  pair: 'Two-up',
  compare: 'Reveal',
  cutaway: 'Cutaway',
  planar: 'Pin to surface',
};
export type SceneOptions = {query:string; preset:keyof typeof presets};
type Props = {
  settings:SceneOptions;
  setSettings:(next:SceneOptions)=>void;
  demo: Demo;
  step: Step;
  source: VideoSource | null;
  index: number;
  update: (patch: Partial<Demo>, i?: number) => void;
  change: (patch: Partial<Step>) => void;
  run: (title: string, fn: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  prepare: (items: Step[], signal: AbortSignal) => Promise<void>;
  progress: (v: number) => void;
  playJoin: () => void;
  correct: () => void;
  mark: (which: 'focus' | 'startFocus' | 'endFocus' | 'hide' | 'plane') => void;
};
const options = (o: Record<string, string>) =>
  Object.entries(o).map(([id, name]) => (
    <option key={id} value={id}>
      {name}
    </option>
  ));
function slider(
  text: string,
  n: number,
  min: number,
  max: number,
  onChange: (v: number) => void,
  scale = 1,
  suffix = '%',
  increment = 0.01
) {
  return (
    <label>
      {text} · {Math.round(n * scale * 100) / 100}
      {suffix}
      <input
        aria-label={text}
        type="range"
        min={min}
        max={max}
        step={increment}
        value={n}
        onChange={(e) => onChange(+e.target.value)}
      />
    </label>
  );
}
const presets = { walk: 'Guided walkthrough', launch: 'Product launch', clean: 'Minimal', lesson: 'Training' };
export function autoDesign(d: Demo, preset: keyof typeof presets) {
  return d.steps.map((s, i): Step => {
    if (s.locked) return s;
    const hasText = !!s.title.trim(),
      first = i === 0,
      last = i === d.steps.length - 1;
    const layout: Layout = s.inset
      ? 'pip'
      : preset === 'clean'
        ? 'full'
        : hasText && preset === 'launch'
          ? i % 2
            ? 'right'
            : 'left'
          : hasText && first
            ? 'left'
            : 'screen';
    const mode: Motion =
      preset === 'clean' || last || s.clip ? 'static' : s.focus ? 'focus' : preset === 'launch' ? 'rise' : 'drift';
    return {
      ...s,
      layout,
      motion: mode,
      join: s.clip ? 'cut' : first ? 'fade' : preset === 'launch' ? 'push' : 'dissolve',
      joinSeconds: 0.34,
      captionStyle: preset === 'lesson' ? 'label' : 'line',
      zoom: mode === 'focus' ? 1.6 : 1,
      marker: !!s.focus,
      seconds: s.clip
        ? s.seconds
        : Math.min(12, Math.max(s.holdMin ?? 0, hasText ? 2 + s.title.length / 15 : 3.5)),
    };
  });
}
export function StudioScenes({
  settings,
  setSettings,
  demo,
  step: s,
  index,
  source,
  update,
  change,
  run,
  prepare,
  progress,
  playJoin,
  correct,
  mark,
}: Props) {
  const {query,preset}=settings;
  const track = s.track,
    clip = s.clip;
  const is3d = ['laptop', 'phone', 'tablet', 'object'].includes(s.motion ?? '');
  const layout = s.layout ?? 'screen';
  const applyLayout = (key: Layout) => {
    if (key === 'planar' && !s.plane) mark('plane');
    else change({ layout: key });
  };
  function fileSelect(file: File, overlay: boolean) {
    void run(overlay ? 'Adding a second view' : 'Replacing this scene', async (signal) => {
      const media = file.type.startsWith('image/')
        ? await readScreenshot(file)
        : await movingStep({ asset: file, start: 0, name: file.name, gain: overlay ? 0 : 1 }, signal);
      const footage = (media as Partial<Step>).clip;
      const replacement: Step = overlay
        ? { ...s, inset: { image: media.image, clip: footage }, layout: 'pip', cutout: false, insetKey: undefined }
        : {
            ...s,
            image: media.image,
            clip: footage,
            seconds: Math.min(s.seconds, footage?.duration ?? s.seconds),
            plane: undefined,
            layout: s.layout === 'planar' ? 'screen' : s.layout,
            track: undefined,
            follow: 'off',
            time: footage?.offset,
          };
      await prepare([replacement], signal);
      change(replacement);
    });
  }
  function pick(overlay: boolean) {
    return (
      <label>
        {overlay ? 'Add a second view' : 'Replace main footage'}
        <input
          aria-label={overlay ? 'Second view' : 'Replace main footage'}
          type="file"
          accept="image/png,image/webp,image/jpeg,video/mp4,video/webm,video/quicktime"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) fileSelect(file, overlay);
          }}
        />
      </label>
    );
  }
  function followPlane() {
    if (!clip || !s.plane) return;
    const plane = s.plane;
    void run('Tracking the four corners', async (signal) => {
      const paths = [];
      for (const [i, p] of corners(plane.area).entries()) {
        signal.throwIfAborted();
        const path = await withAsset(clip.asset, signal, (v) =>
          trackScene(v, {
            start: clip.offset,
            end: clip.offset + s.seconds,
            kind: 'point',
            ...p,
            progress: (v) => progress((i + v) / 4),
            signal,
          })
        );
        if (!path.some((pt) => pt.confidence > 0.4))
          throw Error('Choose a clearer corner or use the fixed placement.');
        paths.push(path);
      }
      signal.throwIfAborted();
      change({ plane: { ...plane, paths } });
    });
  }
  function trackTarget(kind: 'point' | 'face') {
    if (!clip) return;
    void run(kind === 'face' ? 'Following face, eyes and mouth' : 'Following your point', async (signal) => {
      const points = await withAsset(clip.asset, signal, (v) =>
        trackScene(v, {
          start: clip.offset,
          end: Math.min(clip.duration, clip.offset + s.seconds),
          kind,
          x: s.focus?.x ?? 0.5,
          y: s.focus?.y ?? 0.5,
          progress,
          signal,
        })
      );
      if (!points.some((p) => p.confidence > 0.35))
        throw Error('No clear match. Select the target in the first frame and try again.');
      signal.throwIfAborted();
      change({ track: { kind, points }, follow: 'target', marker: true, emphasis: 'ring', zoom: 1 });
    });
  }
  return (
    <>
      <div className="sdp-row">
        <strong>Scene {index + 1}</strong>
        <button className="button" onClick={() => change({ locked: !s.locked })} aria-pressed={!!s.locked}>
          {s.locked ? <Lock size={14} /> : <Unlock size={14} />}
          {s.locked ? 'Pinned' : 'Pin layout'}
        </button>
        <button
          className="icon-button"
          aria-label="Duplicate scene"
          title="Duplicate scene"
          disabled={demo.steps.length >= 24}
          onClick={() =>
            void run('Duplicating scene', async (signal) => {
              const copy = {
                ...s,
                id: crypto.randomUUID(),
                image: s.image.slice(),
                inset: s.inset && { ...s.inset, image: s.inset.image.slice() },
              };
              await prepare([copy], signal);
              const steps = demo.steps.slice();
              steps.splice(index + 1, 0, copy);
              update({ steps }, index + 1);
            })
          }
        >
          <Copy size={16} />
        </button>
      </div>
      <div className="ys-layouts" aria-label="Scene layout">
        {Object.entries(layouts)
          .filter(([id]) => s.inset || !['pip', 'pair', 'compare', 'cutaway', 'planar'].includes(id))
          .map(([id, label]) => (
            <button key={id} onClick={() => applyLayout(id as Layout)} aria-pressed={layout === id}>
              <i className={'ys-' + id} />
              {label}
            </button>
          ))}
      </div>
      {layout === 'planar' && s.inset && s.plane && (
        <>
          <small>
            Review the pinned image throughout the shot. Lost corners hide the insert. Use Hide area for private
            details.
          </small>
          <div className="sdp-actions">
            <button className="button" onClick={() => mark('plane')}>
              Move insert
            </button>
            {clip &&
              (s.plane.paths ? (
                <button className="button" onClick={() => change({ plane: { area: s.plane!.area } })}>
                  Use fixed corners
                </button>
              ) : (
                <button className="button" onClick={followPlane}>
                  Track four corners
                </button>
              ))}
          </div>
        </>
      )}
      <label>
        Scene text
        <input maxLength={140} value={s.title} onChange={(e) => change({ title: e.target.value })} />
      </label>
      <details>
        <summary>
          <PictureInPicture2 size={15} /> Footage, B-roll & cameras
        </summary>
        {pick(true)}
        {demo.steps.length > 1 && (
          <details>
            <summary>Use a scene as B-roll</summary>
            <input
              type="search"
              placeholder="Find a scene by caption or file"
              aria-label="Find B-roll"
              value={query}
              onChange={(e) => setSettings({...settings,query:e.target.value})}
            />
            <small>Uses a muted copy of the source pixels. Scenes with privacy covers are excluded.</small>
            {demo.steps.map((other, i) => {
              const title = other.title || other.clip?.name || 'Untitled';
              if (
                index === i ||
                other.hidden.length ||
                other.follow === 'privacy' ||
                !(title + ' ' + (other.clip?.name ?? '')).toLowerCase().includes(query.toLowerCase().trim())
              )
                return null;
              return (
                <button
                  className="button"
                  key={other.id}
                  onClick={() =>
                    void run('Adding cutaway', async (signal) => {
                      const inset = { image: other.image.slice(), clip: other.clip && { ...other.clip, gain: 0 } };
                      const next = { ...s, inset, layout: 'cutaway' as const, insetKey: undefined, cutout: false };
                      await prepare([next], signal);
                      change(next);
                    })
                  }
                >
                  {i + 1} · {title.slice(0, 32)}
                </button>
              );
            })}
          </details>
        )}
        {source?.episode_tracks
          ?.filter((t) => t.kind !== 'audio')
          .map((t) => (
            <button
              key={t.source_id}
              className="button"
              onClick={() =>
                void run('Aligning camera', async (signal) => {
                  const start = (clip?.offset ?? s.time ?? 0) - t.offset_seconds;
                  if (start < 0 || start + s.seconds > t.duration + 0.05)
                    throw Error(
                      'That camera does not cover the whole scene. Trim the scene or choose another angle.'
                    );
                  const extra = await movingStep(
                    {
                      asset: '/api/studio/video/sources/' + t.source_id + '/media',
                      name: t.name,
                      start,
                      end: start + s.seconds,
                      gain: 0,
                    },
                    signal
                  );
                  const next = { ...s, inset: { image: extra.image, clip: extra.clip }, layout: 'pair' as const };
                  await prepare([next], signal);
                  change(next);
                })
              }
            >
              <Video size={14} />
              {t.name}
            </button>
          ))}
        {s.inset && (
          <>
            <small>Choose Inset, Two-up, Reveal or Cutaway above. Main audio keeps playing.</small>
            {s.inset.clip && (
              <>
                {slider(
                  'Second view starts at',
                  s.inset.clip.offset,
                  0,
                  Math.max(0, s.inset.clip.duration - 0.1),
                  (v) => change({ inset: { ...s.inset!, clip: { ...s.inset!.clip!, offset: v } } }),
                  1,
                  ' s',
                  0.05
                )}
                {slider(
                  'Second view sound',
                  s.inset.clip.gain,
                  0,
                  1,
                  (v) => change({ inset: { ...s.inset!, clip: { ...s.inset!.clip!, gain: v } } }),
                  100
                )}
                {s.inset.clip.duration - s.inset.clip.offset < s.seconds && (
                  <small>The last frame holds until the scene ends.</small>
                )}
              </>
            )}
            {layout === 'pip' && (
              <>
                {slider('Inset size', s.insetSize ?? 0.28, 0.15, 0.6, (v) => change({ insetSize: v }), 100)}
                <label>
                  Presenter side
                  <select
                    value={s.insetSide ?? 'auto'}
                    onChange={(e) => change({ insetSide: e.target.value as Step['insetSide'] })}
                  >
                    {options({ auto: 'Avoid focus', left: 'Left', right: 'Right' })}
                  </select>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={!!s.cutout}
                    onChange={(e) => change({ cutout: e.target.checked, insetKey: undefined })}
                  />{' '}
                  Remove presenter background locally
                </label>
                <label>
                  <input
                    type="checkbox"
                    disabled={s.cutout}
                    checked={!!s.insetKey}
                    onChange={(e) => change({ insetKey: e.target.checked ? '#00ff00' : undefined })}
                  />{' '}
                  Key out a background color
                </label>
                {s.insetKey && (
                  <>
                    <input
                      type="color"
                      aria-label="Background key color"
                      value={s.insetKey}
                      onChange={(e) => change({ insetKey: e.target.value })}
                    />
                    {slider('Tolerance', s.tolerance ?? 96, 0, 300, (v) => change({ tolerance: v }), 1, '', 1)}
                  </>
                )}
              </>
            )}
            <button
              className="button"
              onClick={() =>
                change({
                  inset: undefined,
                  layout: 'screen',
                  plane: undefined,
                  cutout: false,
                  insetKey: undefined,
                })
              }
            >
              Remove second view
            </button>
          </>
        )}
        {pick(false)}
        <small>Review privacy covers after replacing footage. A second view uses its own original pixels.</small>
      </details>
      <details open>
        <summary>Transition & movement</summary>
        <label>
          Into this scene
          <select
            value={s.join ?? demo.transition}
            disabled={(!index && (!demo.intro || !demo.title.trim())) || demo.still}
            onChange={(e) => change({ join: e.target.value as Join })}
          >
            {options(joins)}
          </select>
        </label>
        {(s.join ?? demo.transition) !== 'cut' && !demo.still && (
          <>
            {slider(
              'Transition length',
              s.joinSeconds ?? 0.34,
              0.1,
              1.2,
              (v) => change({ joinSeconds: v }),
              1,
              ' s'
            )}
          </>
        )}
        <div className="sdp-actions">
          <button className="button" onClick={playJoin}>
            <Play size={14} />
            Preview from join
          </button>
          <button
            className="button"
            aria-pressed={s.direction === -1}
            onClick={() => change({ direction: s.direction === -1 ? 1 : -1 })}
          >
            Reverse
          </button>
        </div>
        <label>
          Movement
          <select value={s.motion ?? 'focus'} onChange={(e) => change({ motion: e.target.value as Motion })}>
            {options(motion)}
          </select>
        </label>
        {demo.still && <small>Reduced motion is on in Design.</small>}
        {is3d && (
          <>
            {s.motion === 'object' && (
              <label>
                Plain GLB · up to 12 MB
                <input
                  type="file"
                  accept=".glb"
                  onChange={(e) => {
                    const model = e.target.files?.[0];
                    if (model) change({ model });
                  }}
                />
              </label>
            )}
            <label>
              Lighting
              <select
                value={s.light ?? 'day'}
                onChange={(e) => change({ light: e.target.value as Step['light'] })}
              >
                {options({ day: 'Daylight', studio: 'Studio', warm: 'Warm' })}
              </select>
            </label>
          </>
        )}
        {s.motion === 'path' && (
          <div className="sdp-actions">
            <button className="button" onClick={() => mark('startFocus')}>
              <ArrowUpFromLine size={13} />
              Set start
            </button>
            <button className="button" onClick={() => mark('endFocus')}>
              <ArrowDownToLine size={13} />
              Set end
            </button>
          </div>
        )}
        {s.motion === 'focus' || !s.motion || s.motion === 'path'
          ? slider('Zoom', s.zoom, 1, 2.5, (v) => change({ zoom: v }), 1, '×', 0.05)
          : s.motion !== 'static' && slider('Amount', s.amount ?? 0.7, 0, 1, (v) => change({ amount: v }), 100)}
        <label>
          Timing
          <select
            value={s.easing ?? 'smooth'}
            onChange={(e) => change({ easing: e.target.value as Step['easing'] })}
          >
            {options({ smooth: 'Ease in and out', linear: 'Steady', out: 'Ease out' })}
          </select>
        </label>
      </details>
      <details>
        <summary>Callouts & tracking</summary>
        <label>
          Callout
          <input
            placeholder="Schedule report"
            maxLength={48}
            value={s.overlayText ?? ''}
            onChange={(e) => change({ overlayText: e.target.value })}
          />
        </label>
        <label>
          Highlight
          <select
            value={s.emphasis ?? 'ring'}
            onChange={(e) => change({ emphasis: e.target.value as Step['emphasis'], marker: true })}
          >
            {options({ ring: 'Ring', arrow: 'Arrow', spot: 'Spotlight', magnify: 'Magnifier', off: 'None' })}
          </select>
        </label>
        <div className="sdp-actions">
          <button className="button" onClick={() => mark('focus')}>
            <Focus size={15} />
            Pick target
          </button>
          <button className="button" onClick={() => mark('hide')}>
            Hide area
          </button>
        </div>
        {clip ? (
          <>
            <small>Pick a target on the first frame, then track it. This stays on your device.</small>
            <div className="sdp-actions">
              <button className="button" onClick={() => trackTarget('face')}>
                <ScanFace size={15} />
                Follow face
              </button>
              <button disabled={!s.focus} className="button" onClick={() => trackTarget('point')}>
                Follow point
              </button>
            </div>
            {track && (
              <>
                <label>
                  Attach to
                  <select
                    value={s.follow ?? 'target'}
                    onChange={(e) =>
                      change({
                        follow: e.target.value as Step['follow'],
                        zoom: e.target.value === 'frame' ? 1.65 : 1,
                      })
                    }
                  >
                    {options({
                      target: 'Tracked center',
                      ...(track.kind === 'face' ? { eyes: 'Eyes', mouth: 'Mouth' } : {}),
                      frame: 'Follow with camera',
                      privacy: 'Opaque cover',
                      off: 'Off',
                    })}
                  </select>
                </label>
                <small>
                  {track.points.filter((p) => !p.confidence).length} uncertain samples. Check the entire clip. A
                  lost privacy track covers the full frame.
                </small>
                <button className="button" onClick={correct}>
                  Correct track from playhead
                </button>
                <button className="button" onClick={() => change({ track: undefined, follow: 'off', zoom: 1 })}>
                  Remove track
                </button>
              </>
            )}
          </>
        ) : (
          <small>Add a video clip for face, eye, lip and point tracking.</small>
        )}
      </details>
      <details>
        <summary>Text animation & color</summary>
        <label>
          Text style
          <select
            value={s.captionStyle ?? 'line'}
            onChange={(e) => change({ captionStyle: e.target.value as Step['captionStyle'] })}
          >
            {options({
              line: 'Simple',
              label: 'Lower third',
              type: 'Type on',
              words: 'Word reveal',
              underline: 'Draw underline',
              highlight: 'Accent color',
            })}
          </select>
        </label>
        <label>
          Look
          <select value={s.tone ?? 'clean'} onChange={(e) => change({ tone: e.target.value as Step['tone'] })}>
            {options({
              clean: 'Original',
              cool: 'Cool',
              warm: 'Warm',
              mono: 'Monochrome',
              soft: 'Soft',
              bold: 'Bold',
            })}
          </select>
        </label>
        {(['exposure', 'contrast', 'saturation'] as const).map((k) => (
          <div key={k}>{slider(k, s[k] ?? 0, -0.7, 0.7, (v) => change({ [k]: v }), 100)}</div>
        ))}
        <button
          className="button"
          onClick={() => change({ tone: 'clean', exposure: 0, contrast: 0, saturation: 0 })}
        >
          Reset colors
        </button>
      </details>
      <details>
        <summary>Auto layout for the sequence</summary>
        <select
          aria-label="Auto layout style"
          value={preset}
          onChange={(e) => setSettings({...settings,preset:e.target.value as keyof typeof presets})}
        >
          {options(presets)}
        </select>
        <small>Adjusts framing and reading time for unpinned scenes. Footage and covers stay in place.</small>
        <button className="button" onClick={() => update({ steps: autoDesign(demo, preset) }, index)}>
          Arrange unpinned scenes
        </button>
      </details>
    </>
  );
}
