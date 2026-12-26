'use client';

import { useRef, useState, type PointerEvent } from 'react';
import { ArrowDown, ArrowUp, Copy, Plus, Trash2, X, ScanFace, Crosshair } from 'lucide-react';
import {
  channels,
  clamp,
  dragBox,
  full,
  panel,
  pathFor,
  region,
  sizes,
  type Box,
  type Channel,
  type Panel,
  type Ratio,
  type Scene,
} from '@/lib/studio-clip-farm';
import { useWorkField } from '@/lib/studio-progress';

type SavedLayout = { name: string; format: Ratio; panels: Panel[] };
function validLibrary(items: SavedLayout[]) {
  return (
    Array.isArray(items) &&
    items.every(
      (item) =>
        item &&
        typeof item.name === 'string' &&
        Object.hasOwn(sizes, item.format) &&
        Array.isArray(item.panels) &&
        item.panels.length > 0 &&
        item.panels.length <= 6 &&
        item.panels.every(
          (p) =>
            p &&
            Object.hasOwn(channels, p.source) &&
            ['cover', 'contain', 'stretch'].includes(p.fit) &&
            [p.x, p.y, p.w, p.h].every(Number.isFinite) &&
            p.x >= 0 &&
            p.y >= 0 &&
            p.w > 0 &&
            p.h > 0 &&
            p.x + p.w <= 1.0001 &&
            p.y + p.h <= 1.0001 &&
            (p.zoom ?? 1) >= 1 &&
            (p.zoom ?? 1) <= 3
        )
    )
  );
}
export function LayoutLibrary({
  apply,
  save,
}: {
  apply: (item: SavedLayout) => void;
  save?: Omit<SavedLayout, 'name'>;
}) {
  const [items, store] = useWorkField<SavedLayout[]>('clip-layout-presets-v1', [], validLibrary);
  const [name, write] = useState(''),
    [notice, notify] = useState(''),
    [remove, confirm] = useState('');
  const trimmed = name.trim();
  const exists = items.some((s) => s.name.toLowerCase() === trimmed.toLowerCase());
  if (!items.length && !save) return null;
  return (
    <div className="cf-library">
      {!!items.length && (
        <>
          <h4>Saved layouts</h4>
          <div className="cf-row cf-wrap">
            {items.map((item) => (
              <div key={item.name} className="cf-layout-item">
                <button
                  title={item.format + ' · ' + item.panels.length + ' layers'}
                  onClick={() => apply(item)}
                >
                  {item.name}
                </button>
                {save && (
                  <button aria-label={'Remove preset ' + item.name} onClick={() => confirm(item.name)}>
                    <X size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      {remove && (
        <div className="cf-row cf-wrap">
          Delete “{remove}”?
          <button
            onClick={() => {
              store(items.filter((s) => s.name !== remove));
              confirm('');
              notify('');
            }}
          >
            Delete
          </button>
          <button onClick={() => confirm('')}>Cancel</button>
        </div>
      )}
      {save && (
        <details>
          <summary>Save as preset</summary>
          <small>Reuse this shape and layer placement. Each clip keeps its own camera motion.</small>
          <label>
            Preset name
            <input
              maxLength={40}
              value={name}
              placeholder="Game and facecam"
              onChange={(e) => {
                write(e.target.value);
                notify('');
              }}
            />
          </label>
          <button
            disabled={!trimmed}
            onClick={() => {
              store([
                { ...save, name: trimmed },
                ...items.filter((s) => s.name.toLowerCase() !== trimmed.toLowerCase()),
              ]);
              notify('Saved “' + trimmed + '” on this device.');
              write('');
            }}
          >
            {exists ? 'Replace preset' : 'Save preset'}
          </button>
          {notice && <small role="status">{notice}</small>}
        </details>
      )}
    </div>
  );
}

const percent = (n: number) => Number((n * 100).toFixed(2));
export function BoxFields({ box, set, label }: { box: Box; set: (b: Box) => void; label: string }) {
  const entries = { x: 'Left', y: 'Top', w: 'Width', h: 'Height' };
  return (
    <div className="cf-box-fields">
      {(Object.keys(entries) as (keyof Box)[]).map((k) => (
        <label key={k}>
          {entries[k]} %
          <input
            aria-label={label + ' ' + entries[k].toLowerCase() + ' (%)'}
            type="number"
            step={0.1}
            min={k === 'w' || k === 'h' ? 1 : 0}
            key={box[k]}
            defaultValue={percent(box[k])}
            max={100}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            onBlur={(e) => {
              const next = { x: box.x, y: box.y, w: box.w, h: box.h };
              if (
                e.target.value !== '' &&
                Number.isFinite(e.target.valueAsNumber) &&
                e.target.valueAsNumber !== percent(box[k])
              ) {
                next[k] = clamp(e.target.valueAsNumber / 100, k === 'w' || k === 'h' ? 0.01 : 0, 1);
                next.x = Math.min(next.x, 1 - next.w);
                next.y = Math.min(next.y, 1 - next.h);
                set(next);
              }
              e.target.value = String(percent(next[k]));
            }}
          />
        </label>
      ))}
    </div>
  );
}

const places = [
  'top left',
  'top center',
  'top right',
  'middle left',
  'center',
  'middle right',
  'bottom left',
  'bottom center',
  'bottom right',
];
function placed(box: Box, n: number): Box {
  const xGap = Math.min(0.04, (1 - box.w) / 2),
    yGap = Math.min(0.04, (1 - box.h) / 2);
  return {
    x: [xGap, (1 - box.w) / 2, 1 - box.w - xGap][n % 3],
    y: [yGap, (1 - box.h) / 2, 1 - box.h - yGap][Math.floor(n / 3)],
    w: box.w,
    h: box.h,
  };
}

type LayerProps = {
  panels: Panel[];
  format: Ratio;
  selected: number;
  scene: Scene;
  replay: boolean;
  select: (index: number) => void;
  commit: (panels: Panel[]) => void;
  setup?: (source: Channel) => void;
};
export function ScanLayers({
  format,
  panels,
  replay,
  commit,
}: Pick<LayerProps, 'format' | 'panels' | 'replay' | 'commit'>) {
  const [selected, pick] = useState(0);
  const current = Math.min(selected, panels.length - 1);
  const [w, h] = sizes[format];
  const drag = useRef<{ index: number; x: number; y: number; corner?: string } | null>(null);
  const [draft, setDraft] = useState<Box | null>(null);
  function place(e: PointerEvent<HTMLButtonElement>, done = false) {
    const start = drag.current;
    if (!start || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const rect = e.currentTarget.parentElement!.getBoundingClientRect();
    const dx = (e.clientX - start.x) / rect.width,
      dy = (e.clientY - start.y) / rect.height;
    const box = dragBox(panels[start.index], dx, dy, start.corner, e.shiftKey);
    if (!done) return setDraft(box);
    drag.current = null;
    setDraft(null);
    if (Math.hypot(dx, dy) > 0.003) commit(panels.map((p, i) => (i === start.index ? { ...p, ...box } : p)));
  }
  return (
    <details className="cf-scan-layers">
      <summary>Customize layout · {panels.length} / 6 layers</summary>
      <small>
        Drag layers to place them. Resize from a corner or hold Shift to keep proportions. Set camera tracking
        in Review.
      </small>
      <div className="cf-wire" style={{ aspectRatio: w + '/' + h, width: Math.round((164 * w) / h) }}>
        {panels.map((layer, i) => {
          const p = i === current && draft ? draft : layer;
          return (
            <button
              key={i}
              aria-label={'Select layer ' + (i + 1)}
              aria-pressed={i === current}
              onPointerDown={(e) => {
                if (e.button !== 0 || !e.isPrimary) return;
                pick(i);
                drag.current = {
                  index: i,
                  x: e.clientX,
                  y: e.clientY,
                  corner: (e.target as HTMLElement).dataset.corner,
                };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => place(e)}
              onPointerUp={(e) => place(e, true)}
              onLostPointerCapture={() => {
                drag.current = null;
                setDraft(null);
              }}
              onClick={() => pick(i)}
              style={{
                left: p.x * 100 + '%',
                top: p.y * 100 + '%',
                width: p.w * 100 + '%',
                height: p.h * 100 + '%',
              }}
            >
              {i + 1}
              {i === current && (
                <span className="cf-outline selected">
                  {['nw', 'ne', 'sw', 'se'].map((corner) => (
                    <i key={corner} data-corner={corner} />
                  ))}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <LayerEditor
        format={format}
        panels={panels}
        scene={{ start: 0, end: 1, regions: {} }}
        replay={replay}
        commit={commit}
        selected={current}
        select={pick}
      />
    </details>
  );
}
export function LayerEditor({ panels, format, selected, scene, replay, select, commit, setup }: LayerProps) {
  const [adding, open] = useState(false);
  const item = panels[selected],
    source = item.source;
  const tracked = source === 'camera' || source === 'camera2' || source === 'object';
  const chat = replay && source === 'chat';
  const moving = !!pathFor(scene, source)?.length;
  const available = !!region(scene, source, scene.start, item.follow);
  const maxed = panels.length >= 6;
  function patch(values: Partial<Panel>) {
    commit(panels.map((p, i) => (i === selected ? { ...p, ...values } : p)));
  }
  function add(p: Panel) {
    if (maxed) return;
    select(panels.length);
    commit([...panels, p]);
    open(false);
  }
  function reorder(to: number) {
    const next = panels.slice();
    next.splice(selected, 1);
    next.splice(to, 0, item);
    commit(next);
    select(to);
  }
  return (
    <div className="cf-layers">
      <div className="cf-row cf-between">
        <h4>Layers · back to front</h4>
        <button aria-label="Add layer" aria-expanded={adding} disabled={maxed} onClick={() => open(!adding)}>
          <Plus size={15} />
          Add layer
        </button>
      </div>
      {adding && (
        <div className="cf-row cf-wrap cf-layer-picker" role="group" aria-label="New layer source">
          {(Object.keys(channels) as Channel[]).map((key) => (
            <button
              key={key}
              aria-label={'Add ' + channels[key]}
              disabled={key === 'chat' && replay && panels.some((p) => p.source === 'chat')}
              onClick={() => {
                const w = format === 'vertical' ? 0.46 : 0.32;
                const h = Math.min(0.55, ((w * sizes[format][0]) / sizes[format][1]) * 0.75);
                const box = placed({ x: 0, y: 0, w, h }, key === 'camera2' ? 0 : 2);
                add({ ...box, source: key, fit: key === 'chat' ? 'contain' : 'cover' });
              }}
            >
              {key === 'camera' || key === 'camera2' ? <ScanFace size={15} /> : <Plus size={13} />}
              {channels[key]}
            </button>
          ))}
          <small>
            Camera layers follow detected motion automatically. Set the source box for missing cameras.
          </small>
        </div>
      )}
      <div className="cf-row cf-wrap">
        {panels.map((p, i) => (
          <button
            key={i}
            aria-pressed={i === selected}
            onClick={() => {
              select(i);
              open(false);
            }}
          >
            {i + 1} · {channels[p.source]}
          </button>
        ))}
      </div>
      <div className="cf-row cf-props">
        <label>
          Content
          <select value={source} onChange={(e) => patch({ source: e.target.value as Channel, follow: true })}>
            {Object.entries(channels).map(([key, s]) => (
              <option
                key={key}
                value={key}
                disabled={
                  key === 'chat' && replay && panels.some((p, i) => i !== selected && p.source === 'chat')
                }
              >
                {s}
              </option>
            ))}
          </select>
        </label>
        {!chat && (
          <label>
            Scale
            <select value={item.fit} onChange={(e) => patch({ fit: e.target.value as Panel['fit'] })}>
              <option value="cover">Fill</option>
              <option value="contain">Fit</option>
              <option value="stretch">Stretch</option>
            </select>
          </label>
        )}
      </div>
      {tracked && (
        <>
          <div className="cf-row cf-between cf-wrap">
            <label>
              <input
                type="checkbox"
                checked={item.follow !== false}
                onChange={(e) => patch({ follow: e.target.checked })}
              />
              Follow motion
            </label>
            {setup && (
              <button onClick={() => setup(source)}>
                <Crosshair size={14} />
                Set up {channels[source]}
              </button>
            )}
          </div>
          <small>
            {!setup
              ? 'Enable scene detection for automatic framing. You can correct it during review.'
              : !available
                ? 'Draw a source box to replace the full picture.'
                : item.follow === false
                  ? 'This layer uses a fixed crop in each scene.'
                  : moving
                    ? 'Following motion in this scene.'
                    : 'Fixed box here. Track it or set keyframes in Regions.'}
          </small>
        </>
      )}
      <div className="cf-placement">
        <div className="cf-anchor-grid" role="group" aria-label="Quick placement">
          {places.map((name, i) => (
            <button
              key={name}
              title={'Place ' + name}
              aria-label={'Place ' + name}
              onClick={() =>
                patch(placed(item.w === 1 && item.h === 1 ? { ...item, w: 0.4, h: 0.3 } : item, i))
              }
            >
              <i />
            </button>
          ))}
        </div>
        <div>
          <div className="cf-row cf-wrap">
            <button onClick={() => patch(full)}>Full frame</button>
            <button
              onClick={() => patch(placed({ ...item, w: 0.36, h: format === 'vertical' ? 0.2 : 0.32 }, 2))}
            >
              Inset
            </button>
          </div>
          <small>
            {setup
              ? 'Drag to move. Resize from any corner. Hold Shift to keep proportions.'
              : 'Use a quick placement or enter exact percentages below.'}
          </small>
        </div>
      </div>
      {!chat && (
        <>
          <label>
            Zoom · {percent(item.zoom ?? 1)}%
            <input
              aria-label="Layer zoom"
              type="range"
              min={1}
              max={3}
              step={0.01}
              value={item.zoom ?? 1}
              onChange={(e) => patch({ zoom: +e.target.value })}
            />
          </label>
          <details>
            <summary>Adjust crop focus</summary>
            <small>Shift the visible part of the source when filling a layer or zooming in.</small>
            {(['focus_x', 'focus_y'] as const).map((key, i) => (
              <label key={key}>
                {i ? 'Vertical' : 'Horizontal'} · {percent(item[key] ?? 0.5)}%
                <input
                  aria-label={i ? 'Vertical focus' : 'Horizontal focus'}
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={item[key] ?? 0.5}
                  onChange={(e) => patch({ [key]: +e.target.value })}
                />
              </label>
            ))}
            <button onClick={() => patch({ zoom: 1, focus_x: 0.5, focus_y: 0.5 })}>
              Reset zoom and focus
            </button>
          </details>
        </>
      )}
      <details>
        <summary>Position and size</summary>
        <BoxFields box={item} set={patch} label="Layer" />
        <div className="cf-row cf-wrap">
          <button onClick={() => reorder(0)} disabled={selected === 0}>
            Send to back
          </button>
          <button onClick={() => reorder(panels.length - 1)} disabled={selected === panels.length - 1}>
            Bring to front
          </button>
        </div>
      </details>
      <div className="cf-row cf-between">
        <button
          title="Move layer back"
          aria-label="Move layer back"
          disabled={selected === 0}
          onClick={() => reorder(selected - 1)}
        >
          <ArrowDown size={15} />
        </button>
        <button
          title="Move layer forward"
          aria-label="Move layer forward"
          disabled={selected === panels.length - 1}
          onClick={() => reorder(selected + 1)}
        >
          <ArrowUp size={15} />
        </button>
        <button
          title="Duplicate layer"
          aria-label="Duplicate layer"
          disabled={maxed || chat}
          onClick={() =>
            add({ ...item, x: clamp(item.x + 0.04, 0, 1 - item.w), y: clamp(item.y + 0.04, 0, 1 - item.h) })
          }
        >
          <Copy size={15} />
          Copy
        </button>
        <button
          title="Remove layer"
          aria-label="Remove layer"
          disabled={panels.length === 1}
          onClick={() => {
            commit(panels.filter((_, i) => i !== selected));
            select(Math.max(0, selected - 1));
          }}
        >
          <Trash2 size={15} />
        </button>
      </div>
    </div>
  );
}
