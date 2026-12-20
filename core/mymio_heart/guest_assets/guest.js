'use strict';

const $ = id => document.getElementById(id);
const provider = 'https://vdo.ninja';
const invitation = location.hash.slice(1);
const guestKey = 'mymio-guest:' + invitation;
let ticket = sessionStorage.getItem(guestKey);
let interval;
let recording = false;
let ready = false;
let active = false;
let screenUrl;
let lastMessages = '';
let lastCue = sessionStorage.getItem(guestKey + ':cue');
let checkingPresence = false;
let costream = null;

async function api(path, { method = 'GET', data, key = ticket, chunk } = {}) {
  const headers = { 'X-Guest-Ticket': key || '' };
  if (data) headers['Content-Type'] = 'application/json';
  const response = await fetch('/guest-api/' + path, {
    method, headers, cache: 'no-store', signal: AbortSignal.timeout(12000),
    body: chunk || (data ? JSON.stringify(data) : undefined),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(typeof payload?.detail === 'string' ? payload.detail : 'Could not reach the guest room. Try again.');
    error.status = response.status;
    throw error;
  }
  return payload;
}

function problem(error) {
  $('problem').textContent = error.message;
  $('problem').hidden = false;
}

function render(state, roundtripMs) {
  ready = state.ready === true;
  $('ready').textContent = ready ? 'Ready' : 'My camera and mic are ready';
  $('ready').disabled = ready;
  $('status').textContent = state.stage ? 'Your camera is enabled in the host’s OBS guest source.' :
    ready ? 'You’re ready. Wait here until the host brings you on screen.' :
      'You’re backstage. Check your picture and sound with the host.';
  if (state.screen_url && new URL(state.screen_url).origin === provider) screenUrl = state.screen_url;
  $('screen-ready').disabled = state.screen_ready === true;
  $('screen-state').textContent = state.screen_on_air ? 'The host enabled your screen in OBS.' :
    state.screen_ready ? 'Ready for the host to check your screen.' : 'Confirm once your screen preview is visible.';
  costream = state.costream || null;
  $('guest-costream').hidden = !costream || costream.status === 'declined';
  if (costream?.url) $('guest-costream-link').href = costream.url;
  else $('guest-costream-link').removeAttribute('href');
  $('guest-costream-connected').disabled = costream?.status === 'connected';
  $('guest-costream-status').textContent = costream?.status === 'connected'
    ? 'You confirmed your channel for ' + costream.event + '. The host controls delivery in Restream.'
    : costream ? 'Invitation for ' + costream.event : '';
  window.dispatchEvent(new CustomEvent('mymio-guest-iso', {detail:{active,state,api,roundtripMs}}));
  const key = JSON.stringify(state.messages);
  if (key === lastMessages) return;
  lastMessages = key;
  const hostMessages = state.messages.filter(message => message.sender === 'host');
  const cue = hostMessages[hostMessages.length - 1];
  if (cue?.id && cue.id !== lastCue) {
    lastCue = cue.id;
    sessionStorage.setItem(guestKey + ':cue', lastCue);
    $('cue-text').textContent = cue.text;
    $('cue').hidden = false;
  }
  $('messages').replaceChildren(...state.messages.map(message => {
    const line = document.createElement('li');
    const sender = message.sender === 'host' ? 'Host' : 'You';
    line.textContent = sender + ' — ' + message.text;
    return line;
  }));
  $('messages').scrollTop = $('messages').scrollHeight;
}

async function reportCostream(state) {
  if (!costream) return;
  try { render(await api('costream',{method:'POST',data:{id:costream.id,state}})); }
  catch (error) { problem(error); }
}

$('guest-costream-connected').addEventListener('click',()=>void reportCostream('connected'));
$('guest-costream-decline').addEventListener('click',()=>void reportCostream('declined'));

function stop() {
  active = ready = recording = false;
  clearInterval(interval);
  $('call').removeAttribute('src');
  $('cue').hidden = true;
  closeScreen();
  window.dispatchEvent(new CustomEvent('mymio-guest-iso', {detail:{active:false,state:null,api}}));
  $('room').hidden = true;
  $('join').hidden = false;
  $('join').disabled = false;
  $('join').textContent = 'Rejoin backstage';
  $('ready').disabled = false;
  $('ready').textContent = 'My camera and mic are ready';
  $('record').textContent = 'Start local recording';
  $('status').textContent = 'You left the call.';
}

function closeScreen() {
  $('screen-call').removeAttribute('src');
  $('screen-preview').hidden = true;
  $('screen-open').hidden = false;
}

$('screen-open').addEventListener('click', () => {
  if (!active || !screenUrl) return;
  $('screen-call').src = screenUrl;
  $('screen-preview').hidden = false;
  $('screen-open').hidden = true;
});

$('screen-ready').addEventListener('click', async () => {
  try {
    render(await api('presence', {method:'POST', data:{state:'screen_ready'}}));
  } catch (error) { problem(error); }
});

$('screen-stop').addEventListener('click', async () => {
  closeScreen();
  try {
    render(await api('presence', {method:'POST', data:{state:'screen_stopped'}}));
  } catch (error) { problem(error); }
});

async function pulse() {
  if (!active || checkingPresence) return;
  checkingPresence = true;
  try {
    const started = performance.now();
    const state = await api('presence', {method: 'POST', data: { state: 'waiting' }});
    if (active) render(state, performance.now() - started);
  } catch (error) {
    if (error.status === 404) stop();
    problem(error);
  } finally {
    checkingPresence = false;
  }
}

$('join').addEventListener('click', async () => {
  const button = $('join');
  button.disabled = true;
  $('problem').hidden = true;
  try {
    const state = ticket ? await api('room') : await api('join', { method: 'POST', key: invitation });
    if (state.ticket) {
      ticket = state.ticket;
      sessionStorage.setItem(guestKey, ticket);
    }
    if (new URL(state.call_url).origin !== provider) throw new Error('The call link is unavailable.');
    $('call').src = state.call_url;
    $('room').hidden = false;
    button.hidden = true;
    active = true;
    render(state);
    await pulse();
    if (active) interval = setInterval(pulse, 2000);
  } catch (error) {
    button.disabled = false;
    problem(error);
  }
});

$('ready').addEventListener('click', async () => {
  try {
    const state = await api('presence', {method:'POST', data:{state:'ready'}});
    render(state);
  } catch (error) {
    problem(error);
  }
});

$('cue-dismiss').addEventListener('click', () => { $('cue').hidden = true; });

$('leave').addEventListener('click', async () => {
  try {
    await api('presence', {method:'POST', data:{state:'leave'}});
  } catch (error) {
    problem(error);
  } finally {
    stop();
  }
});

$('chat').addEventListener('submit', async event => {
  event.preventDefault();
  const input = $('message');
  const text = input.value;
  try {
    render(await api('messages', {method:'POST', data:{text}}));
    if (input.value === text) input.value = '';
  } catch (error) {
    problem(error);
  }
});

$('consent').addEventListener('change', () => {
  $('record').disabled = !recording && !$('consent').checked;
});

$('record').addEventListener('click', async () => {
  const button = $('record');
  button.disabled = true;
  try {
    if (!recording && !$('consent').checked) return;
    await api('presence', {method:'POST', data:{state:recording ? 'recorded' : 'recording'}});
    recording = !recording;
    $('call').contentWindow.postMessage({record:recording}, provider);
    button.textContent = recording ? 'Stop local recording' : 'Start local recording';
    $('record-state').textContent = recording ?
      'Recording requested. Check the recording indicator in the call.' :
      'If the browser asks where to save the file, choose a location. You can send the file to the host below.';
  } catch (error) {
    problem(error);
  } finally {
    button.disabled = !recording && !$('consent').checked;
  }
});

$('upload').addEventListener('submit', async event => {
  event.preventDefault();
  const file = $('track').files[0];
  if (!file) return;
  const button = event.submitter;
  const progress = $('progress');
  button.disabled = true;
  $('track').disabled = true;
  progress.hidden = false;
  $('problem').hidden = true;
  try {
    const sampled = new Blob([file.slice(0, 65536), file.slice(Math.max(0, file.size - 65536))]);
    const digest = await crypto.subtle.digest('SHA-256', await sampled.arrayBuffer());
    const fingerprint = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
    const start = await api('recording', {method:'POST', data:{filename:file.name, size:file.size, fingerprint}});
    let offset = start.offset;
    while (offset < file.size) {
      const result = await api('recording/' + offset, {method:'PUT', chunk:file.slice(offset, offset + start.chunk_size)});
      if (result.offset <= offset) throw new Error('The transfer paused. Select the same file to resume.');
      offset = result.offset;
      progress.value = 100 * offset / file.size;
    }
    progress.value = 100;
    $('record-state').textContent = 'The host has your recording.';
    $('track').value = '';
  } catch (error) {
    problem(error);
  } finally {
    $('track').disabled = false;
    button.disabled = false;
  }
});

window.addEventListener('pagehide', () => {
  if (active) void fetch('/guest-api/presence', {
    method:'POST', keepalive:true, headers:{'X-Guest-Ticket':ticket,'Content-Type':'application/json'},
    body:JSON.stringify({state:'leave'}),
  }).catch(() => {});
});

if (!/^[A-Za-z0-9_-]{32}$/.test(invitation)) {
  $('join').hidden = true;
  problem(new Error('Open the invitation link the host sent you.'));
}
