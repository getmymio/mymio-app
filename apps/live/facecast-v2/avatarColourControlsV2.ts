import { defaultAvatarColourV2, type AvatarColourV2 } from './avatarColourV2.js';

export interface AvatarColourBridgeV2 {
  getAvatarColour(): AvatarColourV2;
  setAvatarColour(value: AvatarColourV2): boolean;
}

const filters = [
  ['original', 'Original'],
  ['warm', 'Warm'],
  ['cool', 'Cool'],
  ['monochrome', 'Monochrome'],
  ['soft-pastel', 'Soft pastel'],
  ['vivid', 'Vivid'],
  ['sepia', 'Sepia'],
  ['noir', 'Noir'],
] as const satisfies readonly (readonly [AvatarColourV2['filter'], string])[];

type SliderKey = Exclude<keyof AvatarColourV2, 'filter'>;

const sliders: readonly { key: SliderKey; label: string; min: number; max: number; description?: string }[] = [
  { key: 'brightness', label: 'Brightness', min: -100, max: 100 },
  { key: 'contrast', label: 'Contrast', min: -100, max: 100 },
  { key: 'gamma', label: 'Gamma', min: 25, max: 250, description: 'Higher values brighten the midtones.' },
  { key: 'shadows', label: 'Shadows', min: -100, max: 100, description: 'Adjust the darkest parts of the avatar.' },
  { key: 'hue', label: 'Hue', min: -180, max: 180 },
  { key: 'saturation', label: 'Saturation', min: -100, max: 100 },
];

function formatValue(key: SliderKey, value: number) {
  if (key === 'gamma') return (value / 100).toFixed(2);
  const signed = value > 0 ? `+${value}` : String(value);
  return key === 'hue' ? `${signed}°` : signed;
}

export function installAvatarColourControlsV2(bridge: AvatarColourBridgeV2, avatarTab: HTMLElement) {
  const panel = document.createElement('details');
  panel.className = 'v2-colour-controls';
  panel.innerHTML = `
    <summary>Colour &amp; lighting</summary>
    <div class="v2-colour-layout">
      <p class="v2-secondary">Adjust the avatar in the live preview. To update your browser source, choose Use in OBS in the Output tab.</p>
      <label class="field">
        <span>Colour filter</span>
        <select>${filters.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select>
      </label>
      <div class="v2-colour-sliders">
        ${sliders.map(({ key, label, min, max, description }) => `
          <div class="v2-colour-slider">
            <label for="v2-colour-${key}"${description ? ` title="${description}"` : ''}>${label}</label>
            <output for="v2-colour-${key}" aria-hidden="true"></output>
            <input id="v2-colour-${key}" type="range" min="${min}" max="${max}" step="1"${description ? ` aria-description="${description}"` : ''}>
          </div>
        `).join('')}
      </div>
      <div class="v2-actions">
        <button class="button mini" type="button">Reset colour &amp; lighting</button>
        <p class="v2-secondary" role="status" hidden></p>
      </div>
    </div>`;
  const gallery = avatarTab.querySelector('.v2-studio');
  if (gallery) gallery.after(panel);
  else avatarTab.prepend(panel);

  const filter = panel.querySelector('select')!;
  const reset = panel.querySelector('button')!;
  const status = panel.querySelector<HTMLElement>('[role="status"]')!;
  const readouts = [...panel.querySelectorAll('output')];
  const controls = [...panel.querySelectorAll('input')].map((input, index) => ({
    input, label: readouts[index], key: sliders[index].key,
  }));

  function sync() {
    const colour = bridge.getAvatarColour();
    filter.value = colour.filter;
    for (const { input, label, key } of controls) {
      const value = colour[key];
      const text = formatValue(key, value);
      if (input.valueAsNumber !== value) input.valueAsNumber = value;
      input.setAttribute('aria-valuetext', text);
      label.value = text;
    }
    reset.disabled = colour.filter === defaultAvatarColourV2.filter
      && controls.every(({ key }) => colour[key] === defaultAvatarColourV2[key]);
  }

  function apply(value: AvatarColourV2) {
    const saved = bridge.setAvatarColour(value);
    status.hidden = saved;
    status.textContent = saved ? '' : 'Changes apply for this session. Browser storage is unavailable.';
    sync();
  }

  filter.addEventListener('change', () => {
    const selected = filters.find(([value]) => value === filter.value);
    if (selected) apply({ ...bridge.getAvatarColour(), filter: selected[0] });
  });
  for (const { input, key } of controls) {
    input.addEventListener('input', () => {
      apply({ ...bridge.getAvatarColour(), [key]: input.valueAsNumber });
    });
  }
  reset.addEventListener('click', () => apply({ ...defaultAvatarColourV2 }));
  panel.addEventListener('toggle', () => { if (panel.open) sync(); });
  sync();
}
