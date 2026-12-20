'use strict';

const stage = document.getElementById('stage');
const provider = 'https://vdo.ninja';
const cards = new Map();

function updateVolume(card) {
  card.video.contentWindow?.postMessage({volume:card.volume / 100}, provider);
}

function update(state) {
  const layout = ['grid','solo','screen'].includes(state.layout) ? state.layout : 'grid';
  const feeds = Array.isArray(state.feeds) ? state.feeds : [];
  const present = new Set();
  stage.dataset.layout = layout;
  stage.dataset.count = String(feeds.filter(feed => feed.visible !== false).length);
  feeds.forEach((feed, index) => {
    let source;
    try {
      source = new URL(feed.source);
      if (source.origin !== provider) return;
    } catch { return; }
    present.add(feed.id);
    let card = cards.get(feed.id);
    if (!card) {
      const frame = document.createElement('div');
      const video = document.createElement('iframe');
      const caption = document.createElement('div');
      const name = document.createElement('strong');
      const title = document.createElement('small');
      card = {frame, video, name, title, volume: feed.volume};
      frame.className = 'guest-feed ' + (feed.kind === 'screen' ? 'guest-screen' : 'guest-camera');
      video.title = feed.kind === 'screen' ? 'Guest screen' : 'On-air guest';
      video.allow = 'autoplay https://vdo.ninja';
      video.referrerPolicy = 'no-referrer';
      video.addEventListener('load', () => updateVolume(card));
      source.searchParams.set('volume', String(feed.volume));
      video.src = source.href;
      caption.className = 'guest-caption';
      caption.append(name, title);
      frame.append(video, caption);
      stage.append(frame);
      cards.set(feed.id, card);
    }
    card.frame.classList.toggle('guest-wide', layout === 'grid' && feeds.length === 3 && index === 2);
    card.frame.classList.toggle('guest-audio-only', feed.visible === false);
    card.frame.setAttribute('aria-hidden', feed.visible === false ? 'true' : 'false');
    card.frame.style.order = String(index);
    card.name.textContent = feed.name + (feed.kind === 'screen' ? ' · Screen' : '');
    card.title.textContent = feed.title || '';
    card.title.hidden = !feed.title;
    if (card.volume !== feed.volume) {
      card.volume = feed.volume;
      updateVolume(card);
    }
  });
  for (const [id, card] of cards) {
    if (!present.has(id)) {
      cards.delete(id);
      card.frame.remove();
    }
  }
}

async function refresh() {
  try {
    const response = await fetch(location.pathname + '/state', {cache:'no-store', signal:AbortSignal.timeout(2500)});
    if (!response.ok) throw new Error();
    update(await response.json());
  } catch {
    update({feeds:[]});
  } finally {
    setTimeout(refresh, 800);
  }
}
void refresh();
