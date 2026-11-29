import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const ACTION = 'local.mymio.launchpad.run-button';
const API = 'http://127.0.0.1:8765/api/launchpad';
const BUTTON_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HOLD_MS = 550;
const DOUBLE_TAP_MS = 300;

function asButtonId(value) {
  return typeof value === 'string' && BUTTON_ID.test(value) ? value : null;
}

async function request(path, timeout, { method = 'GET', data, fetcher = fetch } = {}) {
  let response;
  try {
    response = await fetcher(`${API}${path}`, {
      method,
      headers: data ? { 'X-Mymio-Launchpad': '1', 'Content-Type': 'application/json' } : { 'X-Mymio-Launchpad': '1' },
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error('Mymio took too long to respond. Check Launchpad before trying again.');
    }
    throw new Error('Could not reach Mymio. Open Mymio Live on this computer and try again.');
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) {
    const error = new Error(typeof body?.detail === 'string' ? body.detail.slice(0, 300) : 'Mymio could not complete this request.');
    error.status = response.status;
    throw error;
  }
  return body;
}

export function connectStreamDeck(args, Socket = WebSocket, fetcher = fetch) {
  const option = (name) => args[args.indexOf(name) + 1];
  if (!['-port', '-registerEvent', '-pluginUUID'].every((name) => args.includes(name) && option(name))) return;
  const port = Number(option('-port'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  const socket = new Socket(`ws://127.0.0.1:${port}`);
  const activeRuns = new Set();
  const gestures = new Map();
  const send = (event, context, payload) => {
    if (socket.readyState === Socket.OPEN) socket.send(JSON.stringify({ event, context, payload }));
  };
  const inspector = (context, payload) => send('sendToPropertyInspector', context, payload);
  const warning = (context, error) => {
    send('showAlert', context);
    inspector(context, { type: 'run', error });
  };

  function finish(input) {
    clearTimeout(input.timer);
    gestures.delete(input.context);
  }

  function applyToggleTitle(input, next) {
    const labels = input.button.options;
    if (input.multi || !Array.isArray(labels) || !labels[next]) return;
    const detail = labels.length === 2 ? `Next: ${labels[next]}`
      : labels.map((_, index) => index === next ? '●' : '○').join(' ');
    send('setTitle', input.context, { title: `${input.button.label.slice(0, 24)}\n${detail.slice(0, 24)}` });
  }

  async function run(input, gesture, activationId, feedback = true) {
    const { context, id } = input;
    const useLegacy = gesture === 'press' && !activationId;
    try {
      const result = await request(useLegacy ? `/run/${id}` : '/deck/gesture', 120000, {
        method: 'POST',
        data: useLegacy ? undefined : { tile_id: id, gesture, activation_id: activationId },
        fetcher,
      });
      if (feedback) {
        if (gesture === 'release' || !activationId) send('showOk', context);
        inspector(context, { type: 'run', message: result.message || 'Launchpad button completed.' });
      }
      if (input.button.behavior === 'toggle') applyToggleTitle(input, result.next_option);
      return true;
    } catch (error) {
      if (feedback) warning(context, error.message);
      return false;
    }
  }

  function fire(input, gesture) {
    finish(input);
    activeRuns.add(input.context);
    inspector(input.context, { type: 'run', message: 'Running…' });
    void run(input, gesture).finally(() => activeRuns.delete(input.context));
  }

  function resolveGesture(input) {
    if (!input.button) return;
    clearTimeout(input.timer);
    const behavior = input.button.behavior;
    if (behavior === 'momentary') {
      if (input.multi) {
        finish(input);
        warning(input.context, 'Assign this momentary button to its own Stream Deck key to use press and release.');
        return;
      }
      if (!input.activationId) {
        input.activationId = randomUUID();
        input.pressing = run(input, 'press', input.activationId);
      }
      if (!input.down) {
        finish(input);
        activeRuns.add(input.context);
        void input.pressing.then(pressed => run(input, 'release', input.activationId, pressed))
          .finally(() => activeRuns.delete(input.context));
      }
      return;
    }
    if (behavior === 'hold' && !input.multi) {
      const elapsed = (input.releasedAt ?? performance.now()) - input.pressedAt;
      if (elapsed >= HOLD_MS) fire(input, 'hold');
      else if (input.releasedAt !== null) fire(input, 'press');
      else input.timer = setTimeout(() => resolveGesture(input), Math.ceil(HOLD_MS - elapsed));
      return;
    }
    if (behavior === 'double_tap' && !input.multi) {
      if (input.second) fire(input, 'double_tap');
      else if (input.releasedAt !== null) {
        const remaining = DOUBLE_TAP_MS - (performance.now() - input.releasedAt);
        if (remaining <= 0) fire(input, 'press');
        else input.timer = setTimeout(() => resolveGesture(input), Math.ceil(remaining));
      }
      return;
    }
    fire(input, 'press');
  }

  function cancel(context) {
    const input = gestures.get(context);
    if (!input) return;
    if (input.activationId) {
      input.down = false;
      resolveGesture(input);
    } else finish(input);
  }

  async function readButton(id) {
    try {
      return (await request(`/deck/button/${id}`, 3000, { fetcher })).button;
    } catch (error) {
      // Earlier Mymio versions use the original single-press endpoint.
      if (error.status === 404 && error.message === 'Not Found') return { behavior: 'press' };
      throw error;
    }
  }

  socket.addEventListener('open', () => socket.send(JSON.stringify({
    event: option('-registerEvent'), uuid: option('-pluginUUID'),
  })));
  socket.addEventListener('close', () => {
    for (const context of gestures.keys()) cancel(context);
  });
  socket.addEventListener('message', async (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message?.event === 'deviceDidDisconnect' && typeof message.device === 'string') {
      for (const [context, input] of gestures) if (input.device === message.device) cancel(context);
      return;
    }
    if (message?.action !== ACTION || typeof message.context !== 'string') return;
    const { context } = message;
    const payload = message.payload || {};
    if (message.event === 'willAppear' || message.event === 'didReceiveSettings') {
      if (gestures.has(context) && gestures.get(context).id !== payload.settings?.buttonId) cancel(context);
      const title = asButtonId(payload.settings?.buttonId) && typeof payload.settings?.label === 'string'
        ? payload.settings.label.slice(0, 48) : 'Choose\nbutton';
      send('setTitle', context, { title });
    }
    if (message.event === 'sendToPlugin' && payload.request === 'buttons') {
      try {
        const { boards } = await request('/deck/buttons', 3000, { fetcher });
        inspector(context, { type: 'buttons', boards });
      } catch (error) {
        inspector(context, { type: 'buttons', error: error.message });
      }
    }
    if (message.event === 'willDisappear') {
      cancel(context);
      return;
    }
    const existing = gestures.get(context);
    if (message.event === 'keyUp' && existing?.down) {
      existing.down = false;
      existing.releasedAt ??= performance.now();
      resolveGesture(existing);
      return;
    }
    if (message.event !== 'keyDown' || activeRuns.has(context)) return;
    const id = asButtonId(payload.settings?.buttonId);
    if (!id) {
      warning(context, 'Choose a Launchpad button first.');
      return;
    }
    const now = performance.now();
    if (existing) {
      if (id === existing.id && !existing.down && existing.releasedAt !== null && now - existing.releasedAt <= DOUBLE_TAP_MS) {
        existing.second = true;
        existing.down = true;
        resolveGesture(existing);
      }
      return;
    }
    const input = { context, id, device: message.device, down: true, pressedAt: now, releasedAt: null,
      multi: payload.isInMultiAction === true };
    gestures.set(context, input);
    try {
      const button = await readButton(id);
      if (gestures.get(context) !== input) return;
      if (!button) throw new Error('Mymio did not return a saved Launchpad button.');
      input.button = button;
      resolveGesture(input);
    } catch (error) {
      if (gestures.get(context) !== input) return;
      finish(input);
      warning(context, error.message);
    }
  });
  return socket;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  connectStreamDeck(process.argv.slice(2));
}
