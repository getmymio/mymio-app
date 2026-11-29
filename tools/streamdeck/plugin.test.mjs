import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { connectStreamDeck } from './local.mymio.launchpad.sdPlugin/plugin.mjs';

class StreamDeckSocket extends EventTarget {
  static OPEN = 1;
  readyState = StreamDeckSocket.OPEN;
  messages = [];

  constructor(url) { super(); this.url = url; }
  send(data) { this.messages.push(JSON.parse(data)); }
  emit(event, payload = {}) {
    const frame = event === 'deviceDidDisconnect' ? { event, device: 'desk-device' } :
      { event, action: 'local.mymio.launchpad.run-button', device: 'desk-device', context: 'device-key', payload };
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  }
}

function connect(fetcher) {
  const socket = connectStreamDeck(['-port', '5394', '-registerEvent', 'registerPlugin', '-pluginUUID', 'assigned-id'], StreamDeckSocket, fetcher);
  socket.dispatchEvent(new Event('open'));
  return socket;
}

test('registers with Stream Deck, loads grouped buttons and posts a saved key exactly once at a time', async () => {
  const boards = [{ name: 'Main', buttons: [{ id: 'saved-1', label: 'Welcome' }] }];
  const calls = [];
  const finished = Promise.withResolvers();
  const socket = connect(async (url, options) => {
    calls.push({ url, options });
    if (options.method === 'POST') return finished.promise;
    return url.endsWith('/deck/buttons') ? Response.json({ boards }) : Response.json({ button: boards[0].buttons[0] });
  });
  assert.equal(socket.url, 'ws://127.0.0.1:5394');
  assert.deepEqual(socket.messages[0], { event: 'registerPlugin', uuid: 'assigned-id' });
  socket.emit('sendToPlugin', { request: 'buttons' });
  await setImmediate();
  assert.deepEqual(socket.messages.at(-1).payload, { type: 'buttons', boards });
  const payload = { settings: { buttonId: 'saved-1', label: 'Welcome' } };
  socket.emit('didReceiveSettings', payload);
  assert.equal(socket.messages.at(-1).payload.title, 'Welcome');
  socket.emit('keyDown', payload);
  socket.emit('keyDown', payload);
  socket.emit('keyUp', payload);
  await setImmediate();
  assert.deepEqual(calls.map(({ url, options }) => [url, options.method]), [
    ['http://127.0.0.1:8765/api/launchpad/deck/buttons', 'GET'],
    ['http://127.0.0.1:8765/api/launchpad/deck/button/saved-1', 'GET'],
    ['http://127.0.0.1:8765/api/launchpad/run/saved-1', 'POST'],
  ]);
  assert.ok(calls.every(({ options }) => options.headers['X-Mymio-Launchpad'] === '1' && options.redirect === 'error'));
  finished.resolve(Response.json({ message: 'Alert queued.' }));
  await setImmediate();
  assert.equal(socket.messages.at(-2).event, 'showOk');
  assert.deepEqual(socket.messages.at(-1).payload, { type: 'run', message: 'Alert queued.' });
});

test('rejects invalid button IDs before HTTP and gives actionable feedback for removed buttons and offline Mymio', async () => {
  let requests = 0;
  const socket = connect(async (url) => {
    requests += 1;
    if (url.endsWith('/deck/buttons')) throw new Error('offline');
    return Response.json({ detail: 'This Launchpad button was removed.' }, { status: 404 });
  });
  socket.emit('keyDown', { settings: { buttonId: '../network' } });
  assert.equal(requests, 0);
  assert.equal(socket.messages.at(-2).event, 'showAlert');
  assert.match(socket.messages.at(-1).payload.error, /choose a launchpad button/i);
  socket.emit('keyDown', { settings: { buttonId: 'removed' } });
  await setImmediate();
  assert.equal(requests, 1);
  assert.match(socket.messages.at(-1).payload.error, /button was removed/i);
  socket.emit('sendToPlugin', { request: 'buttons' });
  await setImmediate();
  assert.match(socket.messages.at(-1).payload.error, /open mymio live/i);
});

function gestures(behavior, overrides = {}) {
  const presses = [];
  const payload = { settings: { buttonId: 'saved-1', label: 'Show' } };
  const socket = connect(async (url, options) => {
    if (options.method === 'GET') {
      return Response.json({ button: { id: 'saved-1', label: 'Show', behavior, ...overrides } });
    }
    presses.push(options.body ? JSON.parse(options.body) : { gesture: 'press' });
    return Response.json({ message: 'Completed.', next_option: 1 });
  });
  return { socket, presses, payload };
}

test('a long hold and a quick tap run exactly one action each', async () => {
  const { socket, presses, payload } = gestures('hold');
  socket.emit('keyDown', payload);
  await setTimeout(610);
  socket.emit('keyUp', payload);
  await setImmediate();
  socket.emit('keyDown', payload);
  socket.emit('keyUp', payload);
  await setImmediate();
  assert.deepEqual(presses.map(({ gesture }) => gesture), ['hold', 'press']);
});

test('a double tap skips the primary action and a single tap runs after the wait', async () => {
  const { socket, presses, payload } = gestures('double_tap');
  socket.emit('keyDown', payload);
  socket.emit('keyUp', payload);
  socket.emit('keyDown', payload);
  socket.emit('keyUp', payload);
  await setImmediate();
  assert.deepEqual(presses.map(({ gesture }) => gesture), ['double_tap']);
  socket.emit('keyDown', payload);
  socket.emit('keyUp', payload);
  await setTimeout(360);
  assert.deepEqual(presses.map(({ gesture }) => gesture), ['double_tap', 'press']);
});

test('momentary release matches the press after release, navigation or disconnect, and requires an individual key', async () => {
  const { socket, presses, payload } = gestures('momentary');
  socket.emit('keyDown', payload);
  socket.emit('keyUp', payload);
  await setImmediate();
  assert.equal(presses.length, 2);
  assert.equal(presses[1].activation_id, presses[0].activation_id);
  socket.emit('keyDown', payload);
  await setImmediate();
  socket.emit('willDisappear', payload);
  await setImmediate();
  socket.emit('keyDown', payload);
  await setImmediate();
  socket.emit('deviceDidDisconnect');
  await setImmediate();
  assert.equal(presses[3].activation_id, presses[2].activation_id);
  assert.equal(presses[5].activation_id, presses[4].activation_id);
  assert.notEqual(presses[0].activation_id, presses[2].activation_id);
  assert.deepEqual(presses.map(({ gesture }) => gesture), ['press', 'release', 'press', 'release', 'press', 'release']);
  socket.emit('keyDown', { ...payload, isInMultiAction: true });
  await setImmediate();
  assert.equal(presses.length, 6);
  assert.match(socket.messages.at(-1).payload.error, /own Stream Deck key/i);
});

test('toggle keys display the next named action or the next of several steps', async () => {
  const two = gestures('toggle', { options: ['Show', 'Hide'] });
  const three = gestures('toggle', { options: ['First', 'Second', 'Third'] });
  two.socket.emit('keyDown', two.payload);
  three.socket.emit('keyDown', three.payload);
  await setImmediate();
  assert.equal(two.socket.messages.at(-1).payload.title, 'Show\nNext: Hide');
  assert.equal(three.socket.messages.at(-1).payload.title, 'Show\n○ ● ○');
});
