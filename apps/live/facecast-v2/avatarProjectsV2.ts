import type { AppearanceDesignV2 } from './appearancePresetsV2.js';
import type { AppearanceStudioBridgeV2 } from './appearanceStudioV2.js';
import { styleRegistryV2, type StyleId } from './styleRegistryV2.js';

type NamedDesign = { id: string; name: string };
type StoredDesign = { id: string; design: AppearanceDesignV2 };
type OpenDesign = (style?: StyleId, design?: AppearanceDesignV2, id?: string) => void;

export interface AvatarProjectBridge extends AppearanceStudioBridgeV2 {
  getStudioDesigns(): StoredDesign[];
  getStudioDesignId(): string | null;
  getLegacyStudioChoices(): { presets: NamedDesign[]; saved: NamedDesign[] };
  getLegacyStudioPreset(id: string, style: StyleId): AppearanceDesignV2 | null;
  decodeStudioProject(data: unknown, style: StyleId): AppearanceDesignV2 | null;
}

function workspaceDialog(name: string, title: string, content: string) {
  const dialog = document.createElement('dialog');
  dialog.className = `v2-project-dialog v2-project-${name}`;
  dialog.setAttribute('aria-labelledby', `v2-project-${name}-title`);
  dialog.innerHTML = `
    <header class="creator-heading">
      <h2 id="v2-project-${name}-title">${title}</h2>
      <button type="button" class="button close-dialog" data-close aria-label="Close ${title.toLowerCase()}">&times;</button>
    </header>${content}`;
  dialog.querySelector('[data-close]')!.addEventListener('click', () => dialog.close());
  document.body.append(dialog);
  return dialog;
}

function downloadDesign(design: AppearanceDesignV2) {
  const bundle = { format: 'mymio.facecast-avatar', version: 3, design };
  const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  const filename = design.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/, '');
  link.download = `${filename || 'facecast'}.facecast.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function installAvatarProjectsV2(bridge: AvatarProjectBridge, openDesign: OpenDesign, getStyle: () => StyleId) {
  const styleName = (id: StyleId) => styleRegistryV2.find(style => style.id === id)?.name ?? id;
  const draftId = () => `design-${crypto.randomUUID()}`;
  const library = workspaceDialog('library', 'My avatars', `
    <div class="v2-project-body">
      <p data-empty class="v2-secondary">Save a design from the avatar designer to find it here.</p>
      <div class="v2-project-saved" data-saved>
        <canvas width="180" height="180" role="img" aria-label="Saved avatar preview"></canvas>
        <div>
          <label class="field"><span>Saved avatar</span><select data-library-select></select></label>
          <div class="v2-actions">
            <button type="button" class="button primary" data-use>Use avatar</button>
            <button type="button" class="button" data-edit>Edit</button>
            <button type="button" class="button" data-export>Export JSON</button>
          </div>
        </div>
      </div>
      <div class="v2-actions">
        <button type="button" class="button" data-import>Import JSON</button>
        <input type="file" data-project-input accept=".json,application/json" aria-label="Import avatar JSON" hidden>
      </div>
      <details class="v2-appearance-details" data-legacy>
        <summary>Open a Facecast V1 design</summary>
        <p class="v2-secondary">Create an editable V2 copy from a V1 preset or saved avatar.</p>
        <div class="v2-actions">
          <label class="field"><span>V1 design</span><select data-legacy-select></select></label>
          <button type="button" class="button" data-open-legacy>Open in designer</button>
        </div>
      </details>
      <p role="status" class="v2-secondary" data-project-status hidden></p>
    </div>`);
  const saved = library.querySelector<HTMLSelectElement>('[data-library-select]')!;
  const legacy = library.querySelector<HTMLSelectElement>('[data-legacy-select]')!;
  const preview = library.querySelector('canvas')!;
  const input = library.querySelector<HTMLInputElement>('[data-project-input]')!;
  const status = library.querySelector<HTMLElement>('[data-project-status]')!;
  const use = library.querySelector<HTMLButtonElement>('[data-use]')!;
  let entries: StoredDesign[] = [];
  let active = false;
  const selectedEntry = () => entries.find(({ id }) => saved.value === id);

  function report(message = '', failed = false) {
    status.hidden = !message;
    status.textContent = message;
    status.classList.toggle('v2-error', failed);
  }

  function previewSaved() {
    const entry = selectedEntry();
    if (entry) bridge.paintStudioAppearance(entry.design, preview);
  }

  function openCopy(design: AppearanceDesignV2) {
    const names = new Set(bridge.getStudioDesigns().map(entry => entry.design.name.toLowerCase()));
    let name = design.name;
    for (let suffix = 2; names.has(name.toLowerCase()); suffix++) {
      const ending = ` (${suffix})`;
      name = design.name.slice(0, 40 - ending.length).trimEnd() + ending;
    }
    library.close();
    openDesign(design.style, { ...design, name }, draftId());
  }

  saved.addEventListener('change', previewSaved);
  library.querySelector('[data-edit]')!.addEventListener('click', () => {
    const entry = selectedEntry();
    if (!entry || active) return;
    library.close();
    openDesign(entry.design.style, entry.design, entry.id);
  });
  library.querySelector('[data-export]')!.addEventListener('click', () => {
    const entry = selectedEntry();
    if (!entry) return;
    downloadDesign(entry.design);
    report('Avatar JSON downloaded.');
  });
  use.addEventListener('click', async () => {
    const entry = selectedEntry();
    if (!entry || active) return;
    active = use.disabled = true;
    report(`Opening ${entry.design.name}…`);
    try {
      await bridge.applyStudioAppearance(entry.design, entry.id);
      library.close();
    } catch (error) {
      report(error instanceof Error ? error.message : 'Mymio could not open this avatar.', true);
    } finally {
      active = use.disabled = false;
    }
  });
  library.querySelector('[data-import]')!.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file || active) return;
    active = use.disabled = true;
    try {
      if (!file.size || file.size > 64 * 1024) throw new Error('Choose a Facecast avatar JSON file under 64 KB.');
      const design = bridge.decodeStudioProject(JSON.parse(await file.text()), getStyle());
      if (!design) throw new Error('Choose a design exported from Facecast V1 or V2.');
      if (library.open) openCopy(design);
    } catch (error) {
      report(error instanceof SyntaxError ? 'Facecast could not read this JSON file.' :
        error instanceof Error ? error.message : 'Facecast could not import this design.', true);
    } finally {
      active = use.disabled = false;
    }
  });
  library.querySelector('[data-open-legacy]')!.addEventListener('click', () => {
    if (active) return;
    const design = bridge.getLegacyStudioPreset(legacy.value, getStyle());
    if (design) openCopy(design);
    else report('Choose a V1 avatar to open.', true);
  });

  const compare = workspaceDialog('compare', 'Compare art styles', `
    <div class="v2-project-body">
      <p class="v2-secondary" data-compare-name></p>
      <div class="v2-style-list v2-compare-grid" role="group" aria-label="Style previews"></div>
    </div>
    <footer class="creator-footer">
      <button type="button" class="button primary" data-compare-edit>Customize selected style</button>
    </footer>`);
  const previews = compare.querySelector('.v2-compare-grid')!;
  let selectedStyle: AppearanceDesignV2 | undefined;
  let chooseStyle: ((style: StyleId) => void) | undefined;
  compare.querySelector('[data-compare-edit]')!.addEventListener('click', () => {
    if (!selectedStyle) return;
    compare.close();
    if (chooseStyle) chooseStyle(selectedStyle.style);
    else openDesign(selectedStyle.style, selectedStyle, draftId());
  });

  return {
    openLibrary() {
      if (active || library.open) return;
      entries = bridge.getStudioDesigns();
      library.querySelector<HTMLElement>('[data-empty]')!.hidden = entries.length > 0;
      library.querySelector<HTMLElement>('[data-saved]')!.hidden = !entries.length;
      saved.replaceChildren(...entries.map(({ id, design }) => new Option(`${design.name} · ${styleName(design.style)}`, id)));
      const id = bridge.getStudioDesignId();
      if (id && entries.some(entry => entry.id === id)) saved.value = id;
      const choices = bridge.getLegacyStudioChoices();
      legacy.replaceChildren();
      for (const [label, list] of [['V1 saved avatars', choices.saved], ['V1 built-in presets', choices.presets]] as const) {
        if (!list.length) continue;
        const group = document.createElement('optgroup');
        group.label = label;
        group.append(...list.map(({ id, name }) => new Option(name, id)));
        legacy.append(group);
      }
      library.querySelector<HTMLDetailsElement>('[data-legacy]')!.open = false;
      report();
      library.showModal();
      previewSaved();
    },

    openComparison(base: AppearanceDesignV2, choose?: (style: StyleId) => void) {
      chooseStyle = choose;
      compare.querySelector('[data-compare-name]')!.textContent = `${base.name} in every art style`;
      selectedStyle = base;
      const cards = styleRegistryV2.map(style => {
        const design = { ...base, style: style.id, art: style.id === base.style ? base.art : undefined };
        const button = document.createElement('button');
        button.className = 'v2-style-choice';
        button.type = 'button';
        button.dataset.style = style.id;
        button.setAttribute('aria-pressed', String(style.id === base.style));
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 180;
        canvas.setAttribute('aria-hidden', 'true');
        const caption = document.createElement('span');
        caption.textContent = style.name;
        button.append(canvas, caption);
        button.addEventListener('click', () => {
          selectedStyle = design;
          for (const card of previews.querySelectorAll('button')) card.setAttribute('aria-pressed', String(card === button));
        });
        return { button, canvas, design };
      });
      previews.replaceChildren(...cards.map(({ button }) => button));
      compare.showModal();
      for (const { canvas, design } of cards) bridge.paintStudioAppearance(design, canvas);
    },
  };
}
