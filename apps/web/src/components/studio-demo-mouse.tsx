import {
  CircleDot,
  Crosshair,
  Hand,
  MousePointer2,
  MousePointerClick,
  PenLine,
  Play,
  Scan,
  StopCircle,
  Touchpad,
  X,
} from 'lucide-react';
import {
  defaultMouse,
  mouseFor,
  mouseTime,
  mouseUnavailable,
  type MouseStyle,
} from '@/lib/studio-demo-mouse';
import type { Point, Step } from '@/lib/studio-demo';

export type MouseTool = 'mouseTarget' | 'mouseStart' | 'mouseRecord';
type Props = {
  step: Step;
  duration: number;
  elapsed: number;
  active: MouseTool | null;
  playing: boolean;
  reduced: boolean;
  previous?: Point;
  others: number;
  change: (mouse: MouseStyle | undefined) => void;
  pick: (mode: MouseTool) => void;
  preview: () => void;
  design: () => void;
  apply: () => void;
};
const looks = [
  ['light', 'Arrow', MousePointer2],
  ['dark', 'Dark', MousePointer2],
  ['hand', 'Hand', Hand],
  ['dot', 'Dot', CircleDot],
  ['touch', 'Touch', Touchpad],
  ['none', 'Click only', MousePointerClick],
] as const;
const actions = {
  click: 'Click',
  double: 'Double click',
  hover: 'Hover',
  hold: 'Press & hold',
  drag: 'Drag',
};
const motions = {
  natural: 'Natural arc',
  careful: 'Pause & correct',
  swift: 'Quick flick',
  straight: 'Direct',
  still: 'In place',
};
const marks = { soft: 'Soft pulse', ring: 'Thin ripple', ticks: 'Short rays', none: 'No highlight' };
const hints = {
  mouseStart: 'Click where the pointer should appear.',
  mouseTarget: 'Click the control in the preview. This keeps the camera where it is.',
  mouseRecord: 'Hold down and trace your movement on the preview. Release over the target. Pauses count.',
};
function options(list: Record<string, string>) {
  return Object.entries(list).map(([k, v]) => (
    <option key={k} value={k}>
      {v}
    </option>
  ));
}
export function MousePanel({
  step,
  duration,
  elapsed,
  active,
  playing,
  reduced,
  previous,
  others,
  change,
  pick,
  preview,
  design,
  apply,
}: Props) {
  const mouse = mouseFor(step);
  const m = mouse ?? defaultMouse;
  const update = (patch: Partial<MouseStyle>) => change({ ...m, ...patch });
  const drag = m.action === 'drag';
  const when = drag ? 'Release' : m.action === 'hover' ? 'Arrive' : 'Click';
  const at = mouseTime(m, duration);
  const note = m.target
    ? 'Custom target'
    : step.track && step.follow && !['off', 'privacy', 'frame'].includes(step.follow)
      ? 'Follows tracking'
      : step.focus
        ? 'Uses scene focus'
        : 'Screen center';
  if (mouseUnavailable(step))
    return (
      <div>
        <h3>Mouse &amp; clicks</h3>
        <small>Choose a scene showing the main screen to add a pointer. This layout hides it.</small>
      </div>
    );
  return (
    <div className="sdp-mouse">
      <header>
        <h3>Mouse &amp; clicks</h3>
        {mouse && (
          <button className="button" type="button" onClick={() => change(undefined)}>
            <X size={14} /> Remove
          </button>
        )}
      </header>
      {reduced && (
        <div className="sdp-mouse-note">
          <small>Reduced motion keeps the pointer still and mutes clicks.</small>
          <button className="button" type="button" onClick={design}>
            Open motion settings
          </button>
        </div>
      )}
      {!mouse && <small>Choose a pointer for this scene. You can place it without zooming in.</small>}
      <div className="sdp-pointer-grid" role="group" aria-label="Pointer appearance">
        {looks.map(([id, label, Icon]) => (
          <button
            type="button"
            key={id}
            aria-pressed={mouse?.cursor === id}
            disabled={reduced && id === 'none'}
            onClick={() =>
              update({
                cursor: id,
                ...(id === 'none'
                  ? {
                      action: m.action === 'hover' ? 'click' : m.action,
                      feedback: m.feedback === 'none' ? 'soft' : m.feedback,
                    }
                  : {}),
                ...(id === 'touch' && !mouse ? { movement: 'still' } : {}),
              })
            }
          >
            <Icon
              size={20}
              strokeWidth={1.8}
              fill={id === 'light' || id === 'hand' ? '#fcfcff' : id === 'dark' ? '#131b28' : 'none'}
              stroke={
                id === 'light' || id === 'hand' ? '#172135' : id === 'dark' ? '#fafafa' : 'currentColor'
              }
            />
            {label}
          </button>
        ))}
      </div>
      {mouse && (
        <>
          <div className="sdp-mouse-row">
            <button
              type="button"
              className="button"
              aria-pressed={active === 'mouseTarget'}
              onClick={() => pick('mouseTarget')}
            >
              <Crosshair size={15} />
              {drag ? 'Set end' : 'Set target'}
            </button>
            {!reduced && (
              <button type="button" className="button primary" onClick={preview}>
                {playing ? <StopCircle size={15} /> : <Play size={15} />}
                {playing ? 'Stop preview' : 'Preview gesture'}
              </button>
            )}
          </div>
          {active ? (
            <div className="sdp-mouse-note" role="status">
              {hints[active]}{' '}
              <button className="button" onClick={() => pick(active)}>
                Cancel
              </button>
            </div>
          ) : (
            <small>
              {note}
              {m.path ? ' · Recorded path' : ''}
              {step.focus && m.target && ' · Camera focus unchanged'}
            </small>
          )}
          {!reduced && (
            <>
              <div className="sdp-mouse-row">
                <label>
                  Gesture
                  <select
                    value={m.action}
                    onChange={(e) => {
                      const action = e.target.value as MouseStyle['action'];
                      update({
                        action,
                        ...(action === 'hover' && m.cursor === 'none' ? { cursor: 'light' } : {}),
                        ...(action === 'drag' && m.movement === 'still' ? { movement: 'natural' } : {}),
                      });
                    }}
                  >
                    {options(actions)}
                  </select>
                </label>
                {m.action !== 'hover' && (
                  <label>
                    Click effect
                    <select
                      value={m.feedback}
                      onChange={(e) => update({ feedback: e.target.value as MouseStyle['feedback'] })}
                    >
                      {options(
                        m.cursor === 'none'
                          ? { soft: marks.soft, ring: marks.ring, ticks: marks.ticks }
                          : marks
                      )}
                    </select>
                  </label>
                )}
              </div>
              <div className="sdp-mouse-row">
                <label>
                  {when} at · {at.toFixed(2)} s
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step=".001"
                    aria-label="Gesture timing"
                    aria-valuetext={at.toFixed(2) + ' seconds'}
                    value={m.at}
                    onChange={(e) => update({ at: +e.target.value })}
                  />
                </label>
                <button
                  className="button"
                  type="button"
                  onClick={() => update({ at: Math.max(0, Math.min(1, elapsed / duration)) })}
                >
                  At playhead
                </button>
              </div>
              {m.cursor !== 'none' && (
                <>
                  <div className="sdp-mouse-row">
                    <label>
                      Movement
                      <select
                        value={m.path ? 'recorded' : m.movement}
                        onChange={(e) =>
                          update({
                            movement: e.target.value as MouseStyle['movement'],
                            path: undefined,
                            travel: undefined,
                          })
                        }
                      >
                        {m.path && <option value="recorded">Recorded path</option>}
                        {Object.entries(motions)
                          .filter(([id]) => id !== 'still' || !drag)
                          .map(([id, name]) => (
                            <option key={id} value={id}>
                              {name}
                            </option>
                          ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="button"
                      aria-pressed={active === 'mouseRecord'}
                      onClick={() => pick('mouseRecord')}
                    >
                      <PenLine size={14} />
                      {m.path ? 'Redraw path' : 'Draw path'}
                    </button>
                  </div>
                  {m.movement !== 'still' && (
                    <div className="sdp-actions">
                      <button
                        type="button"
                        className="button"
                        aria-pressed={active === 'mouseStart'}
                        onClick={() => pick('mouseStart')}
                      >
                        <Scan size={15} /> Set start
                      </button>
                      {previous && (
                        <button
                          className="button"
                          onClick={() => update({ from: previous, path: undefined, travel: undefined })}
                        >
                          From previous target
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </>
          )}
          <details>
            <summary>Size, path &amp; visibility</summary>
            <label>
              Size · {Math.round(m.size * 100)}%
              <input
                aria-label="Pointer size"
                type="range"
                min=".55"
                max="2"
                step=".05"
                value={m.size}
                onChange={(e) => update({ size: +e.target.value })}
              />
            </label>
            {!reduced && m.cursor !== 'none' && m.movement !== 'still' && (
              <label>
                Travel · {m.travel === undefined ? 'Auto' : m.travel.toFixed(2) + ' s'}
                <input
                  type="range"
                  aria-label="Travel time"
                  min=".06"
                  max={Math.max(0.06, Math.min(8, at))}
                  step=".01"
                  value={m.travel ?? (m.movement === 'swift' ? 0.33 : m.movement === 'careful' ? 0.94 : 0.64)}
                  onChange={(e) => update({ travel: +e.target.value })}
                />
                <small>Long paths speed up to arrive on time.</small>
              </label>
            )}
            {!reduced && m.cursor !== 'none' && (
              <label>
                After the gesture
                <select
                  value={m.stay ? 'stay' : m.aside && m.cursor !== 'touch' ? 'aside' : 'fade'}
                  onChange={(e) =>
                    update({ stay: e.target.value === 'stay', aside: e.target.value === 'aside' })
                  }
                >
                  <option value="fade">Fade away</option>
                  {m.cursor !== 'touch' && <option value="aside">Move aside and fade</option>}
                  <option value="stay">Stay on screen</option>
                </select>
              </label>
            )}
            {(m.target || m.from || m.travel !== undefined) && (
              <button
                type="button"
                className="button"
                onClick={() =>
                  update({ from: undefined, path: undefined, target: undefined, travel: undefined })
                }
              >
                Reset path and target
              </button>
            )}
          </details>
          {!reduced && m.action !== 'hover' && (
            <details>
              <summary>
                Click sound · {m.sound === 'mouse' ? 'Mouse' : m.sound === 'tap' ? 'Soft tap' : 'Off'}
              </summary>
              <label>
                Sound
                <select
                  value={m.sound ?? 'off'}
                  onChange={(e) => update({ sound: e.target.value as MouseStyle['sound'] })}
                >
                  {options({ off: 'Silent', mouse: 'Mouse switch', tap: 'Soft tap' })}
                </select>
              </label>
              {m.sound && m.sound !== 'off' && (
                <label>
                  Click volume · {Math.round((m.volume ?? 0.35) * 100)}%
                  <input
                    type="range"
                    aria-label="Click volume"
                    min="0"
                    max="1"
                    step=".01"
                    value={m.volume ?? 0.35}
                    onChange={(e) => update({ volume: +e.target.value })}
                  />
                </label>
              )}
            </details>
          )}
          {others > 0 && (
            <details>
              <summary>Use this style on more scenes</summary>
              <small>
                Copies the look, movement style and sound to other unlocked scenes with a target. Keeps their
                timing and custom paths.
              </small>
              <button type="button" className="button" onClick={apply}>
                Apply to {others} other {others === 1 ? 'scene' : 'scenes'}
              </button>
            </details>
          )}
        </>
      )}
    </div>
  );
}
