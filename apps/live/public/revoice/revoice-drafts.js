// Local working copies are separate from approved projects. Opening a tab must
// never commit a timeline, start a render, or restore a consent checkbox.
const prefix = 'yap:revoice:v1:';
const pending = new Set();
const failed = new Set();

export function flushDrafts() {
  // Failed writes still have their queued edit. Retry it once per flush in
  // case the user has since made space, even if they haven't typed again.
  for (const flush of new Set([...pending, ...failed])) flush();
  return !failed.size;
}

window.addEventListener('pagehide', flushDrafts);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushDrafts();
});
window.addEventListener('beforeunload', event => {
  if (!flushDrafts()) {
    event.preventDefault();
    event.returnValue = true;
  }
});

export function draftNotice(message, raw, label = 'draft') {
  const box = document.getElementById('draft-notice');
  if (!box) return;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Dismiss';
  close.className = 'text-link';
  close.onclick = () => {
    if (close.parentNode !== box) return;
    box.hidden = true;
    box.replaceChildren();
  };
  box.replaceChildren(message, ' ');
  if (raw) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'text-link';
    button.textContent = 'Download recovery copy';
    button.onclick = () => {
      const data = typeof raw === 'function' ? raw() : raw;
      if (!data) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([data], {type: 'application/json'}));
      link.download = 'revoice-' + label + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    };
    box.append(button, ' ');
  }
  box.append(close);
  box.hidden = false;
  return close.onclick;
}

// Reading the initial value when the project opens lets a second editor detect
// a newer draft even if both windows started on the same server revision.
export function checkpoint(name, {privateCopy = true, onState = () => {}} = {}) {
  const key = prefix + name;
  const tabKey = key + ':tab';
  let seen = null, tab = false, value, readError = false, warned = '';
  let timer, queued, recovery, dismiss;
  try {
    seen = localStorage.getItem(key);
  } catch { readError = true; }
  let raw = seen;
  if (privateCopy) {
    try {
      const own = sessionStorage.getItem(tabKey);
      if (own !== null) { tab = true; raw = own; }
    } catch { /* persistent storage can still work */ }
  }
  if (raw) {
    try {
      value = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    } catch {
      value = undefined;
      draftNotice('A damaged local draft could not be opened.', raw);
    }
  }

  function downloadCopy() {
    flush();
    return recovery;
  }

  function flush() {
    clearTimeout(timer);
    pending.delete(flush);
    if (!queued) return !failed.has(flush);
    let encoded;
    try {
      const next = queued();
      encoded = next === null ? null : JSON.stringify(next);
      if (warned && encoded !== null) recovery = encoded;
      let saved = false, conflict = false;
      if (!tab && !readError) {
        try {
          const current = localStorage.getItem(key);
          conflict = privateCopy && current !== seen && current !== encoded;
          if (!conflict) {
            if (current !== encoded) {
              if (encoded === null) localStorage.removeItem(key);
              else localStorage.setItem(key, encoded);
            }
            seen = encoded;
            saved = true;
          }
        } catch { /* retry with a tab-specific copy */ }
      }
      if (!saved) {
        if (!privateCopy) { queued = null; return true; }
        if (encoded === null) sessionStorage.removeItem(tabKey);
        else sessionStorage.setItem(tabKey, encoded);
        tab = true;
        if (warned !== 'tab' && encoded !== null) {
          recovery = encoded;
          dismiss = draftNotice((conflict ? 'Another window changed this draft. ' : 'Browser storage is full or unavailable. ') +
            'Your changes are kept in this tab only. Save to the project before closing.', downloadCopy);
          warned = 'tab';
        }
      }
      if (warned && (saved || encoded === null)) {
        dismiss?.();
        warned = '';
        dismiss = undefined;
      }
      value = next;
      queued = null;
      failed.delete(flush);
      onState(encoded === null ? 'cleared' : tab ? 'tab' : 'saved');
      return true;
    } catch {
      if (privateCopy) {
        failed.add(flush);
        if (encoded) recovery = encoded;
        if (warned !== 'failed') dismiss = draftNotice('The browser could not save your work. Save to the project or copy your edits before leaving.',
          recovery && downloadCopy);
        warned = 'failed';
        onState('failed');
      }
      return false;
    }
  }

  function write(read, wait = 0) {
    queued = read;
    if (!wait) return flush();
    if (!pending.has(flush)) {
      pending.add(flush);
      onState('pending');
      timer = setTimeout(flush, wait);
    }
    return true;
  }
  function drop() {
    return write(() => null);
  }
  function close() {
    flush();
    failed.delete(flush);
    queued = null;
  }
  return {read: () => value, write, flush, drop, close, tab: () => tab};
}

export function fields(ids) {
  return Object.fromEntries(ids.map(id => {
    const field = document.getElementById(id);
    return [id, field.type === 'checkbox' ? field.checked : field.value];
  }));
}

export function restoreFields(ids, state) {
  if (!state) return;
  for (const id of ids) {
    const field = document.getElementById(id), value = state[id];
    if (field.type === 'checkbox') {
      if (typeof value === 'boolean') field.checked = value;
    } else if (typeof value === 'string' && value.length <= 4096 &&
        (!field.options || Array.from(field.options).some(o => o.value === value && !o.disabled))) {
      field.value = value;
    }
  }
}
