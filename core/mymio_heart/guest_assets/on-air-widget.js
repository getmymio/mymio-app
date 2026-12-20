'use strict';

const kind = window.location.pathname.split('/').filter(Boolean).pop();
const card = document.querySelector('#widget');
const make = (tag, className) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  return element;
};
const heading = make('h1');
const detail = make('p');
const content = make('div');
const platformNames = {twitch:'Twitch',youtube:'YouTube',kick:'Kick'};
const integer = new Intl.NumberFormat();
const meters = new Map();
let scriptClock = null;
let wallClock;
let frame;
card.dataset.kind = kind;
card.append(heading,detail,content);

function clock() {
  if (!scriptClock || card.hidden) return;
  const elapsed = performance.now()-scriptClock.loaded;
  const timer = scriptClock.value;
  const left = timer.paused_ms ?? (timer.ends_at_ms === null ? timer.duration_seconds*1000 : timer.ends_at_ms-scriptClock.server-elapsed);
  let result = timer.finish_text;
  if (left > 0) {
    const seconds = Math.ceil(left/1000);
    const hours = Math.floor(seconds/3600);
    const minutes = Math.floor(seconds/60)%60;
    const part = value => String(value).padStart(2,'0');
    result = (hours ? hours+':' : '')+part(minutes)+':'+part(seconds%60);
  }
  if (content.textContent !== result) content.textContent = result;
}

function localTime() {
  if (card.hidden || !wallClock) return;
  const value = wallClock.format(new Date());
  if (content.textContent !== value) content.textContent = value;
}

function meterLines(levels, history) {
  for (const [role, row] of meters) {
    if (!(role in levels) || row.history !== history) {
      row.line.remove();
      meters.delete(role);
    }
  }
  for (const [role, signal] of Object.entries(levels)) {
    if (!meters.has(role)) {
      const line = make('div','meter');
      const label = make('strong');
      const track = history ? document.createElementNS('http://www.w3.org/2000/svg','svg') : make('div','track');
      let fill;
      if (history) {
        track.setAttribute('viewBox','0 0 48 20');
        track.setAttribute('preserveAspectRatio','none');
        track.classList.add('trace');
        fill = document.createElementNS('http://www.w3.org/2000/svg','polyline');
        fill.setAttribute('stroke','currentColor');
        fill.setAttribute('stroke-width','1.5');
        fill.setAttribute('vector-effect','non-scaling-stroke');
        fill.setAttribute('fill','none');
      } else fill = make('div','fill');
      const number = make('span');
      track.append(fill);
      line.append(label,track,number);
      content.append(line);
      meters.set(role,{line,label,fill,number,history,points:[]});
    }
    const item = meters.get(role);
    item.label.textContent = signal.label;
    item.number.textContent = signal.db.toFixed(1)+' dB';
    const level = Math.max(0,Math.min(1,(signal.db+65)/65));
    if (history) {
      item.points.push(level);
      if (item.points.length>48) item.points.shift();
      item.fill.setAttribute('points',item.points.map((value,index)=>(48-item.points.length+index)+','+(19-value*18)).join(' '));
    } else item.fill.style.transform = 'scaleX('+level+')';
  }
}

let prior = '';
function render(row) {
  card.hidden = !row.visible;
  if (!row.visible) {
    meters.clear();
    scriptClock = null;
    prior = '';
    content.replaceChildren();
    return;
  }
  const design = row.design;
  card.className = 'widget '+design.theme+' '+design.align;
  card.style.setProperty('--accent',design.accent);
  card.style.setProperty('--scale',String(design.scale/100));
  const title = row.countdown?.title || row.track?.title || design.title;
  const body = row.track?.phase==='paused' ? 'Paused' : design.subtitle;
  if (heading.textContent!==title) heading.textContent = title;
  if (detail.textContent!==body) detail.textContent = body;
  heading.hidden = !title;
  detail.hidden = !body;
  if (kind==='countdown') {
    content.className = 'clock';
    scriptClock = {loaded:performance.now(),server:row.server_ms,value:row.countdown};
    clock();
  } else if (kind==='clock') {
    content.className = 'clock';
    wallClock = new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit',second:'2-digit',hourCycle:row.clock_format==='12-hour'?'h12':'h23'});
    localTime();
  } else if (kind==='levels') meterLines(row.levels,design.meter_style==='history');
  else if (kind==='viewers') {
    const next = JSON.stringify(row.counts);
    if (next===prior) return;
    prior = next;
    const list = make('ul','viewer-list');
    for (const [platform,count] of Object.entries(row.counts)) {
      const item = make('li'), label = make('span'), value = make('strong');
      label.textContent = platformNames[platform] || platform;
      value.textContent = integer.format(count);
      item.append(label,value);
      list.append(item);
    }
    content.replaceChildren(list);
  }
}

function refresh() {
  const delay = kind==='levels' && !card.hidden ? 230 : kind==='viewers' ? 2400 : 850;
  return sleepPoll(delay);
}

async function sleepPoll(delay) {
  if (document.hidden) {
    frame = setTimeout(refresh,1800);
    return;
  }
  try {
    const res = await fetch(location.pathname+'/state',{cache:'no-store',signal:AbortSignal.timeout(6500)});
    render(res.ok ? await res.json() : {visible:false});
  } catch {
    render({visible:false});
  }
  frame = setTimeout(refresh,delay);
}

void refresh();
if (kind==='countdown') setInterval(clock,100);
if (kind==='clock') setInterval(localTime,250);
window.addEventListener('pagehide',() => clearTimeout(frame));
