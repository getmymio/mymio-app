import { styleRegistryV2, type StyleId } from './styleRegistryV2.js';
import { installAppearanceStudioV2 } from './appearanceStudioV2.js';
import { installAvatarColourControlsV2, type AvatarColourBridgeV2 } from './avatarColourControlsV2.js';
import { installAvatarProjectsV2, type AvatarProjectBridge } from './avatarProjectsV2.js';

interface EyeFit {
  spread: number;
  height: number;
}

interface BundledCharacter {
  id: string;
  name: string;
  style: StyleId;
  description: string;
}

type Gallery = 'styles' | 'characters';
interface GalleryEntry extends BundledCharacter {
  badge: string;
  bestFor: string;
}

interface FacecastBridge extends AvatarProjectBridge, AvatarColourBridgeV2 {
  getDesign(): { name?: string; style?: StyleId };
  getBundledCharacters(): readonly BundledCharacter[];
  getBundledAvatarIds(): readonly string[];
  getBundledAvatarId(): string | null;
  hasBundledAvatarArt(id: string): boolean;
  getBundledEyeFit(): EyeFit;
  saveBundledEyeFit(fit: EyeFit): void;
  getEffectStyle(): StyleId;
  paintBundledAvatarPreview(canvas: HTMLCanvasElement): void;
  useBundledAvatar(id: string): Promise<void>;
}

function control<T extends HTMLElement>(panel: HTMLElement, key: string): T {
  return panel.querySelector<T>('[data-v2="' + key + '"]')!;
}

function installStyles(bridge: FacecastBridge, avatarTab: HTMLElement) {
  const panel = document.createElement('section');
  panel.className = 'v2-studio';
  panel.setAttribute('aria-labelledby', 'v2-studio-title');
  panel.innerHTML = `
    <header class="v2-heading">
      <h2 id="v2-studio-title">Avatar art styles</h2>
      <p data-v2="design" class="v2-secondary"></p>
    </header>
    <div class="v2-gallery-choices" role="group" aria-label="Avatar art gallery">
      <button type="button" class="button mini" data-v2="show-styles" aria-controls="v2-style-tiles">Art styles</button>
      <button type="button" class="button mini" data-v2="show-characters" aria-controls="v2-character-tiles">Characters</button>
      <button type="button" class="button mini" data-v2="projects">My avatars</button>
    </div>
    <label class="v2-gallery-select" data-v2="filter-row" hidden>
      <span>Filter by art style</span>
      <select data-v2="filter" aria-label="Filter characters by art style"><option value="">All art styles</option></select>
    </label>
    <div class="v2-carousel" role="group" aria-label="Selected avatar preview">
      <figure class="v2-portrait" data-v2="portrait">
        <canvas data-v2="builtin-art" width="256" height="256" aria-label="Built-in avatar style preview"></canvas>
        <img data-v2="bundled-preview" width="256" height="256" alt="" hidden>
      </figure>
      <div class="v2-style-detail">
        <span class="v2-badge" data-v2="badge"></span>
        <h3 data-v2="name"></h3>
        <p data-v2="purpose" class="v2-secondary"></p>
        <p data-v2="description" class="v2-description"></p>
        <div class="v2-carousel-buttons">
          <button type="button" class="button mini" data-v2="previous" aria-label="Previous avatar">←</button>
          <span data-v2="position" class="v2-secondary"></span>
          <button type="button" class="button mini" data-v2="next" aria-label="Next avatar">→</button>
        </div>
      </div>
    </div>
    <div class="v2-style-list" id="v2-style-tiles" data-v2="styles" role="group" aria-label="Available art styles"></div>
    <div class="v2-style-list" id="v2-character-tiles" data-v2="characters" role="group" aria-label="Available characters" hidden></div>
    <div class="v2-actions">
      <button type="button" class="button primary" data-v2="bundled">Use bundled avatar</button>
      <button type="button" class="button" data-v2="design-avatar">Design an avatar</button>
      <button type="button" class="button mini" data-v2="compare">Compare styles</button>
      <button type="button" class="button mini" data-v2="edit-design" hidden>Edit your design</button>
      <label class="v2-gallery-select" data-v2="saved-row" hidden>
        <span>Saved designs</span>
        <select data-v2="saved" aria-label="Saved designs"></select>
      </label>
      <div class="v2-related-avatars" data-v2="related-avatars" role="group" aria-label="Matching avatars" hidden></div>
      <p data-v2="status" class="v2-secondary" role="status" hidden></p>
    </div>
    <section class="v2-eye-fit" data-v2="eye-fit" aria-labelledby="v2-eye-fit-title" hidden>
      <div class="v2-heading">
        <h3 id="v2-eye-fit-title">Eye position</h3>
        <button type="button" class="button mini" data-v2="reset-eyes">Reset eye position</button>
      </div>
      <div class="v2-eye-fit-sliders">
        <label class="field">
          <span class="split"><span>Eye spread</span><output data-v2="spread-value" aria-hidden="true"></output></span>
          <input data-v2="eye-spread" type="range" min="-10" max="10" step="1" value="0" aria-label="Eye spread">
        </label>
        <label class="field">
          <span class="split"><span>Eye height</span><output data-v2="height-value" aria-hidden="true"></output></span>
          <input data-v2="eye-height" type="range" min="-3" max="3" step="1" value="0" aria-label="Eye height">
        </label>
      </div>
      <p class="v2-secondary">Adjust the live preview, then choose <strong>Use in OBS</strong> to publish the new position.</p>
    </section>`;
  avatarTab.prepend(panel);
  const appearance = installAppearanceStudioV2(bridge, (design, choose) => projects.openComparison(design, choose));

  const styleList = control<HTMLDivElement>(panel, 'styles');
  const characterList = control<HTMLDivElement>(panel, 'characters');
  const showStyles = control<HTMLButtonElement>(panel, 'show-styles');
  const showCharacters = control<HTMLButtonElement>(panel, 'show-characters');
  const filter = control<HTMLSelectElement>(panel, 'filter');
  const savedDesigns = control<HTMLSelectElement>(panel, 'saved');
  const portrait = control<HTMLElement>(panel, 'portrait');
  const preview = control<HTMLCanvasElement>(panel, 'builtin-art');
  const bundledPreview = control<HTMLImageElement>(panel, 'bundled-preview');
  const bundledButton = control<HTMLButtonElement>(panel, 'bundled');
  const designButton = control<HTMLButtonElement>(panel, 'design-avatar');
  const compareButton = control<HTMLButtonElement>(panel, 'compare');
  const editDesign = control<HTMLButtonElement>(panel, 'edit-design');
  const relatedAvatars = control<HTMLDivElement>(panel, 'related-avatars');
  const status = control<HTMLParagraphElement>(panel, 'status');
  const eyeFit = control<HTMLElement>(panel, 'eye-fit');
  const eyeSpread = control<HTMLInputElement>(panel, 'eye-spread');
  const eyeHeight = control<HTMLInputElement>(panel, 'eye-height');
  const eyeReset = control<HTMLButtonElement>(panel, 'reset-eyes');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let previewAnimation: Animation | undefined;
  let paintedFit = '';
  const bundledIds = new Set(bridge.getBundledAvatarIds());
  const bundledCharacters = bridge.getBundledCharacters().filter(character => bundledIds.has(character.id))
    .map(character => ({
      ...character,
      badge: character.name,
      bestFor: styleRegistryV2.find(style => style.id === character.style)?.name ?? '',
    }));
  const entries: Record<Gallery, readonly GalleryEntry[]> = {
    styles: styleRegistryV2.flatMap(style => {
      const lead = bundledIds.has(style.id) ? style.id : bundledCharacters.find(character => character.style === style.id)?.id;
      return lead ? [{ ...style, id: lead, style: style.id }] : [];
    }),
    characters: bundledCharacters,
  };
  const characterStyles = new Set(bundledCharacters.map(character => character.style));
  for (const style of styleRegistryV2) {
    if (characterStyles.has(style.id)) filter.add(new Option(style.name, style.id));
  }
  const currentRig = bridge.getBundledAvatarId();
  const currentCharacter = entries.characters.findIndex(character => character.id === currentRig);
  const styleId = entries.characters[currentCharacter]?.style ?? currentRig ?? bridge.getDesign().style ?? bridge.getEffectStyle();
  const currentStyle = entries.styles.findIndex(style => style.style === styleId);
  let gallery: Gallery = currentCharacter >= 0 ? 'characters' : 'styles';
  const selected: Record<Gallery, number> = { styles: Math.max(0, currentStyle), characters: Math.max(0, currentCharacter) };
  const projects = installAvatarProjectsV2(bridge, appearance.open, () => entries[gallery][selected[gallery]].style);
  let applying = false;

  function visiblePositions(view: Gallery): number[] {
    return entries[view].flatMap((entry, index) =>
      view === 'styles' || !filter.value || entry.style === filter.value ? [index] : []);
  }

  function makeTiles(list: HTMLElement, choices: readonly GalleryEntry[]) {
    return choices.map((choice, index) => {
      const button = document.createElement('button');
      button.className = 'v2-style-choice';
      button.type = 'button';
      button.dataset.style = choice.style;
      button.setAttribute('aria-label', choice.name);
      const thumbnail = document.createElement('img');
      thumbnail.width = thumbnail.height = 80;
      thumbnail.alt = '';
      thumbnail.loading = 'lazy';
      thumbnail.decoding = 'async';
      thumbnail.src = `./art/avatars/${choice.id}/preview.webp`;
      const caption = document.createElement('span');
      caption.textContent = choice.badge;
      button.append(thumbnail, caption);
      button.addEventListener('click', () => select(index));
      list.append(button);
      return button;
    });
  }
  const tiles = { styles: makeTiles(styleList, entries.styles), characters: makeTiles(characterList, entries.characters) };

  function say(message: string, failed = false) {
    status.hidden = !message;
    status.textContent = message;
    status.classList.toggle('v2-error', failed);
  }

  function showFitValue(input: HTMLInputElement, key: string, value: number, positive: string, negative: string) {
    const label = value === 0 ? 'Default' : `${Math.abs(value)}% ${value > 0 ? positive : negative}`;
    input.value = String(value);
    input.setAttribute('aria-valuetext', label);
    control(panel, key + '-value').textContent = label;
  }

  function renderRelatedAvatars(style: StyleId) {
    const view = gallery === 'styles' ? 'characters' : 'styles';
    const key = view + ':' + style;
    if (relatedAvatars.dataset.selection === key) return;

    const buttons = entries[view].flatMap((entry, index) => {
      if (entry.style !== style) return [];
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button mini';
      button.textContent = 'Preview ' + entry.name;
      button.addEventListener('click', () => {
        if (view === 'characters' && filter.value && filter.value !== entry.style) filter.value = entry.style;
        selected[view] = index;
        showGallery(view);
        tiles[view][index].focus();
      });
      return [button];
    });
    relatedAvatars.replaceChildren(...buttons);
    relatedAvatars.hidden = buttons.length === 0;
    relatedAvatars.dataset.selection = key;
  }

  function render() {
    const choice = entries[gallery][selected[gallery]];
    const design = bridge.getDesign();
    const rig = choice.id;
    const isEditingRig = rig === bridge.getBundledAvatarId();
    const hasLiveRig = isEditingRig && bridge.hasBundledAvatarArt(rig);
    const fit = bridge.getBundledEyeFit();
    const positions = visiblePositions(gallery);
    const saved = bridge.getStudioDesigns();
    control(panel, 'design').textContent = design.name ?? '';
    showStyles.setAttribute('aria-pressed', String(gallery === 'styles'));
    showCharacters.setAttribute('aria-pressed', String(gallery === 'characters'));
    styleList.hidden = gallery !== 'styles';
    characterList.hidden = gallery !== 'characters';
    control(panel, 'filter-row').hidden = gallery !== 'characters';
    control(panel, 'badge').textContent = isEditingRig ? 'Selected' : 'Preview';
    control(panel, 'name').textContent = choice.name;
    control(panel, 'purpose').textContent = choice.bestFor;
    control(panel, 'description').textContent = choice.description;
    control(panel, 'position').textContent = (positions.indexOf(selected[gallery]) + 1) + ' / ' + positions.length;
    portrait.dataset.style = choice.style;
    preview.hidden = !hasLiveRig;
    bundledPreview.hidden = hasLiveRig;
    bundledButton.disabled = applying || isEditingRig;
    bundledButton.textContent = isEditingRig ? 'Included avatar selected' : 'Use bundled avatar';
    const hasCustomDesign = Boolean(design.style && bridge.getStudioAppearance());
    compareButton.hidden = !hasCustomDesign;
    editDesign.hidden = !hasCustomDesign;
    control(panel, 'saved-row').hidden = saved.length < 2;
    savedDesigns.replaceChildren(new Option('Choose a design', ''), ...saved.map(({ id, design: entry }) => {
      const label = styleRegistryV2.find(style => style.id === entry.style)?.badge ?? entry.style;
      return new Option(entry.name + ' · ' + label, id);
    }));
    savedDesigns.value = design.style ? bridge.getStudioDesignId() ?? '' : '';
    savedDesigns.disabled = applying;
    renderRelatedAvatars(choice.style);
    eyeFit.hidden = !isEditingRig;
    if (isEditingRig) {
      showFitValue(eyeSpread, 'spread', fit.spread, 'wider', 'narrower');
      showFitValue(eyeHeight, 'height', fit.height, 'higher', 'lower');
      eyeReset.disabled = !fit.spread && !fit.height;
    }
    preview.setAttribute('aria-label', choice.name + ' fitted avatar preview');
    if (!hasLiveRig) {
      const src = `./art/avatars/${rig}/preview.webp`;
      if (bundledPreview.getAttribute('src') !== src) bundledPreview.src = src;
      bundledPreview.alt = choice.name + ' bundled avatar';
    } else {
      const key = `${rig}:${fit.spread}:${fit.height}`;
      if (key !== paintedFit) {
        bridge.paintBundledAvatarPreview(preview);
        paintedFit = key;
      }
    }
    for (const [index, tile] of tiles[gallery].entries()) {
      tile.hidden = !positions.includes(index);
      tile.setAttribute('aria-pressed', String(index === selected[gallery]));
      tile.tabIndex = index === selected[gallery] ? 0 : -1;
    }
  }

  function select(index: number) {
    if (index === selected[gallery]) return;
    selected[gallery] = index;
    if (!applying) say('');
    render();
    if (!motion.matches) {
      previewAnimation?.cancel();
      const image = preview.hidden ? bundledPreview : preview;
      previewAnimation = image.animate([{ opacity: 0.72 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
    }
  }

  function showGallery(view: Gallery) {
    gallery = view;
    const positions = visiblePositions(view);
    if (!positions.includes(selected[view])) selected[view] = positions[0];
    if (!applying) say('');
    render();
  }
  showStyles.addEventListener('click', () => showGallery('styles'));
  showCharacters.addEventListener('click', () => showGallery('characters'));
  control(panel, 'projects').addEventListener('click', projects.openLibrary);
  compareButton.addEventListener('click', () => {
    const draft = bridge.getStudioAppearance();
    if (draft) projects.openComparison(draft);
  });
  filter.addEventListener('change', () => {
    characterList.scrollTop = 0;
    showGallery('characters');
  });
  designButton.addEventListener('click', () => {
    const choice = entries[gallery][selected[gallery]];
    const id = `custom-${choice.style.toLowerCase()}`;
    const saved = bridge.getStudioDesigns().find(entry => entry.id === id);
    appearance.open(choice.style, saved?.design, id);
  });
  editDesign.addEventListener('click', () => {
    const draft = bridge.getStudioAppearance();
    if (draft) appearance.open(draft.style, draft, bridge.getStudioDesignId() ?? undefined);
  });
  function step(offset: number) {
    const positions = visiblePositions(gallery);
    const index = positions.indexOf(selected[gallery]);
    select(positions[(index + offset + positions.length) % positions.length]);
  }
  control(panel, 'previous').addEventListener('click', () => step(-1));
  control(panel, 'next').addEventListener('click', () => step(1));
  function moveSelection(event: KeyboardEvent) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const positions = visiblePositions(gallery);
    if (event.key === 'Home' || event.key === 'End') select(positions[event.key === 'Home' ? 0 : positions.length - 1]);
    else step(event.key === 'ArrowLeft' ? -1 : 1);
    tiles[gallery][selected[gallery]].focus();
  }
  styleList.addEventListener('keydown', moveSelection);
  characterList.addEventListener('keydown', moveSelection);

  async function apply(name: string, selectAvatar: () => Promise<void>) {
    if (applying) return;
    applying = bundledButton.disabled = savedDesigns.disabled = true;
    say('Opening ' + name + '…');
    try {
      await selectAvatar();
      say(name + ' selected.');
    } catch (error) {
      say(error instanceof Error ? error.message : 'Mymio could not save the style for OBS.', true);
    } finally {
      applying = false;
      render();
    }
  }
  bundledButton.addEventListener('click', () => {
    const choice = entries[gallery][selected[gallery]];
    void apply(choice.name + ' avatar', () => bridge.useBundledAvatar(choice.id));
  });
  savedDesigns.addEventListener('change', () => {
    const entry = bridge.getStudioDesigns().find(({ id }) => id === savedDesigns.value);
    if (!entry) return;
    const styleIndex = entries.styles.findIndex(style => style.style === entry.design.style);
    if (styleIndex >= 0) {
      selected.styles = styleIndex;
      showGallery('styles');
    }
    void apply(entry.design.name, () => bridge.applyStudioAppearance(entry.design, entry.id));
  });
  function changeEyeFit(fit: EyeFit) {
    bridge.saveBundledEyeFit(fit);
    render();
  }
  const updateEyes = () => changeEyeFit({ spread: eyeSpread.valueAsNumber, height: eyeHeight.valueAsNumber });
  eyeSpread.addEventListener('input', updateEyes);
  eyeHeight.addEventListener('input', updateEyes);
  eyeReset.addEventListener('click', () => changeEyeFit({ spread: 0, height: 0 }));

  window.addEventListener('facecast-v2-avatar-selected', render);
  window.addEventListener('facecast-v2-rig-ready', render);
  window.addEventListener('facecast-v2-colour', () => {
    paintedFit = '';
    render();
  });
  render();
  installAvatarColourControlsV2(bridge, avatarTab);
}

const bridge = (window as Window & { MymioFacecastV2?: FacecastBridge }).MymioFacecastV2;
const avatarTab = document.getElementById('avatar');
if (document.documentElement.dataset.facecastVersion === '2' && avatarTab && bridge
  && !new URLSearchParams(location.search).has('view')) installStyles(bridge, avatarTab);
