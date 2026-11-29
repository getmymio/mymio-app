const select = document.querySelector('#button');
const refresh = document.querySelector('#refresh');
const status = document.querySelector('#status');
const result = document.querySelector('#result');
const behaviorHelp = {
  hold: 'Tap for the first action or hold for the second.',
  momentary: 'Actions run when you press and release. Assign to an individual key.',
  toggle: 'Each press advances the saved options.',
  double_tap: 'Tap once for the first action or twice quickly for the second.',
};

function feedback(element, message, error = false) {
  element.textContent = message;
  element.dataset.error = error;
}

window.connectElgatoStreamDeckSocket = (port, uuid, registration, _info, actionInfo) => {
  const { action, context, payload } = JSON.parse(actionInfo);
  let current = payload?.settings?.buttonId || '';
  let inventoryTimer;
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const send = (event, payload) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ event, action, context, payload }));
  };
  const reload = () => {
    refresh.disabled = true;
    select.disabled = true;
    feedback(status, 'Loading buttons from Mymio…');
    send('sendToPlugin', { request: 'buttons' });
    inventoryTimer = setTimeout(() => {
      refresh.disabled = false;
      feedback(status, 'Mymio did not respond. Make sure Mymio Live is open, then refresh.', true);
    }, 5000);
  };
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({ event: registration, uuid }));
    reload();
  });
  socket.addEventListener('close', () => {
    clearTimeout(inventoryTimer);
    refresh.disabled = true;
    select.disabled = true;
    feedback(status, 'Stream Deck disconnected. Select this action again to reconnect.', true);
  });
  socket.addEventListener('message', ({ data }) => {
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (message?.event !== 'sendToPropertyInspector' || message.context !== context) return;
    const update = message.payload;
    if (update?.type === 'run') {
      feedback(result, update.error || update.message, Boolean(update.error));
    }
    if (update?.type !== 'buttons') return;
    clearTimeout(inventoryTimer);
    refresh.disabled = false;
    if (update.error || !Array.isArray(update.boards)) {
      feedback(status, update.error || 'No buttons were returned by Mymio.', true);
      return;
    }
    select.replaceChildren(new Option('Choose a button…', ''));
    let count = 0;
    for (const board of update.boards) {
      if (!board.buttons.length) continue;
      const group = document.createElement('optgroup');
      group.label = board.name;
      for (const button of board.buttons) {
        const option = new Option(button.sticky ? `${button.label} (sticky)` : button.label, button.id);
        option.dataset.label = button.label;
        option.dataset.behavior = button.behavior || 'press';
        group.append(option);
        count += 1;
      }
      select.append(group);
    }
    select.value = current;
    const missing = Boolean(current && select.selectedIndex < 0);
    if (missing) select.value = '';
    select.disabled = count === 0;
    feedback(status, missing ? 'Your saved button was removed. Choose another Launchpad button.' :
      count ? behaviorHelp[select.selectedOptions[0]?.dataset.behavior] || 'Choose a button, then press the Stream Deck key.' :
        'Add a button in Mymio Live Launchpad, then refresh.', missing);
  });
  refresh.addEventListener('click', reload);
  select.addEventListener('change', () => {
    current = select.value;
    send('setSettings', { buttonId: current, label: select.selectedOptions[0]?.dataset.label || '' });
    feedback(status, current ? behaviorHelp[select.selectedOptions[0]?.dataset.behavior] || 'Button saved. Press the Stream Deck key to run it.' :
      'Choose a button to use this action.');
    feedback(result, '');
  });
};
