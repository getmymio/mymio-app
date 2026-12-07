import {effectStyleRegistryV2, isEffectStyleId} from './effectStyleRegistryV2.js';
import {styleRegistryV2, type StyleId} from './styleRegistryV2.js';

type EffectStyleBridge = {
  getEffectStyle(): StyleId;
  setEffectStyle(style: StyleId): Promise<void>;
};

export function installEffectPackV2(bridge: EffectStyleBridge) {
  const tools = document.getElementById('interactions');
  if (!tools || new URLSearchParams(location.search).has('view')) return;

  const panel = document.createElement('section');
  panel.className = 'v2-effect-pack';
  panel.setAttribute('aria-labelledby', 'v2-effect-title');
  panel.innerHTML = `
    <h2 id="v2-effect-title">Effects appearance</h2>
    <label class="field"><span>Effect art style</span><select aria-describedby="v2-effect-help"></select></label>
    <div class="v2-effect-palette" aria-hidden="true"></div>
    <p class="tip" id="v2-effect-help">Use <strong>Play preview</strong> to see your choice. Your V2 OBS sources follow the same style.</p>
    <p class="tip" role="status" hidden></p>`;
  const previewActions = tools.querySelector('#interaction-demo')?.parentElement;
  if (previewActions) previewActions.before(panel);
  else tools.prepend(panel);

  const styleInput = panel.querySelector('select')!;
  const palette = panel.querySelector('.v2-effect-palette')!;
  const status = panel.querySelector<HTMLElement>('[role="status"]')!;
  for (const style of styleRegistryV2) styleInput.add(new Option(style.name, style.id));
  const swatches = effectStyleRegistryV2[bridge.getEffectStyle()].palette.map(() => document.createElement('span'));
  palette.append(...swatches);

  function syncStyle() {
    const style = bridge.getEffectStyle();
    styleInput.value = style;
    effectStyleRegistryV2[style].palette.forEach((color, index) => {
      swatches[index].style.backgroundColor = color;
    });
  }

  styleInput.addEventListener('change', async () => {
    const style = styleInput.value;
    if (!isEffectStyleId(style)) return;
    styleInput.disabled = true;
    status.hidden = false;
    status.classList.remove('v2-error');
    status.textContent = 'Applying style…';
    try {
      await bridge.setEffectStyle(style);
      status.hidden = true;
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Could not save the effect style for OBS.';
      status.classList.add('v2-error');
    } finally {
      styleInput.disabled = false;
      syncStyle();
    }
  });
  window.addEventListener('facecast-v2-effect-style', syncStyle);
  syncStyle();
}
