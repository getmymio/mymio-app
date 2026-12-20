(() => {
  if (globalThis.MymioChatLensReader) return;
  globalThis.MymioChatLensReader = true;

  const {identify,sameSource,text} = globalThis.MymioChatLensSources;
  const MAX_BATCH = 32;
  const MAX_SCAN = 48;
  const HEARTBEAT_MS = 8000;
  const lifetime = 8 * 60 * 60 * 1000;
  let active = null;

  const adapters = {
    twitch: {
      root: '.chat-scrollable-area__message-container, [data-test-selector="chat-scrollable-area__message-container"], [data-a-target="chat-scroller"], .seventv-chat-list',
      row: '.chat-line__message, [data-a-target="chat-line-message"], .seventv-message',
      author: '[data-a-target="chat-message-username"], [data-a-target="chat-line-message-username"], .chat-author__display-name, .seventv-chat-user-username',
      body: '[data-a-target="chat-line-message-body"], [data-test-selector="chat-line-message-body"], .seventv-chat-message-body',
      fragments: '.text-fragment, .mention-fragment, .chat-line__message--emote img, [data-a-target="chat-message-text"]',
    },
    youtube: {
      root: 'yt-live-chat-item-list-renderer #items',
      row: 'yt-live-chat-text-message-renderer, yt-live-chat-paid-message-renderer, yt-live-chat-membership-item-renderer',
      author: '#author-name',
      body: '#message',
    },
    kick: {
      root: '#chatroom-messages, #chatroom',
      row: '[data-chat-entry], [data-index]',
      author: '.chat-entry-username, [data-testid="chat-entry-username"], button.font-bold, .seventv-chat-user-username',
      authorFallback: 'button[title]',
      body: '.chat-entry-content, [data-testid="chat-entry-content"], .seventv-painted-content, .chat-emote-container, .break-all',
    },
  };

  function chatDocument(source) {
    if (source.platform !== 'youtube' || source.popout) return document;
    const frame = document.querySelector('iframe#chatframe, ytd-live-chat-frame iframe');
    if (!frame || frame.closest('[collapsed], [hidden], [inert]')) return null;
    try {
      const page = frame.contentDocument;
      const embedded = page && identify(page.URL);
      return sameSource(source,embedded) && embedded.popout ? page : null;
    } catch { return null; }
  }

  function readableRoot(source, adapter) {
    const page = chatDocument(source);
    const scope = page?.querySelector(adapter.root);
    if (!scope || scope.closest('[hidden], [inert], [aria-hidden="true"]') || !scope.getClientRects().length) return null;
    return scope;
  }

  function bodyText(node) {
    if (!node) return '';
    const parts = [];
    const stack = [node];
    let count = 0;
    while (stack.length && count++ < 100) {
      const item = stack.pop();
      if (item.nodeType === Node.TEXT_NODE) {
        parts.push(item.data.slice(0,520));
        continue;
      }
      if (item.nodeType !== Node.ELEMENT_NODE || item.hidden || item.getAttribute('aria-hidden') === 'true'
          || ['STYLE','SCRIPT','TEMPLATE','NOSCRIPT'].includes(item.tagName)) continue;
      if (item.tagName === 'IMG') parts.push(` ${text(item.getAttribute('alt'),32)} `);
      else {
        for (let i = Math.min(item.childNodes.length, 70) - 1; i >= 0; i--) stack.push(item.childNodes[i]);
      }
    }
    return text(parts.join(''),500);
  }

  function messageRole(row, author, source, user) {
    if (source.platform === 'youtube') {
      const role = author.getAttribute('type') || row.getAttribute('author-type');
      if (role === 'owner') return 'streamer';
      if (role === 'moderator') return 'moderator';
    } else {
      const selector = source.platform === 'twitch'
        ? 'img.chat-badge, [data-a-target="chat-badge"] img'
        : '.badge-tooltip img, .base-badge img';
      const badges = Array.from(row.querySelectorAll(selector), badge => text(badge.getAttribute('alt'),32).toLowerCase());
      if (badges.includes('broadcaster') || (source.platform === 'kick' && user.toLowerCase() === source.channel)) return 'streamer';
      if (badges.includes('moderator')) return 'moderator';
    }
    return 'viewer';
  }

  function readRow(row, instance) {
    const {adapter,source} = instance;
    if (row.hasAttribute('is-deleted') || row.closest('[hidden], [aria-hidden="true"]') || row.querySelector(adapter.row)) return null;
    const author = row.querySelector(adapter.author) || (adapter.authorFallback && row.querySelector(adapter.authorFallback));
    if (!author) return null;
    const user = text(author.textContent || author.getAttribute('title'),80);
    let message = bodyText(row.querySelector(adapter.body));
    if (!message && adapter.fragments) {
      message = text(Array.from(row.querySelectorAll(adapter.fragments)).slice(0,36).map(bodyText).join(' '),500);
    }
    if (!user || !message || /^(?:\(deleted\)|deleted by a moderator)$/i.test(message)) return null;

    // A virtual list can re-use the same DOM element for a newer message.
    // Keep native message IDs only for deduplication inside this reader.
    const native = row.dataset.messageId || row.dataset.chatEntry || (source.platform === 'youtube' ? row.id : '');
    const signature = `${user}\n${message}`;
    const identity = (native && native !== 'true' && native !== 'false' && native.length <= 256) ? native : '';
    if (instance.seenRows.get(row) === signature || (identity && instance.seenIds.has(identity))) return null;
    instance.seenRows.set(row, signature);
    if (identity) {
      instance.seenIds.add(identity);
      if (instance.seenIds.size > 350) instance.seenIds.delete(instance.seenIds.values().next().value);
    }
    return {id: crypto.randomUUID(), user, text: message, role: messageRole(row,author,source,user), timestamp: new Date().toISOString()};
  }

  function trackScope(instance, root) {
    if (root === instance.root) return;
    instance.observer.disconnect();
    instance.root = root;
    instance.dirty = true;
    if (root) instance.observer.observe(root, {childList:true, subtree:true, characterData:true});
    else instance.pending = [];
  }

  function close(instance, reason, notify = false) {
    if (active !== instance) return;
    active = null;
    clearInterval(instance.timer);
    instance.observer.disconnect();
    instance.pending = [];
    if (notify) void chrome.runtime.sendMessage({type:'chat-lens-tab-ended', sessionId:instance.sessionId, reason}).catch(()=>{});
  }

  async function send(instance, reading, now) {
    instance.sending = true;
    instance.lastSent = now;
    instance.lastReading = reading;
    const messages = reading ? instance.pending.splice(0,MAX_BATCH) : [];
    try {
      const result = await chrome.runtime.sendMessage({type:'chat-lens-batch', sessionId:instance.sessionId, reading, messages});
      if (result?.stopped) close(instance,'stopped');
      else if (result?.retry && active === instance) {
        instance.pending = [...messages,...instance.pending].slice(-MAX_BATCH);
        instance.retryAt = Date.now() + Math.min(8000,Number(result.retryAfterMs)||3000);
      }
    } catch {
      if (active === instance) close(instance,'stopped');
    } finally { instance.sending = false; }
  }

  function tick(instance) {
    if (active !== instance) return;
    const now = Date.now();
    if (!sameSource(instance.source,identify(location.href)) || now - instance.startedAt >= lifetime) {
      close(instance,'changed',true);
      return;
    }

    const root = readableRoot(instance.source,instance.adapter);
    const reading = Boolean(root);
    const initial = !instance.root;
    trackScope(instance,root);
    if (root && instance.dirty) {
      instance.dirty = false;
      const rows = root.querySelectorAll(instance.adapter.row);
      for (let index = Math.max(0,rows.length - (initial ? 8 : MAX_SCAN)); index < rows.length; index++) {
        const item = readRow(rows[index],instance);
        if (item) instance.pending.push(item);
      }
      instance.pending = instance.pending.slice(-MAX_BATCH);
    }
    if (!instance.sending && now >= instance.retryAt && (instance.pending.length || instance.lastReading !== reading || now - instance.lastSent >= HEARTBEAT_MS)) {
      void send(instance,reading,now);
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'chat-lens-start-reader') {
      const source = identify(location.href);
      if (!sameSource(source,message.source)) { respond({started:false}); return; }
      if (active) close(active,'restarted');
      const instance = {sessionId:message.sessionId, source, adapter:adapters[source.platform], startedAt:Date.now(), root:null,
        dirty:true, sending:false, lastSent:0, lastReading:null, retryAt:0, seenRows:new WeakMap(), seenIds:new Set(), pending:[]};
      instance.observer = new MutationObserver(() => {instance.dirty = true;});
      instance.timer = setInterval(() => tick(instance),1050);
      active = instance;
      respond({started:true});
      tick(instance);
    } else if (message?.type === 'chat-lens-stop-reader') {
      if (active?.sessionId === message.sessionId) close(active,'stopped');
      respond({stopped:true});
    }
  });
  window.addEventListener('pagehide', () => {if (active) close(active,'changed',true);});
})();
