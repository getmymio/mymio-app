'use strict';

(() => {
  const byId = id => document.getElementById('episode-guest-script'+id);
  const dock = byId('');
  const reader = byId('-lines');
  const title = byId('-title');
  const scroll = byId('-scroll');
  let api;
  let checked = false;
  let allowed = false;
  let spinning = false;
  let frame;
  let key = '';

  function stopScroll() {
    spinning = false;
    cancelAnimationFrame(frame);
    scroll.textContent = 'Start scroll';
  }

  function reset() {
    stopScroll();
    key = '';
    reader.replaceChildren();
  }

  async function refresh() {
    if (!api || !allowed || !dock.open || checked) return;
    checked = true;
    try {
      const value = await api('episode-script');
      if (!allowed || !dock.open) return;
      title.textContent = `Cue ${value.number} · ${value.title}`;
      const updated = JSON.stringify([value.cue,value.lines]);
      if (key === updated) return;
      reset();
      key = updated;
      const lines = value.lines;
      reader.replaceChildren(...(lines.length ? lines : ['The host has no lines for you in this cue.']).map(line => {
        const p = document.createElement('p');
        p.textContent = line;
        return p;
      }));
      scroll.disabled = lines.length<=1;
      reader.scrollTop = 0;
    } catch (error) {
      reset();
      if (error.status===404 || error.status===403) dock.hidden = true;
      title.textContent = 'Waiting for a shared script from the host.';
    } finally { checked = false; }
  }

  window.addEventListener('mymio-guest-iso', event => {
    api = event.detail?.api;
    allowed = event.detail?.active === true && event.detail?.state?.episode_script_shared === true;
    dock.hidden = !allowed;
    if (allowed) void refresh();
    else { dock.open = false; reset(); }
  });
  dock.addEventListener('toggle', () => {
    if (dock.open) void refresh();
    else stopScroll();
  });
  byId('-top').addEventListener('click', () => {stopScroll();reader.scrollTop = 0;});
  reader.addEventListener('wheel', stopScroll);
  scroll.addEventListener('click', () => {
    if (spinning) return stopScroll();
    if (!allowed || !key) return;
    spinning = true;
    scroll.textContent = 'Pause scroll';
    let previous = performance.now();
    let position = reader.scrollTop;
    const tick = now => {
      if (!spinning) return;
      position += Math.min(55, now-previous)*Number(byId('-speed').value)/1000;
      previous = now;
      reader.scrollTop = position;
      if (position >= reader.scrollHeight-reader.clientHeight) stopScroll();
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  });
})();
