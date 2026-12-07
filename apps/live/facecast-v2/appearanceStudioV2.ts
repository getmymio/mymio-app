import { appearancePresetsV2, type AppearanceBody, type AppearanceDesignV2 } from './appearancePresetsV2.js';
import { styleRegistryV2, type StyleId } from './styleRegistryV2.js';

interface AppearanceOption {
  id: string;
  label: string;
}

interface OutfitPalette {
  label: string;
  outfit: string;
  trim: string;
}

export interface AppearanceStyleOptions {
  finishes: readonly (AppearanceOption & { description: string })[];
  details: readonly AppearanceOption[];
  lighting: readonly AppearanceOption[];
  patterns: readonly AppearanceOption[];
  palettes: readonly OutfitPalette[];
  accentLabel: string;
}

export interface AppearanceStudioBridgeV2 {
  getStudioAppearance(): AppearanceDesignV2 | null;
  getAppearanceStyleOptions(style: StyleId): AppearanceStyleOptions;
  getStudioPartOptions(key: string): readonly string[];
  paintStudioAppearance(design: AppearanceDesignV2, target: HTMLCanvasElement, pose?: StudioFitPose): void;
  applyStudioAppearance(design: AppearanceDesignV2, designId?: string): Promise<void>;
}

type StudioFitPose = Partial<{ turn: number; nod: number; lean: number }>;
const neckPreviewPoses: Record<string, StudioFitPose> = {
  center: {}, left: { turn: -.72, nod: .35, lean: -.24 }, right: { turn: .72, nod: .35, lean: .24 },
  up: { nod: -.83 }, down: { nod: .83 },
};

const skinTones = [
  ['Very fair', '#f8e4d6'], ['Fair', '#efd1bd'], ['Light', '#e6b89c'],
  ['Light olive', '#d7b28d'], ['Golden', '#c99269'], ['Medium', '#aa7453'],
  ['Bronze', '#976044'], ['Deep warm', '#76452f'], ['Deep cool', '#573b36'],
  ['Very deep', '#38251f'],
] as const;

type Choice = readonly [value: string, label: string];
type Options = { key: string; label: string; fallback: string; choices?: readonly Choice[] };

const bodyChoices = [
  ['female', 'Woman'], ['male', 'Man'], ['androgynous', 'Androgynous'],
  ['broad', 'Broad'], ['petite', 'Petite'], ['spectral', 'Spectral'],
] as const satisfies readonly (readonly [AppearanceBody, string])[];

type FitKey = 'eyeY' | 'browY' | 'noseY' | 'mouthY' | 'earY' | 'neckLength' | 'neckWidth';
const fitLabels: Record<FitKey, string> = {
  eyeY: 'Eye position', browY: 'Eyebrow position', noseY: 'Nose position', mouthY: 'Mouth position',
  earY: 'Ear position', neckLength: 'Neck length', neckWidth: 'Neck width',
};

const hair: Options = {
  key: 'hair', label: 'Hair style', fallback: 'swept', choices: [
    ['short', 'Short'], ['swept', 'Swept'], ['bob', 'Bob'], ['waves', 'Wavy'], ['curls', 'Curly'],
    ['coils', 'Tight coils'], ['braids', 'Braided'], ['locs', 'Locs'], ['long', 'Long'], ['messy', 'Tousled'], ['shaved-sides', 'Shaved sides'],
    ['mohawk', 'Mohawk'], ['receding', 'Receding'], ['bald', 'Bald'], ['tendrils', 'Tendrils'],
    ['mane', 'Mane'], ['crest', 'Crest'], ['quills', 'Quills'], ['fur-ruff', 'Fur ruff'],
    ['feather-tufts', 'Feather tufts'], ['wool', 'Wool'],
  ],
};
const clothing: Options = {
  key: 'clothes', label: 'Clothing style', fallback: 'hoodie', choices: [
    ['tee', 'T-shirt'], ['suit', 'Suit'], ['hoodie', 'Hoodie'], ['jacket', 'Jacket'], ['track-jacket', 'Track jacket'],
    ['robes', 'Robes'], ['armor', 'Armour'], ['tunic', 'Tunic'], ['collar', 'Collar'],
    ['coat', 'Coat'], ['fur-trimmed-coat', 'Fur-trimmed coat'], ['patchwork-coat', 'Patchwork coat'],
  ],
};

const features: readonly Options[] = [
  { key: 'head', label: 'Face shape', fallback: 'oval', choices: [
    ['oval', 'Oval'], ['round', 'Round'], ['square', 'Square'], ['angular', 'Angular'],
    ['heart', 'Heart'], ['long', 'Long'],
    ['peanut', 'Peanut'], ['draconic', 'Dragon'], ['orc', 'Orc'], ['troll', 'Troll'], ['skull', 'Skull'],
    ['feline', 'Cat'], ['canine', 'Dog'], ['ursine', 'Bear'], ['rodent', 'Rodent'], ['hare', 'Hare'],
    ['avian', 'Bird'], ['amphibian', 'Amphibian'], ['aquatic', 'Aquatic'], ['bovine', 'Bovine'],
  ] },
  { key: 'eye', label: 'Eye shape', fallback: 'almond', choices: [
    ['almond', 'Almond'], ['round', 'Round'], ['hooded', 'Hooded'], ['monolid', 'Monolid'], ['sleepy', 'Soft-lidded'], ['sharp', 'Angular'],
    ['star', 'Star'], ['pixel', 'Pixel'], ['slit', 'Slit pupils'], ['nocturnal', 'Nocturnal'],
    ['horizontal', 'Horizontal pupils'], ['compound', 'Compound'], ['bleary', 'Bleary'], ['cyclops', 'Single eye'],
  ] },
  { key: 'brow', label: 'Eyebrows', fallback: 'soft', choices: [
    ['straight', 'Straight'], ['soft', 'Soft'], ['arched', 'Arched'], ['thick', 'Full'],
    ['sharp', 'Angular'], ['wispy', 'Fine'], ['tufted', 'Tufted'], ['jeweled', 'Jewelled'], ['none', 'None'],
  ] },
  { key: 'nose', label: 'Nose shape', fallback: 'straight', choices: [
    ['straight', 'Straight'], ['button', 'Button'], ['aquiline', 'Curved bridge'],
    ['broad', 'Broad'], ['snub', 'Upturned'],
    ['muzzle', 'Rounded muzzle'], ['beak', 'Beak'], ['canine', 'Dog nose'], ['feline', 'Cat nose'],
    ['rodent', 'Rodent nose'], ['snout', 'Snout'], ['nostrils', 'Nostrils'], ['bovine', 'Bovine nose'],
    ['skull', 'Skull'], ['none', 'None'],
  ] },
  { key: 'lip', label: 'Lip shape', fallback: 'natural', choices: [
    ['natural', 'Natural'], ['full', 'Full'], ['bow', 'Cupid’s bow'], ['pout', 'Rounded'], ['smile', 'Soft smile'],
    ['pixel', 'Pixel'], ['fangs', 'Fangs'],
    ['muzzle', 'Muzzle'], ['beak', 'Beak'], ['hooked-beak', 'Hooked beak'], ['pointed-beak', 'Pointed beak'],
    ['buckteeth', 'Buck teeth'], ['tusks', 'Tusks'], ['orc-tusks', 'Orc tusks'], ['troll-tusks', 'Troll tusks'],
    ['bovine', 'Bovine'], ['skull', 'Skull'],
  ] },
  { key: 'cheekShape', label: 'Cheek shape', fallback: 'balanced', choices: [
    ['balanced', 'Balanced'], ['soft', 'Soft'], ['high', 'High'], ['sculpted', 'Sculpted'], ['angular', 'Angular'],
  ] },
  { key: 'cheek', label: 'Cheek detail', fallback: 'plain', choices: [
    ['plain', 'Plain'], ['freckles', 'Freckles'], ['blush', 'Blush'], ['dimple', 'Dimples'], ['hollow', 'Hollow'],
    ['stripes', 'Stripes'], ['scales', 'Scales'], ['runes', 'Runes'],
  ] },
  { key: 'ear', label: 'Ears', fallback: 'human', choices: [
    ['human', 'Rounded'], ['small', 'Small'], ['pointed', 'Pointed'],
    ['floppy', 'Floppy'], ['cat', 'Cat'], ['fox', 'Fox'], ['rabbit', 'Rabbit'],
    ['bear', 'Bear'], ['otter', 'Otter'], ['fin', 'Finned'], ['bat', 'Bat'],
    ['bovine', 'Bovine'], ['owl', 'Owl'], ['axolotl', 'Axolotl'], ['round', 'Round animal ears'],
    ['long', 'Long'], ['mechanical', 'Mechanical'], ['none', 'None'],
  ] },
  { key: 'beard', label: 'Facial hair', fallback: 'none', choices: [
    ['none', 'None'], ['stubble', 'Stubble'], ['full', 'Full beard'], ['boxed', 'Boxed beard'],
    ['goatee', 'Goatee'], ['moustache', 'Moustache'], ['braided', 'Braided beard'],
    ['whiskers', 'Whiskers'], ['mane', 'Mane'], ['feather-ruff', 'Feather ruff'], ['chin-tuft', 'Chin tuft'],
  ] },
  { key: 'face', label: 'Fantasy traits', fallback: 'human', choices: [
    ['human', 'Human'], ['elven', 'Elf'], ['fae', 'Fae'], ['orc', 'Orc'], ['troll', 'Troll'],
    ['gnome', 'Gnome'], ['infernal', 'Infernal'], ['undead', 'Undead'], ['spirit', 'Spirit'], ['skull', 'Skull'],
    ['robotic', 'Robot'], ['feline', 'Feline'], ['canine', 'Canine'], ['ursine', 'Bear-like'],
    ['rodent', 'Rodent'], ['mustelid', 'Otter-like'], ['avian', 'Bird-like'], ['reptilian', 'Reptilian'],
    ['amphibian', 'Amphibian'], ['aquatic', 'Aquatic'], ['bovine', 'Bovine'],
  ] },
];

const anatomy: readonly Options[] = [
  { key: 'coat', label: 'Coat texture', fallback: 'smooth', choices: [
    ['smooth', 'Smooth'], ['short-fur', 'Short fur'], ['shaggy', 'Shaggy fur'],
    ['plush', 'Plush'], ['feathers', 'Feathers'], ['scales', 'Scales'], ['shell', 'Shell'],
  ] },
  { key: 'muzzle', label: 'Muzzle shape', fallback: 'none', choices: [
    ['none', 'None'], ['rounded', 'Rounded'], ['canine', 'Dog'], ['feline', 'Cat'], ['bear', 'Bear'],
    ['rodent', 'Rodent'], ['broad', 'Broad'], ['elongated', 'Elongated'], ['bovine', 'Bovine'],
  ] },
  { key: 'markings', label: 'Coat markings', fallback: 'none', choices: [
    ['none', 'None'], ['tabby', 'Tabby'], ['tiger', 'Tiger'], ['panda', 'Panda'], ['raccoon', 'Raccoon'],
    ['red-panda', 'Red panda'], ['tuxedo', 'Tuxedo'], ['speckles', 'Speckles'], ['rings', 'Rings'],
    ['brindle', 'Brindle'], ['harlequin', 'Harlequin'], ['countershade', 'Two-tone'], ['otter', 'Otter'], ['deer', 'Deer'],
  ] },
  { key: 'tail', label: 'Tail', fallback: 'none', choices: [
    ['canine', 'Dog tail'], ['cat', 'Cat tail'], ['ringed', 'Ringed tail'], ['bob', 'Bobtail'], ['bovine', 'Bovine tail'],
  ] },
  { key: 'wings', label: 'Wings or fins', fallback: 'none', choices: [
    ['bird', 'Bird wings'], ['bat', 'Bat wings'], ['fins', 'Fins'], ['flippers', 'Flippers'],
  ] },
  { key: 'paws', label: 'Paws and feet', fallback: 'none', choices: [
    ['feline', 'Cat paws'], ['canine', 'Dog paws'], ['rabbit', 'Rabbit paws'], ['webbed', 'Webbed feet'],
  ] },
];

function partField({ key, label, fallback, choices = [] }: Options) {
  const options = choices.map(([value, name]) => `<option value="${value}">${name}</option>`).join('');
  return `<label class="field"><span>${label}</span><select data-part="${key}" data-fallback="${fallback}">${options}</select></label>`;
}

function fitField(key: FitKey) {
  const label = fitLabels[key];
  return `<label class="field v2-art-range">
    <span>${label}</span><output class="v2-art-value" aria-hidden="true"></output>
    <input type="range" min="-100" max="100" value="0" data-fit-part="${key}" aria-label="${label}">
  </label>`;
}

function partOptionLabel(value: string) {
  return value[0].toUpperCase() + value.slice(1).replaceAll('-', ' ');
}

function starter(style: StyleId, body: AppearanceBody = 'female'): AppearanceDesignV2 {
  const base = body === 'male' || body === 'broad' ? 'male' : 'female';
  const preset = structuredClone(appearancePresetsV2[style][base]);
  preset.parts.body = body;
  return { style, ...preset };
}

export function installAppearanceStudioV2(
  bridge: AppearanceStudioBridgeV2,
  compareStyles: (design: AppearanceDesignV2, choose: (style: StyleId) => void) => void,
) {
  const dialog = document.createElement('dialog');
  dialog.className = 'v2-appearance';
  dialog.setAttribute('aria-labelledby', 'v2-appearance-title');
  dialog.innerHTML = `
    <header class="creator-heading">
      <h2 id="v2-appearance-title">Design an avatar</h2>
      <button type="button" class="button close-dialog" data-close aria-label="Close avatar designer">&times;</button>
    </header>
    <form>
      <div class="v2-appearance-grid">
        <section class="v2-appearance-preview" aria-label="Design preview">
          <canvas width="420" height="360" aria-label="Live avatar preview"></canvas>
        </section>
        <div class="v2-appearance-fields">
          <label class="field"><span>Art style</span><select data-style autofocus></select></label>
          <div class="v2-actions"><button type="button" class="button mini" data-compare-styles>Compare styles</button></div>
          <fieldset class="v2-appearance-bodies">
            <legend>Starting body</legend>
            ${bodyChoices.map(([value, label]) => `<label><input type="radio" name="body" value="${value}"> ${label}</label>`).join('')}
          </fieldset>
          <fieldset>
            <legend>Skin tone</legend>
            <div class="v2-tone-swatches" aria-label="Skin tone presets" role="group"></div>
            <label class="field v2-appearance-color"><span>Custom skin tone</span><input type="color" data-color="primary"></label>
          </fieldset>
          <div class="v2-appearance-parts">
            ${partField(hair)}
            <label class="field"><span>Hair color</span><input type="color" data-color="hair"></label>
          </div>
          <details class="v2-appearance-details" data-art-panel>
            <summary>Style details</summary>
            <div class="v2-appearance-parts">
              <label class="field"><span>Artwork finish</span><select data-art-finish aria-describedby="v2-finish-description"></select></label>
              <label class="field"><span>Drawn detail</span><select data-art-detail></select></label>
              <p id="v2-finish-description" class="v2-finish-description" data-finish-description></p>
              <label class="field v2-art-lighting"><span>Lighting</span><select data-art-lighting></select></label>
              <label class="field v2-art-range">
                <span>Outline thickness</span><span class="v2-art-value" data-outline-value aria-hidden="true"></span>
                <input type="range" min="0" max="100" value="50" data-art-outline>
              </label>
              <label class="field v2-art-range">
                <span data-accent-label></span><span class="v2-art-value" data-intensity-value aria-hidden="true"></span>
                <input type="range" min="0" max="100" value="50" data-art-intensity>
              </label>
              ${partField(clothing)}
              <label class="field"><span>Outfit pattern</span><select data-art-pattern></select></label>
              <fieldset class="v2-outfit-palettes">
                <legend>Outfit palettes</legend>
                <div data-outfit-palettes></div>
              </fieldset>
              <label class="field"><span>Outfit color</span><input type="color" data-color="secondary"></label>
              <label class="field"><span>Trim color</span><input type="color" data-color="accent"></label>
            </div>
            <button type="button" class="button mini v2-art-reset" data-reset-art>Reset artwork settings</button>
          </details>
          <details class="v2-appearance-details">
            <summary>Face and hair details</summary>
            <div class="v2-appearance-parts">
              ${features.map(partField).join('')}
              <label class="field"><span>Eye color</span><input type="color" data-color="eyes"></label>
              <label class="field"><span>Cheek and lip color</span><input type="color" data-color="detail"></label>
            </div>
          </details>
          <details class="v2-appearance-details">
            <summary>Face placement</summary>
            <div class="v2-appearance-parts">
              ${fitField('eyeY')}${fitField('browY')}${fitField('noseY')}${fitField('mouthY')}${fitField('earY')}
            </div>
          </details>
          <details class="v2-appearance-details">
            <summary>Accessories</summary>
            <div class="v2-appearance-parts">
              ${partField({ key: 'feature', label: 'First accessory', fallback: 'none' })}
              ${partField({ key: 'feature2', label: 'Second accessory', fallback: 'none' })}
            </div>
          </details>
          <details class="v2-appearance-details">
            <summary>Animal anatomy</summary>
            <div class="v2-appearance-parts">${anatomy.map(partField).join('')}</div>
          </details>
          <details class="v2-appearance-details">
            <summary>Armour and weapons</summary>
            <div class="v2-appearance-parts">
              ${partField({ key: 'classArmor', label: 'Class armour', fallback: 'none' })}
              ${partField({ key: 'weapon', label: 'Weapon', fallback: 'none' })}
              ${partField({ key: 'weaponSide', label: 'Weapon side', fallback: 'right' })}
            </div>
          </details>
          <details class="v2-appearance-details">
            <summary>Companion</summary>
            <div class="v2-appearance-parts">
              ${partField({ key: 'pet', label: 'Companion animal', fallback: 'none' })}
              ${partField({ key: 'petSide', label: 'Companion side', fallback: 'right' })}
            </div>
          </details>
          <details class="v2-appearance-details" data-neck-panel>
            <summary>Neck fit</summary>
            <div class="v2-appearance-parts">
              ${fitField('neckLength')}${fitField('neckWidth')}
              <label class="field"><span>Preview head pose</span>
                <select data-fit-pose>
                  <option value="center">Centered</option>
                  <option value="left">Turn and tilt left</option>
                  <option value="right">Turn and tilt right</option>
                  <option value="up">Look up</option>
                  <option value="down">Look down</option>
                </select>
              </label>
            </div>
          </details>
          <label class="field"><span>Avatar name</span><input type="text" maxlength="40" data-name></label>
        </div>
      </div>
      <footer class="creator-footer">
        <button type="button" class="button mini" data-reset>Reset starting look</button>
        <p class="v2-secondary" role="status" hidden></p>
        <div class="actions">
          <button type="button" class="button" data-close>Cancel</button>
          <button type="submit" class="button primary">Save and use</button>
        </div>
      </footer>
    </form>`;
  document.body.append(dialog);

  const form = dialog.querySelector('form')!;
  const canvas = dialog.querySelector('canvas')!;
  const style = dialog.querySelector<HTMLSelectElement>('[data-style]')!;
  const name = dialog.querySelector<HTMLInputElement>('[data-name]')!;
  const colors = Array.from(dialog.querySelectorAll<HTMLInputElement>('[data-color]'));
  const parts = Array.from(dialog.querySelectorAll<HTMLSelectElement>('[data-part]'));
  const bodies = Array.from(dialog.querySelectorAll<HTMLInputElement>('[name="body"]'));
  const sections = dialog.querySelectorAll<HTMLDetailsElement>('.v2-appearance-details');
  const status = dialog.querySelector<HTMLParagraphElement>('[role="status"]')!;
  const styleDetails = dialog.querySelector<HTMLDetailsElement>('[data-art-panel]')!;
  const neckFit = dialog.querySelector<HTMLDetailsElement>('[data-neck-panel]')!;
  const fitSliders = Array.from(dialog.querySelectorAll<HTMLInputElement>('[data-fit-part]'));
  const fitPose = neckFit.querySelector<HTMLSelectElement>('[data-fit-pose]')!;
  const weaponSide = dialog.querySelector<HTMLSelectElement>('[data-part="weaponSide"]')!;
  const companionSide = dialog.querySelector<HTMLSelectElement>('[data-part="petSide"]')!;
  const artFinish = styleDetails.querySelector<HTMLSelectElement>('[data-art-finish]')!;
  const artDetail = styleDetails.querySelector<HTMLSelectElement>('[data-art-detail]')!;
  const artLighting = styleDetails.querySelector<HTMLSelectElement>('[data-art-lighting]')!;
  const artPattern = styleDetails.querySelector<HTMLSelectElement>('[data-art-pattern]')!;
  const outfitPalettes = styleDetails.querySelector('[data-outfit-palettes]')!;
  const outline = styleDetails.querySelector<HTMLInputElement>('[data-art-outline]')!;
  const intensity = styleDetails.querySelector<HTMLInputElement>('[data-art-intensity]')!;
  const outlineValue = styleDetails.querySelector('[data-outline-value]')!;
  const intensityValue = styleDetails.querySelector('[data-intensity-value]')!;
  const finishDescription = styleDetails.querySelector('[data-finish-description]')!;
  const accentLabel = styleDetails.querySelector('[data-accent-label]')!;
  const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
  const swatches = dialog.querySelector('.v2-tone-swatches')!;
  for (const entry of styleRegistryV2) style.add(new Option(entry.name, entry.id));
  for (const input of parts) {
    const written = new Map(Array.from(input.options, option => [option.value, option.text]));
    const available = bridge.getStudioPartOptions(input.dataset.part!);
    input.replaceChildren(...available.map(value => new Option(written.get(value) ?? partOptionLabel(value), value)));
  }
  const swatchButtons = skinTones.map(([label, value]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'v2-tone-swatch';
    button.style.setProperty('--swatch', value);
    button.setAttribute('aria-label', label);
    button.title = label;
    button.addEventListener('click', () => {
      draft.colors.primary = value;
      customised = true;
      syncControls();
      render();
    });
    swatches.append(button);
    return { button, value };
  });
  let draft = starter(styleRegistryV2[0].id);
  let startingDesign: AppearanceDesignV2 | undefined;
  let designId: string | undefined;
  let outfitPaletteButtons: { button: HTMLButtonElement; palette: OutfitPalette }[] = [];
  const styleDrafts = new Map<StyleId, NonNullable<AppearanceDesignV2['art']>>();
  let customised = false;
  let applying = false;
  let frame: number | undefined;

  function syncSwatches() {
    for (const swatch of swatchButtons) {
      swatch.button.setAttribute('aria-pressed', String(draft.colors.primary === swatch.value));
    }
  }

  function syncOutfitPalettes() {
    for (const { button, palette } of outfitPaletteButtons) {
      const matches = draft.colors.secondary === palette.outfit && draft.colors.accent === palette.trim;
      button.setAttribute('aria-pressed', String(matches));
    }
  }

  function syncArtControls() {
    const options = bridge.getAppearanceStyleOptions(draft.style);
    if (styleDetails.dataset.style !== draft.style) {
      artFinish.replaceChildren(...options.finishes.map(({ label, id }) => new Option(label, id)));
      artDetail.replaceChildren(...options.details.map(({ label, id }) => new Option(label, id)));
      artLighting.replaceChildren(...options.lighting.map(({ label, id }) => new Option(label, id)));
      artPattern.replaceChildren(...options.patterns.map(({ label, id }) => new Option(label, id)));
      outfitPaletteButtons = options.palettes.map(palette => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button mini v2-outfit-palette';
        const swatch = document.createElement('span');
        swatch.style.setProperty('--outfit', palette.outfit);
        swatch.style.setProperty('--trim', palette.trim);
        swatch.setAttribute('aria-hidden', 'true');
        button.append(swatch, palette.label);
        button.addEventListener('click', () => {
          draft.colors.secondary = palette.outfit;
          draft.colors.accent = palette.trim;
          customised = true;
          syncControls();
          render();
        });
        return { button, palette };
      });
      outfitPalettes.replaceChildren(...outfitPaletteButtons.map(({ button }) => button));
      accentLabel.textContent = options.accentLabel;
      styleDetails.dataset.style = draft.style;
    }
    artFinish.value = draft.art?.finish ?? 'default';
    artDetail.value = draft.art?.detail ?? 'default';
    artLighting.value = draft.art?.lighting ?? 'default';
    artPattern.value = draft.art?.pattern ?? 'default';
    syncOutfitPalettes();
    finishDescription.textContent = options.finishes.find(({ id }) => id === artFinish.value)?.description ?? '';
    for (const [input, output, value] of [
      [outline, outlineValue, draft.art?.outline],
      [intensity, intensityValue, draft.art?.intensity],
    ] as const) {
      input.value = String(value ?? 50);
      const label = input.value + '%';
      input.setAttribute('aria-valuetext', label);
      output.textContent = label;
    }
  }

  function updateArt(changes: NonNullable<AppearanceDesignV2['art']>) {
    draft.art = { ...draft.art, ...changes };
    customised = true;
    syncArtControls();
    render();
  }

  function syncControls() {
    style.value = draft.style;
    name.value = draft.name;
    for (const input of bodies) input.checked = input.value === draft.parts.body;
    for (const input of parts) input.value = String(draft.parts[input.dataset.part!] ?? input.dataset.fallback);
    for (const input of colors) input.value = draft.colors[input.dataset.color!] ?? '#000000';
    for (const slider of fitSliders) {
      slider.value = String(draft.parts[slider.dataset.fitPart!] ?? 0);
      syncFitLabel(slider);
    }
    syncPlacementAvailability();
    syncSwatches();
    syncArtControls();
  }

  function syncPlacementAvailability() {
    weaponSide.disabled = (draft.parts.weapon ?? 'none') === 'none';
    companionSide.disabled = (draft.parts.pet ?? 'none') === 'none';
  }

  function syncFitLabel(slider: HTMLInputElement) {
    const value = slider.valueAsNumber;
    const key = slider.dataset.fitPart as FitKey;
    const [negative, positive] = key === 'neckLength' ? ['Shorter', 'Longer']
      : key === 'neckWidth' ? ['Narrower', 'Wider'] : ['Lower', 'Higher'];
    const direction = value > 0 ? positive : negative;
    const label = value === 0 ? 'Default' : `${direction} (${Math.abs(value)})`;
    slider.setAttribute('aria-valuetext', label);
    slider.closest('label')!.querySelector('output')!.textContent = label;
  }

  function setStatus(message = '', error = false) {
    status.textContent = message;
    status.hidden = !message;
    status.classList.toggle('v2-error', error);
  }

  function render() {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (dialog.open) bridge.paintStudioAppearance(draft, canvas, neckFit.open ? neckPreviewPoses[fitPose.value] : undefined);
    });
  }

  style.addEventListener('change', () => {
    const selected = style.value as StyleId;
    if (draft.art) styleDrafts.set(draft.style, draft.art);
    else styleDrafts.delete(draft.style);
    if (customised) draft.style = selected;
    else draft = starter(selected, draft.parts.body);
    const oldArt = styleDrafts.get(selected);
    if (oldArt) draft.art = oldArt;
    else delete draft.art;
    syncControls();
    render();
  });
  dialog.querySelector('[data-compare-styles]')!.addEventListener('click', () => {
    compareStyles(structuredClone(draft), selected => {
      if (selected === draft.style) return;
      customised = true;
      style.value = selected;
      style.dispatchEvent(new Event('change'));
    });
  });
  artFinish.addEventListener('change', () => updateArt({ finish: artFinish.value }));
  artDetail.addEventListener('change', () => updateArt({ detail: artDetail.value }));
  artLighting.addEventListener('change', () => updateArt({ lighting: artLighting.value }));
  artPattern.addEventListener('change', () => updateArt({ pattern: artPattern.value }));
  outline.addEventListener('input', () => updateArt({ outline: outline.valueAsNumber }));
  intensity.addEventListener('input', () => updateArt({ intensity: intensity.valueAsNumber }));
  styleDetails.querySelector('[data-reset-art]')!.addEventListener('click', () => {
    delete draft.art;
    styleDrafts.delete(draft.style);
    syncArtControls();
    render();
  });
  for (const input of bodies) input.addEventListener('change', () => {
    const body = input.value as AppearanceDesignV2['parts']['body'];
    if (customised) draft.parts.body = body;
    else draft = starter(draft.style, body);
    syncControls();
    render();
  });
  for (const input of parts) input.addEventListener('change', () => {
    draft.parts[input.dataset.part!] = input.value;
    customised = true;
    syncPlacementAvailability();
    render();
  });
  for (const input of colors) input.addEventListener('input', () => {
    draft.colors[input.dataset.color!] = input.value;
    customised = true;
    syncSwatches();
    syncOutfitPalettes();
    render();
  });
  for (const slider of fitSliders) slider.addEventListener('input', () => {
    draft.parts[slider.dataset.fitPart!] = slider.valueAsNumber;
    customised = true;
    syncFitLabel(slider);
    render();
  });
  fitPose.addEventListener('change', render);
  neckFit.addEventListener('toggle', render);
  name.addEventListener('input', () => {
    draft.name = name.value;
    customised = true;
  });
  dialog.querySelector('[data-reset]')!.addEventListener('click', () => {
    styleDrafts.delete(draft.style);
    const initial = startingDesign?.style === draft.style ? startingDesign : undefined;
    draft = initial ? structuredClone(initial) : starter(draft.style, draft.parts.body);
    customised = Boolean(initial);
    syncControls();
    render();
  });
  for (const button of dialog.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => { if (!applying) dialog.close(); });
  }
  dialog.addEventListener('cancel', event => { if (applying) event.preventDefault(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (applying) return;
    applying = submit.disabled = true;
    setStatus('Applying your avatar…');
    const design = structuredClone(draft);
    design.name = design.name.trim() || starter(draft.style, draft.parts.body).name;
    void bridge.applyStudioAppearance(design, designId).then(() => {
      dialog.close();
    }).catch((error: unknown) => {
      setStatus(error instanceof Error ? error.message : 'Mymio could not apply this avatar. Try again.', true);
    }).finally(() => {
      applying = submit.disabled = false;
    });
  });

  return {
    open(selectedStyle?: StyleId, initialDesign?: AppearanceDesignV2, initialDesignId?: string) {
      if (dialog.open) return;
      const current = bridge.getStudioAppearance();
      const style = initialDesign?.style ?? selectedStyle ?? current?.style ?? styleRegistryV2[0].id;
      const initial = initialDesign ?? (!initialDesignId && current?.style === style ? current : undefined);
      startingDesign = initialDesign ? structuredClone(initialDesign) : undefined;
      designId = initialDesignId;
      draft = initial ? structuredClone(initial) : starter(style);
      customised = Boolean(initial);
      styleDrafts.clear();
      for (const section of sections) section.open = false;
      fitPose.value = 'center';
      syncControls();
      setStatus();
      dialog.showModal();
      render();
    },
  };
}
