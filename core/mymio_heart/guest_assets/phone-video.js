(() => {
  const origin = 'https://vdo.ninja';
  const base = '/api/phone-camera/output';
  const preview = new URLSearchParams(location.search).get('view') === 'preview';
  const mode = preview ? 'preview' : 'program';
  const status = document.querySelector('#status');
  const viewport = document.querySelector('#viewport');
  let frame = null;
  let current = null;
  let asked = '';
  let sequence = 0;
  let since = 0;
  let receivedAt = 0;
  let reportAt = 0;
  let lastProbe = 0;
  let reading = false;
  let failed = false;
  let rejected = '';

  function takeKey(value) { return `${value?.id??''}/${value?.take??0}`; }

  function note(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  function report(hasFrame) {
    if (!current?.id) return;
    const data = {identifier:current.id,mode,has_frame:hasFrame,take:current.take};
    reportAt = performance.now();
    void fetch(base + '/health',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-Mymio-Phone-Camera':'1'},
      body:JSON.stringify(data)}).catch(() => {});
  }

  function showFailure() {
    if (frame) frame.dataset.waiting = '';
    receivedAt = 0;
    if (!preview) rejected = takeKey(current);
    if (!failed) report(false);
    failed = true;
    if (preview) note('Waiting for a picture. Check the camera tab on your phone.');
  }

  function setSource(value) {
    current = value;
    frame?.remove();
    frame = null;
    asked = '';
    since = performance.now();
    receivedAt = reportAt = lastProbe = 0;
    failed = false;
    if (!value.source) return;
    const url = new URL(value.source);
    if (url.origin !== origin || url.searchParams.get('view') !== value.stream) return;
    frame = document.createElement('iframe');
    frame.title = 'Phone camera feed';
    frame.referrerPolicy = 'no-referrer';
    frame.allow = 'autoplay https://vdo.ninja';
    frame.allowFullscreen = false;
    frame.dataset.waiting = '';
    frame.src = url.href;
    viewport.append(frame);
  }

  async function poll() {
    if (reading) return;
    reading = true;
    try {
      const response = await fetch(base+'/state?mode='+mode,{cache:'no-store',signal:AbortSignal.timeout(2500)});
      if (!response.ok) throw new Error();
      const value = await response.json();
      document.body.dataset.framing = ['auto','landscape','portrait'].includes(value.framing) ? value.framing : 'auto';
      document.body.dataset.rotation = String([-90,0,90,180].includes(value.rotation) ? value.rotation : 0);
      document.body.dataset.fallback = value.fallback === 'card' ? 'card' : 'blank';
      if (!preview && value.source && rejected === takeKey(value)) {
        frame?.remove();
        frame = null;
        current = value;
        report(false);
        return;
      }
      if (current?.source !== value.source || takeKey(current) !== takeKey(value)) setSource(value);
      if (!frame) {
        if (preview) note(value.paired ? 'Start the camera on the paired phone.' : 'Pair a phone to open a private preview.');
        else note(value.fallback === 'card' ? 'Phone camera rejoining' : '');
        return;
      }
      if (!receivedAt && preview && !failed) note('Connecting to the phone camera…');
      const now = performance.now();
      if (now - (receivedAt || since) > 11500) showFailure();
      if (now - lastProbe >= (receivedAt ? 4200 : 1600) && (preview || !failed)) {
        asked = 'mymio-frame-' + ++sequence;
        lastProbe = now;
        frame.contentWindow?.postMessage({getVideoFrame:true,streamID:value.stream,cib:asked},origin);
      }
    } catch {
      if (frame) showFailure();
      setSource({id:null,source:null});
      document.body.dataset.fallback = 'blank';
      note(preview ? 'Mymio could not check the camera. Retrying…' : '');
    } finally { reading = false; }
  }

  addEventListener('message', event => {
    if (!frame || event.origin !== origin || event.source !== frame.contentWindow || !current?.stream) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.action === 'push-connection' && data.value === false && data.streamID === current.stream) {
      showFailure();
      return;
    }
    if (data.cib !== asked || !asked || data.imageType !== 'png' || !(data.imageData instanceof Blob) || data.imageData.size === 0) return;
    if (!preview && failed) return;
    const wasReady = receivedAt !== 0;
    receivedAt = performance.now();
    delete frame.dataset.waiting;
    failed = false;
    note('');
    if (preview && (!wasReady || receivedAt - reportAt > 5000)) report(true);
  });

  void poll();
  setInterval(() => void poll(),1000);
})();
