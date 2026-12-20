const VIEWPORT_MARGIN = 8;

export function createContextMenu() {
  const menu = document.createElement('div');
  menu.className = 'revoice-context-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  document.body.append(menu);

  let returnTo = [];
  let buttons = [];

  function isOpen() {
    return !menu.hidden;
  }

  function close({restoreFocus = true} = {}) {
    if (!isOpen()) return;
    menu.hidden = true;
    if (restoreFocus) {
      for (const element of returnTo) {
        if (!element?.isConnected) continue;
        element.focus({preventScroll: true});
        if (document.activeElement === element) break;
      }
    }
    returnTo = [];
    buttons = [];
    menu.replaceChildren();
  }

  function focusItem(button) {
    button?.focus({preventScroll: true});
    if (!button) return;
    const item = button.getBoundingClientRect();
    const view = menu.getBoundingClientRect();
    if (item.bottom > view.bottom - 5) menu.scrollTop += item.bottom - view.bottom + 5;
    if (item.top < view.top + 5) menu.scrollTop -= view.top + 5 - item.top;
  }

  function buildItem(item) {
    const button = document.createElement('button');
    const toggle = typeof item.checked === 'boolean';
    const unavailable = Boolean(item.disabled || typeof item.action !== 'function');
    button.type = 'button';
    button.tabIndex = -1;
    button.className = 'revoice-context-item';
    button.setAttribute('role', toggle ? 'menuitemcheckbox' : 'menuitem');
    button.setAttribute('aria-label', item.label);
    if (toggle) button.setAttribute('aria-checked', String(item.checked));
    if (unavailable) button.setAttribute('aria-disabled', 'true');
    if (item.destructive) button.classList.add('revoice-context-destructive');

    const check = document.createElement('span');
    check.className = 'revoice-context-check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = item.checked ? '✓' : '';
    const label = document.createElement('span');
    label.textContent = item.label;
    button.append(check, label);
    if (item.shortcut) {
      const keys = document.createElement('kbd');
      keys.setAttribute('aria-hidden', 'true');
      keys.textContent = item.shortcut;
      button.setAttribute('aria-description', `Shortcut ${item.shortcut}`);
      button.append(keys);
    }

    button.addEventListener('pointermove', event => {
      if (event.pointerType === 'mouse' && document.activeElement !== button) focusItem(button);
    });
    button.addEventListener('click', event => {
      if (unavailable) return;
      close();
      item.action(event);
    });
    buttons.push(button);
    return button;
  }

  function position(x, y, anchor) {
    const {width, height} = menu.getBoundingClientRect();
    const {clientWidth, clientHeight} = document.documentElement;
    const rect = anchor?.getBoundingClientRect();
    const left = Number.isFinite(x) ? x : rect?.left ?? VIEWPORT_MARGIN;
    const top = Number.isFinite(y) ? y : rect?.bottom ?? VIEWPORT_MARGIN;
    const right = clientWidth - width - VIEWPORT_MARGIN;
    const bottom = clientHeight - height - VIEWPORT_MARGIN;
    const fittedTop = top > bottom && rect && !Number.isFinite(y) ? rect.top - height : top;
    menu.style.left = `${Math.max(VIEWPORT_MARGIN, Math.min(right, left))}px`;
    menu.style.top = `${Math.max(VIEWPORT_MARGIN, Math.min(bottom, fittedTop))}px`;
  }

  function open({x, y, anchor, items, label = 'Timeline actions'}) {
    if (!items?.some(item => item.label && !item.separator)) return false;
    const previous = isOpen() ? returnTo.at(-1) : document.activeElement;
    close({restoreFocus: false});
    returnTo = [anchor, anchor?.parentElement?.closest('[tabindex="0"]'), previous];
    menu.setAttribute('aria-label', label);
    let separate = false;
    for (const item of items) {
      if (item.separator) {
        separate = buttons.length > 0;
        continue;
      }
      if (!item.label) continue;
      if (separate) {
        const divider = document.createElement('div');
        divider.setAttribute('role', 'separator');
        menu.append(divider);
        separate = false;
      }
      menu.append(buildItem(item));
    }
    menu.hidden = false;
    menu.scrollTop = 0;
    position(x, y, anchor);
    focusItem(buttons[0]);
    return true;
  }

  menu.addEventListener('contextmenu', event => event.preventDefault());
  menu.addEventListener('keydown', event => {
    const index = buttons.indexOf(document.activeElement);
    event.stopPropagation();
    if (event.key === 'Tab') {
      close();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      buttons[index]?.click();
      return;
    }
    const {length} = buttons;
    if (!length) return;
    const direction = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    let target = direction ? buttons[(index + direction + length) % length] : undefined;
    if (event.key === 'Home') target = buttons[0];
    if (event.key === 'End') target = buttons.at(-1);
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const after = [...buttons.slice(index + 1), ...buttons.slice(0, index + 1)];
      const letter = event.key.toLocaleLowerCase();
      target = after.find(button => button.getAttribute('aria-label').toLocaleLowerCase().startsWith(letter));
    }
    if (!target) return;
    event.preventDefault();
    focusItem(target);
  });

  function dismissOutside(event) {
    if (!menu.contains(event.target)) close({restoreFocus: false});
  }

  document.addEventListener('pointerdown', dismissOutside, true);
  document.addEventListener('focusin', dismissOutside);
  document.addEventListener('wheel', event => { if (!menu.contains(event.target)) close(); }, {capture: true, passive: true});
  window.addEventListener('resize', () => close());

  return {open, close, isOpen};
}
