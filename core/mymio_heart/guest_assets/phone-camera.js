(() => {
  const pairButton = document.querySelector('#pair');
  const startButton = document.querySelector('#start');
  const stopButton = document.querySelector('#stop');
  const publisher = document.querySelector('#publisher');
  const status = document.querySelector('#status');
  const base = '/phone-camera-api';
  const origin = 'https://vdo.ninja';
  let invite = location.hash.slice(1);
  let microphone = false;
  let sending = false;
  let busy = false;
  let timer = null;

  async function call(path, method = 'GET', init = {}) {
    const response = await fetch(base + path, {method, cache:'no-store', credentials:'same-origin', ...init});
    const value = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(typeof value.detail === 'string' ? value.detail : 'The host could not be reached.');
      error.status = response.status;
      throw error;
    }
    return value;
  }

  function presence(action, keepalive = false) {
    return call('/presence', 'POST', {headers:{'Content-Type':'application/json'}, body:JSON.stringify({action}), keepalive});
  }

  function stopLocal() {
    sending = false;
    clearInterval(timer);
    publisher.replaceChildren();
    publisher.hidden = true;
    stopButton.hidden = true;
    startButton.hidden = false;
  }

  function paired(value) {
    microphone = value.microphone === true;
    pairButton.hidden = true;
    startButton.hidden = false;
    status.textContent = microphone ? 'Ready. Start the camera and allow access to your camera and microphone.' :
      'Ready. Start the camera and allow camera access when asked. Your microphone is off.';
  }

  async function pulse() {
    if (!sending || busy) return;
    try {
      const active = await presence('pulse');
      if (!sending) return;
      if (!active.active) {
        await presence('start');
        if (sending) status.textContent = 'Reconnected to the host. The camera returns to private preview.';
      } else {
        status.textContent = active.on_air ? 'Camera on screen. Keep this browser tab open.' :
          'Sharing to the host’s private preview. Keep your phone awake and this tab open.';
      }
    } catch (reason) {
      if (reason.status === 404 || reason.status === 403) {
        stopLocal();
        startButton.hidden = true;
        status.textContent = reason.message;
      } else if (sending) {
        status.textContent = 'Trying to reconnect to the host. If it continues, stop and start the camera again.';
      }
    }
  }

  pairButton.addEventListener('click', async () => {
    pairButton.disabled = true;
    try {
      const value = await call('/join','POST',{headers:{'X-Mymio-Phone-Invite':invite}});
      history.replaceState(null,'',location.pathname);
      invite = '';
      paired(value);
    } catch (reason) {
      status.textContent = reason.message;
      if (reason.status === 404) pairButton.hidden = true;
    } finally { pairButton.disabled = false; }
  });

  startButton.addEventListener('click', async () => {
    if (busy) return;
    busy = startButton.disabled = true;
    status.textContent = 'Opening the camera…';
    try {
      const value = await presence('start');
      const url = new URL(value.publisher);
      if (url.origin !== origin || !url.searchParams.has('push')) throw new Error('The camera link could not be verified.');
      const frame = document.createElement('iframe');
      frame.title = 'Your private camera sender';
      frame.referrerPolicy = 'no-referrer';
      frame.allow = 'camera https://vdo.ninja; autoplay https://vdo.ninja' + (microphone ? '; microphone https://vdo.ninja' : '');
      frame.src = url.href;
      publisher.replaceChildren(frame);
      publisher.hidden = false;
      startButton.hidden = true;
      stopButton.hidden = false;
      status.textContent = 'Allow camera access and keep this browser tab open.';
      sending = true;
      clearInterval(timer);
      timer = setInterval(() => void pulse(),4000);
    } catch (reason) {
      status.textContent = reason.message;
      if (reason.status === 404) startButton.hidden = true;
    } finally { busy = startButton.disabled = false; }
  });

  stopButton.addEventListener('click', async () => {
    stopLocal();
    startButton.disabled = true;
    status.textContent = 'Camera stopped. You can start it again when ready.';
    try { await presence('stop'); }
    catch (reason) { if (reason.status === 404) startButton.hidden = true; }
    finally { startButton.disabled = false; }
  });

  addEventListener('pagehide', () => {
    if (sending) {
      stopLocal();
      void presence('stop',true).catch(() => {});
    }
  });

  if (!window.isSecureContext) {
    status.textContent = 'Open the HTTPS link from your host to use your phone camera.';
  } else if (/^[A-Za-z0-9_-]{32}$/.test(invite)) {
    pairButton.hidden = false;
    status.textContent = 'Ready to pair. This invitation works once.';
  } else {
    void call('/state').then(paired).catch(() => {
      status.textContent = 'Scan a new code from Mymio to pair this phone.';
    });
  }
})();
