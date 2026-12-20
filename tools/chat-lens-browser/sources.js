(() => {
  if (globalThis.MymioChatLensSources) return;

  const notChannels = new Set(['browse', 'clips', 'dashboard', 'directory', 'downloads', 'following', 'login',
    'moderator', 'popout', 'search', 'settings', 'signup', 'subscriptions', 'turbo', 'videos']);
  const channelName = /^[a-z0-9_-]{2,40}$/i;
  const videoId = /^[a-zA-Z0-9_-]{11}$/;

  function identify(href) {
    let url;
    try { url = new URL(href); } catch { return null; }
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    const host = url.hostname;
    const parts = url.pathname.split('/').filter(Boolean);
    if (host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com') {
      const format = parts[0];
      if (!(parts.length === 1 && (format === 'watch' || format === 'live_chat')) && !(parts.length === 2 && format === 'live')) return null;
      const channel = format === 'live' ? parts[1] : url.searchParams.get('v');
      return videoId.test(channel ?? '') ? {platform:'youtube', channel, popout:format === 'live_chat'} : null;
    }
    let platform;
    if (host === 'www.twitch.tv' || host === 'twitch.tv') platform = 'twitch';
    else if (host === 'kick.com' || host === 'www.kick.com') platform = 'kick';
    else return null;
    const popupPath = parts.length === 3 && parts[0] === 'popout' && parts[2] === 'chat';
    const kickChatroom = platform === 'kick' && parts.length === 2 && parts[1] === 'chatroom';
    const channel = (popupPath ? parts[1] : parts[0])?.toLowerCase();
    if (!(popupPath || kickChatroom || parts.length === 1) || !channelName.test(channel ?? '') || notChannels.has(channel)) return null;
    return {platform, channel, popout:popupPath || kickChatroom};
  }

  const sameSource = (left, right) => Boolean(left && right && left.platform === right.platform && left.channel === right.channel);
  const text = (value, length) => Array.from(String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/gu, ' ').trim()).slice(0,length).join('');

  globalThis.MymioChatLensSources = {identify, sameSource, text};
})();
