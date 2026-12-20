'use strict';

const byId = id => document.getElementById(id);
const hash = location.hash.slice(1);
const storageKey = `mymio-episode-producer:${hash}`;
let ticket = sessionStorage.getItem(storageKey);
let state;
let timer;
let busy = false;
let scrolling = false;
let frame;
let readerKey = '';

async function call(path, {method = 'GET', body, key = ticket} = {}) {
  const headers = {'X-Producer-Ticket':key || ''};
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`/producer-api/${path}`, {method, headers, cache:'no-store',
    signal:AbortSignal.timeout(8500), body:body ? JSON.stringify(body) : undefined});
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(typeof data?.detail==='string' ? data.detail : 'Could not reach the Mymio computer.'), {status:res.status});
  return data;
}

function stopScroll() {
  scrolling = false;
  cancelAnimationFrame(frame);
  byId('scroll').textContent = 'Start scroll';
}

function render(next) {
  state = next;
  byId('sign-in').hidden = true;
  byId('desk').hidden = false;
  byId('failure').hidden = true;
  byId('show').textContent = `${next.show} · ${next.producer}`;
  byId('active-label').textContent = next.active ? 'Current cue' : 'First cue preview';
  byId('current-title').textContent = next.title;
  byId('position').textContent = `Cue ${next.number} of ${next.total}`;
  byId('previous').disabled = !next.can_operate || !next.can_move || next.number <= 1;
  byId('next').disabled = !next.can_operate || !next.can_move || next.number >= next.total;
  byId('controls-note').textContent = next.can_operate ? next.can_move ? 'Cue changes update the show’s private script.' :
    'Cue controls are available once the host starts the show with automatic OBS scene switching off.' : 'View-only access';
  const key = JSON.stringify([next.cue,next.lines]);
  if (key !== readerKey) {
    stopScroll();
    readerKey = key;
    byId('lines').replaceChildren(...(next.lines.length ? next.lines : ['This cue has no shared script.']).map(line => {
      const p = document.createElement('p');
      p.textContent = line;
      return p;
    }));
    byId('lines').scrollTop = 0;
  }
  byId('scroll').disabled = !next.lines.length;
  byId('guests').replaceChildren(...(next.guests.length ? next.guests.map(guest => {
    const li = document.createElement('li');
    const name = document.createElement('strong');
    const status = document.createElement('span');
    name.textContent = guest.name;
    status.textContent = guest.recording === 'recording' ? 'Recording' : guest.recording === 'uploading' ? 'Sending take' :
      guest.ready ? 'Ready' : guest.connected ? 'Backstage' : 'Away';
    li.append(name,status);
    return li;
  }) : [Object.assign(document.createElement('li'), {textContent:'No active guests.'})]));
  const media = byId('media');
  const old = new Map([...media.children].map(node => [node.dataset.item,node]));
  const mediaIds = new Set(next.media.map(item => item.id));
  for (const stale of [...media.children]) if (!mediaIds.has(stale.dataset.item)) stale.remove();
  for (const item of next.media) {
    const existing = old.get(item.id);
    const li = existing || document.createElement('li');
    if (!existing) {
      li.dataset.item = item.id;
      const label = document.createElement('strong');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Stage';
      button.addEventListener('click', () => void stage(item.id));
      li.append(label,button);
      media.append(li);
    }
    li.firstChild.textContent = item.label;
    li.lastChild.setAttribute('aria-label', `Stage ${item.label}`);
    li.lastChild.disabled = !next.can_operate || !next.active;
  }
  if (!next.media.length && !media.children.length) media.append(Object.assign(document.createElement('li'), {textContent:'No sources on the media board.'}));
}

function fail(error) {
  byId('failure').textContent = error.message || 'The desk could not connect.';
  byId('failure').hidden = false;
  if (error.status === 404 || error.status === 403) {
    clearInterval(timer);
    stopScroll();
    byId('desk').hidden = true;
    byId('lines').replaceChildren();
    sessionStorage.removeItem(storageKey);
    ticket = null;
  }
}

async function check() {
  if (busy) return;
  busy = true;
  try {render(await call('desk'));} catch (error) {fail(error);}
  finally {busy = false;}
}

async function start() {
  if (busy) return;
  if (!/^[A-Za-z0-9_-]{32}$/.test(hash)) {
    fail(new Error('Open the private producer invitation provided by the host.'));
    return;
  }
  busy = true;
  byId('sign-in').disabled = true;
  try {
    const data = ticket ? await call('desk') : await call('join',{method:'POST',key:hash});
    if (data.ticket) {
      ticket = data.ticket;
      sessionStorage.setItem(storageKey,ticket);
    }
    render(data);
    clearInterval(timer);
    timer = setInterval(check,2200);
  } catch (error) {fail(error);}
  finally {busy = false;byId('sign-in').disabled = false;}
}

async function move(action) {
  if (busy || !state?.can_move) return;
  busy = true;
  try {render(await call('cue',{method:'POST',body:{action,revision:state.revision}}));}
  catch (error) {fail(error);}
  finally {busy = false;}
}

async function stage(item) {
  if (busy) return;
  busy = true;
  try {
    await call('media',{method:'POST',body:{item}});
    byId('action-note').textContent = 'Media cue staged for the host.';
  } catch (error) {fail(error);}
  finally {busy = false;}
}

byId('sign-in').addEventListener('click',start);
byId('previous').addEventListener('click',() => void move('previous'));
byId('next').addEventListener('click',() => void move('next'));
byId('top').addEventListener('click',() => {stopScroll();byId('lines').scrollTop = 0;});
byId('lines').addEventListener('wheel',stopScroll);
byId('scroll').addEventListener('click',() => {
  if (scrolling) {stopScroll();return;}
  const reader = byId('lines');
  let prior = performance.now();
  let position = reader.scrollTop;
  scrolling = true;
  byId('scroll').textContent = 'Pause scroll';
  function tick(now) {
    if (!scrolling) return;
    position += Math.min(80,now-prior) * Number(byId('speed').value) / 1000;
    prior = now;
    reader.scrollTop = position;
    if (position >= reader.scrollHeight-reader.clientHeight) stopScroll();
    else frame = requestAnimationFrame(tick);
  }
  frame = requestAnimationFrame(tick);
});
if (ticket) void start();
