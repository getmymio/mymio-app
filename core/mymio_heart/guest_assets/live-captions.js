'use strict';

const box = document.getElementById('caption');
const layout = document.getElementById('captions');

async function tick() {
  try {
    const response = await fetch('/api/production/captions/output/state', {cache:'no-store', signal:AbortSignal.timeout(1800)});
    if (!response.ok) throw new Error('Caption feed unavailable');
    const {text, position} = await response.json();
    const value = typeof text === 'string' ? text : '';
    if (box.textContent !== value) box.textContent = value;
    box.hidden = !value;
    layout.classList.toggle('top', position === 'top');
  } catch {
    box.hidden = true;
  } finally {
    setTimeout(tick, 350);
  }
}

void tick();
