import { Copy } from 'lucide-react';
import { defaultSubtitleStyle, type SubtitleStyle } from '@/lib/studio-clip-subtitles';

export const transitions = {
  cut: 'Cut',
  fade: 'Fade',
  rise: 'Rise',
  slide: 'Slide in',
  zoom: 'Zoom in',
};

const presets: [string, Partial<SubtitleStyle>][] = [
  ['Spotlight', {}],
  ['Cinema', { effect: 'plain', size: 36, background: 'plate' }],
  [
    'Punch',
    { font: 'heavy', size: 56, uppercase: true, effect: 'pop', accent: '#ADFFB6', transition: 'zoom' },
  ],
  ['Type', { font: 'mono', effect: 'reveal', color: '#FFF4D3', background: 'plate', transition: 'cut' }],
  ['Karaoke', { effect: 'underline', accent: '#69DFFF', transition: 'slide' }],
  [
    'Solo',
    { effect: 'solo', size: 64, font: 'heavy', uppercase: true, color: '#FFB593', transition: 'rise' },
  ],
];

export function SubtitleStyleControls({
  style,
  patch,
  copy,
}: {
  style: SubtitleStyle;
  patch: (change: Partial<SubtitleStyle>) => void;
  copy?: (style: SubtitleStyle) => void;
}) {
  return (
    <div className="cf-sub-grid">
      <div className="cf-sub-presets" aria-label="Subtitle presets">
        {presets.map(([name, options]) => {
          const preset = {
            ...defaultSubtitleStyle,
            ...options,
            position: style.position,
            enabled: style.enabled,
          };
          const current = (Object.keys(preset) as (keyof SubtitleStyle)[]).every(
            (k) => style[k] === preset[k]
          );
          return (
            <button key={name} aria-pressed={current} onClick={() => patch(preset)}>
              <span
                aria-hidden
                style={{
                  fontFamily: preset.font === 'mono' ? 'monospace' : 'Arial, sans-serif',
                  background: preset.background === 'plate' ? '#0b0d10' : undefined,
                  fontWeight: preset.font === 'heavy' ? 1000 : 700,
                  textDecoration: preset.effect === 'underline' ? 'underline' : undefined,
                  color: ['plain', 'reveal', 'solo'].includes(preset.effect) ? preset.color : preset.accent,
                }}
              >
                {preset.uppercase ? 'ABC' : preset.effect === 'reveal' ? 'Ab▏' : 'Abc'}
              </span>
              {name}
            </button>
          );
        })}
      </div>
      <div className="cf-sub-position">
        <div className="cf-sub-compass" role="group" aria-label="Subtitle placement">
          {(['top', 'middle', 'bottom'] as const).flatMap((y) =>
            (['left', 'center', 'right'] as const).map((x) => {
              const key = `${y}-${x}` as const;
              const name = y[0].toUpperCase() + y.slice(1) + ' ' + x;
              return (
                <button
                  key={key}
                  aria-label={name}
                  title={name}
                  aria-pressed={style.position === key}
                  onClick={() => patch({ position: key })}
                >
                  <i />
                </button>
              );
            })
          )}
        </div>
        <div className="cf-sub-grid">
          <strong>Position</strong>
          <small>{style.position.replace('-', ' ')}</small>
          <label>
            Size · {style.size} px
            <input
              aria-label="Subtitle size"
              type="range"
              min={22}
              max={68}
              value={style.size}
              onChange={(e) => patch({ size: +e.target.value })}
            />
          </label>
        </div>
      </div>
      <div className="cf-sub-pair">
        <label>
          Word animation
          <select
            value={style.effect}
            onChange={(e) => patch({ effect: e.target.value as SubtitleStyle['effect'] })}
          >
            <option value="plain">Still text</option>
            <option value="highlight">Highlight</option>
            <option value="pop">Pop</option>
            <option value="underline">Underline</option>
            <option value="reveal">Reveal in order</option>
            <option value="solo">One at a time</option>
          </select>
        </label>
        <label>
          Line transition
          <select
            aria-label="Line transition"
            value={style.transition}
            onChange={(e) => patch({ transition: e.target.value as SubtitleStyle['transition'] })}
          >
            {Object.entries(transitions).map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Transition time · {style.duration} ms
        <input
          aria-label="Transition time"
          type="range"
          min={60}
          max={600}
          step={10}
          value={style.duration}
          onChange={(e) => patch({ duration: +e.target.value })}
        />
      </label>
      <div className="cf-sub-pair">
        <label>
          Text color
          <input type="color" value={style.color} onChange={(e) => patch({ color: e.target.value })} />
        </label>
        <label>
          Highlight color
          <input type="color" value={style.accent} onChange={(e) => patch({ accent: e.target.value })} />
        </label>
        <label>
          Typeface
          <select
            value={style.font}
            onChange={(e) => patch({ font: e.target.value as SubtitleStyle['font'] })}
          >
            <option value="sans">Sans bold</option>
            <option value="heavy">Heavy</option>
            <option value="mono">Mono</option>
          </select>
        </label>
        <label>
          Contrast
          <select
            value={style.background}
            onChange={(e) => patch({ background: e.target.value as SubtitleStyle['background'] })}
          >
            <option value="outline">Outline</option>
            <option value="plate">Dark box</option>
            <option value="shadow">Shadow</option>
          </select>
        </label>
      </div>
      <label>
        <input
          type="checkbox"
          checked={style.uppercase}
          onChange={(e) => patch({ uppercase: e.target.checked })}
        />
        All caps
      </label>
      {copy && (
        <button onClick={() => copy(style)}>
          <Copy size={14} />
          Copy style to unreviewed clips
        </button>
      )}
    </div>
  );
}
