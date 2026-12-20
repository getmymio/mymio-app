const STORAGE = 'mymio.revoice.shortcuts.v1';
const MAX_BINDINGS = 4;
const MODIFIERS = ['Primary', 'Ctrl', 'Alt', 'Shift', 'Meta'];
const MAC = /Mac/.test(navigator.userAgentData?.platform || navigator.platform);
const LETTERS_AND_NUMBERS = /^[A-Z0-9]$/;
const NAMED_KEYS = new Set([
  'Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown',
  'Delete', 'Backspace', 'Insert', 'Equal', 'Minus', 'BracketLeft', 'BracketRight', 'Backslash',
  'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backquote', 'NumpadAdd', 'NumpadSubtract',
  ...Array.from({length: 12}, (_, index) => `F${index + 1}`),
]);
const PRINTABLE = {
  ' ': 'Space', '=': 'Equal', '-': 'Minus', '[': 'BracketLeft', ']': 'BracketRight',
  '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '`': 'Backquote',
};
const KEY_LABELS = {
  Primary: MAC ? 'Cmd' : 'Ctrl', Meta: 'Cmd', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
  Equal: '=', Minus: '-', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/', Backquote: '`', NumpadAdd: 'Num +', NumpadSubtract: 'Num −',
};
const RESERVED = new Set([
  'F1', 'F3', 'F5', 'F6', 'F7', 'F10', 'F11', 'F12',
  'Alt+ArrowLeft', 'Alt+ArrowRight', 'Alt+F4', 'Alt+Space',
  ...['D', 'F', 'H', 'J', 'L', 'N', 'O', 'P', 'Q', 'R', 'T', 'U', 'W', 'Equal', 'Minus', '0'].map(key => `Primary+${key}`),
  ...['Delete', 'I', 'J', 'N', 'R', 'T', 'W'].map(key => `Primary+Shift+${key}`),
]);

function canonicalKey(key) {
  const upper = key.toUpperCase();
  if (LETTERS_AND_NUMBERS.test(upper)) return upper;
  return PRINTABLE[key] || (NAMED_KEYS.has(key) ? key : '');
}

function normalize(binding) {
  if (typeof binding !== 'string') return '';
  const parts = binding.split('+');
  const key = canonicalKey(parts.pop());
  if (!key || parts.some(part => !MODIFIERS.includes(part)) || new Set(parts).size !== parts.length) return '';
  return [...MODIFIERS.filter(modifier => parts.includes(modifier)), key].join('+');
}

function fromEvent(event) {
  if (!event.key || event.isComposing || event.getModifierState?.('AltGraph')) return '';
  const key = ['NumpadAdd', 'NumpadSubtract'].includes(event.code) ? event.code :
    canonicalKey(event.key) || (event.key.length === 1 && canonicalKey(event.code || '')) ||
    (event.key.length === 1 && /^Digit\d$/.test(event.code) ? event.code.slice(-1) : '');
  if (!key) return '';
  const modifiers = [];
  if (MAC ? event.metaKey : event.ctrlKey) modifiers.push('Primary');
  if (MAC && event.ctrlKey) modifiers.push('Ctrl');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (!MAC && event.metaKey) modifiers.push('Meta');
  return [...modifiers, key].join('+');
}

function available(binding) {
  return binding && !RESERVED.has(binding) && !binding.includes('Meta+') &&
    !/^Primary\+Ctrl\+/.test(binding) && !/^(?:Primary\+)?(?:Ctrl\+)?Alt\+.*(?:Tab|F4)$/.test(binding);
}

function display(binding) {
  return binding ? binding.split('+').map(key => KEY_LABELS[key] || key).join('+') : '';
}

function element(tag, text, attributes = {}) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  for (const [name, value] of Object.entries(attributes)) item.setAttribute(name, value);
  return item;
}

function button(text, action, attributes = {}) {
  const item = element('button', text, {type: 'button', class: 'button secondary', ...attributes});
  item.addEventListener('click', action);
  return item;
}

function editingControl(event, target) {
  return target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="menu"], [role="listbox"]') ||
    event.key === ' ' && !event.ctrlKey && !event.metaKey && !event.altKey &&
    target?.closest('button:not([data-timeline-selection]), summary, a[href]');
}

export function createKeymap({commands, onChange = () => {}}) {
  const defaults = commands.map(command => [command.id, [...new Set(command.keys.map(normalize).filter(available))]]);
  let keys = loadBindings();
  let capture = null;
  let opener;

  const dialog = element('dialog', '', {
    class: 'revoice-keymap', 'aria-labelledby': 'revoice-keymap-heading', 'aria-describedby': 'revoice-keymap-help',
  });
  const heading = element('h2', 'Keyboard shortcuts', {id: 'revoice-keymap-heading'});
  const help = element('p', 'Select a shortcut, then press the new keys. Press Escape to cancel a change.', {class: 'hint', id: 'revoice-keymap-help'});
  const list = element('div', '', {class: 'keymap-list', 'aria-label': 'Editing shortcuts'});
  const status = element('p', '', {class: 'hint keymap-status', role: 'status'});
  const actions = element('div', '', {class: 'keymap-actions'});
  const reset = button('Restore defaults', () => {
    capture = null;
    keys = new Map(defaults);
    const saved = store();
    render();
    feedback(saved ? 'Default shortcuts restored.' : 'Defaults restored for this session. Your browser blocked saving them.');
  });
  const done = button('Done', () => dialog.close(), {class: 'button primary', autofocus: ''});
  actions.append(reset, done);
  dialog.append(heading, help, list, status, actions);
  document.body.append(dialog);

  function loadBindings() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(STORAGE) || '{}'); } catch { saved = {}; }
    const result = new Map();
    const used = new Set();
    for (const [id, fallback] of defaults) {
      const preferred = Array.isArray(saved?.[id]) ? saved[id].slice(0, MAX_BINDINGS).map(normalize).filter(available) : fallback;
      const unique = [...new Set(preferred)].filter(key => !used.has(key));
      unique.forEach(key => used.add(key));
      result.set(id, unique);
    }
    return result;
  }

  function store() {
    onChange();
    try {
      localStorage.setItem(STORAGE, JSON.stringify(Object.fromEntries(keys)));
      return true;
    } catch {
      return false;
    }
  }

  function feedback(message = '', invalid = false) {
    status.textContent = message;
    status.classList.toggle('keymap-invalid', invalid);
  }

  function focusBinding(id, index) {
    const selector = `.keymap-binding[data-command="${CSS.escape(id)}"][data-index="${index}"]`;
    list.querySelector(selector)?.focus({preventScroll: true});
  }

  function cancelCapture() {
    if (!capture) return;
    const {id, index} = capture;
    capture = null;
    feedback();
    render();
    focusBinding(id, index);
  }

  function finish(binding) {
    const {id, index} = capture;
    const prior = keys.get(id);
    const next = [...prior];
    if (binding) next[index] = binding;
    else next.splice(index, 1);
    keys.set(id, next);
    capture = null;
    const saved = store();
    render();
    feedback(saved ? (binding ? `${display(binding)} assigned.` : 'Shortcut cleared.') :
      'Shortcut updated for this session. Your browser blocked saving it.');
    focusBinding(id, index);
  }

  function bindingControl(command, key, index) {
    const recording = capture?.id === command.id && capture.index === index;
    const label = key ? `${command.label}, ${display(key)}` : `Add shortcut for ${command.label}`;
    const item = button(recording ? 'Press keys…' : display(key) || (index ? '+ Add' : 'Assign'), () => {
      if (recording) return;
      capture = {id: command.id, index};
      feedback(`Press the new shortcut for ${command.label}.`);
      render();
      focusBinding(command.id, index);
    }, {
      class: 'button secondary keymap-binding', 'data-command': command.id, 'data-index': index,
      'aria-label': recording ? `Press new shortcut for ${command.label}` : label,
      'aria-pressed': String(recording),
    });
    if (!recording) return [item];
    return [item, ...(key ? [button('Clear', () => finish(''), {'aria-label': `Clear shortcut for ${command.label}`})] : []),
      button('Cancel', cancelCapture)];
  }

  function render() {
    const scroll = list.scrollTop;
    list.replaceChildren(...commands.map(command => {
      const row = element('div', '', {class: 'keymap-row'});
      const name = element('span', command.label, {class: 'keymap-command'});
      const bindings = element('div', '', {class: 'keymap-bindings', role: 'group', 'aria-label': command.label});
      const current = keys.get(command.id);
      const entries = current.length < MAX_BINDINGS ? [...current, ''] : current;
      bindings.append(...entries.flatMap((key, index) => bindingControl(command, key, index)));
      row.append(name, bindings);
      return row;
    }));
    list.scrollTop = scroll;
  }

  dialog.addEventListener('keydown', event => {
    if (!capture || event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelCapture();
      return;
    }
    if (!(event.target instanceof Element) || event.target.getAttribute('aria-pressed') !== 'true' || event.key === 'Tab' || event.repeat) return;
    if (MODIFIERS.includes(event.key) || ['Control', 'AltGraph'].includes(event.key)) return;
    event.preventDefault();
    const binding = fromEvent(event);
    if (!available(binding)) {
      feedback('That shortcut is reserved or uses a key Revoice cannot assign. Try another.', true);
      return;
    }
    const owner = commands.find(command => keys.get(command.id).some((key, index) =>
      key === binding && (capture.id !== command.id || capture.index !== index)));
    if (owner) {
      feedback(`${display(binding)} is already assigned to ${owner.label}. Choose another shortcut.`, true);
      return;
    }
    finish(binding);
  });

  dialog.addEventListener('close', () => {
    capture = null;
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({preventScroll: true});
  });

  function open() {
    if (document.querySelector('dialog[open]')) return;
    opener = document.activeElement;
    feedback();
    render();
    dialog.showModal();
  }

  function handle(event, run) {
    if (event.defaultPrevented || document.querySelector('dialog[open]')) return false;
    const target = event.target instanceof Element ? event.target : null;
    if (editingControl(event, target)) return false;
    const binding = fromEvent(event);
    if (!available(binding)) return false;
    if (['Primary+C', 'Primary+X'].includes(binding) && document.getSelection()?.type === 'Range') return false;
    for (const [id, assigned] of keys) {
      if (!assigned.includes(binding)) continue;
      if (run(id, event) === false) return false;
      event.preventDefault();
      return true;
    }
    return false;
  }

  return {open, handle, label: id => display(keys.get(id)?.[0])};
}
