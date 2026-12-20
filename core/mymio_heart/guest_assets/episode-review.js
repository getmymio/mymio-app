(() => {
  const lookup = id => document.getElementById(id);
  const player = lookup('media');
  const status = lookup('status');
  const content = lookup('content');
  const comments = lookup('comments');
  const name = lookup('name');
  const note = lookup('note');
  const submit = lookup('send');
  const identifier = location.pathname.split('/').find(part => /^[a-f0-9]{32}$/.test(part));
  const api = '/episode-review-data/' + identifier;
  let closed = false;
  let occupied = false;
  let timer = null;
  let lastComments = '';

  function stamp(seconds) {
    const whole = Math.max(0, Math.floor(seconds || 0));
    return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
  }

  async function read(path = '', init = {}) {
    const response = await fetch(api + path, {...init, cache: 'no-store', credentials: 'same-origin'});
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(typeof payload.detail === 'string' ? payload.detail : 'The producer’s Mymio could not be reached.');
    }
    return response.json();
  }

  function paint(value) {
    lookup('title').textContent = value.title;
    const snapshot = JSON.stringify(value.comments);
    if (snapshot === lastComments) return;
    lastComments = snapshot;
    const nodes = value.comments.map(item => {
      const row = document.createElement('li');
      row.dataset.resolved = String(item.resolved);
      const time = document.createElement('button');
      time.type = 'button';
      time.textContent = stamp(item.second);
      time.setAttribute('aria-label', 'Jump to ' + stamp(item.second));
      time.addEventListener('click', () => { player.currentTime = item.second; });
      const author = document.createElement('strong');
      author.textContent = item.name;
      const text = document.createElement('p');
      text.textContent = item.text;
      row.append(time,author,text);
      if (item.resolved) {
        const resolved = document.createElement('small');
        resolved.textContent = 'Resolved';
        row.append(resolved);
      }
      return row;
    });
    comments.replaceChildren(...nodes);
  }

  async function refresh() {
    if (closed || document.hidden || occupied) return;
    occupied = true;
    try { paint(await read()); }
    catch (error) {
      status.textContent = error.message;
      if (/expired|removed|unavailable/i.test(error.message)) {
        closed = true;
        clearInterval(timer);
        player.pause();
        player.removeAttribute('src');
        player.load();
        submit.disabled = true;
      }
    } finally { occupied = false; }
  }

  lookup('form').addEventListener('submit', async event => {
    event.preventDefault();
    if (closed || !Number.isFinite(player.currentTime)) return;
    const body = {name:name.value,text:note.value,second:player.currentTime};
    submit.disabled = true;
    try {
      await read('/comments',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      note.value = '';
      status.textContent = 'Comment added at ' + stamp(body.second) + '.';
      paint(await read());
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = closed; }
  });

  player.addEventListener('timeupdate', () => { lookup('at').textContent = stamp(player.currentTime); });

  async function start() {
    if (!identifier) throw new Error('Open the complete link from your producer.');
    const fragment = location.hash.slice(1);
    const result = fragment ? await read('/join',{method:'POST',headers:{'X-Episode-Review':fragment}}) : await read();
    if (fragment) history.replaceState(null,'',location.pathname);
    paint(result);
    status.textContent = 'Play the cut, then leave a comment at the current time.';
    player.src = api + '/video';
    content.hidden = false;
    timer = setInterval(() => void refresh(),6000);
  }
  void start().catch(error => { status.textContent = error.message; });
})();
