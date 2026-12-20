'use strict';

(() => {
  const room = document.getElementById('room');
  if (!room) return;

  const panel = document.createElement('details');
  panel.className = 'guest-iso';
  panel.innerHTML = '<summary>Separate recording <span id="iso-badge"></span></summary>' +
    '<p>With your permission, this page records your selected devices when the host arms recording and puts you on screen. It sends the finished take to the host.</p>' +
    '<label><input id="iso-consent" type="checkbox"> Allow a separate recording for this show</label>' +
    '<div class="bar"><label>Capture <select id="iso-mode"><option value="video">Camera and microphone</option><option value="audio">Microphone only</option></select></label>' +
    '<button id="iso-check" type="button" disabled>Check devices and storage</button></div>' +
    '<div id="iso-devices" class="bar" hidden><label>Recording microphone <select id="iso-mic"></select></label>' +
    '<label id="iso-camera-field">Recording camera <select id="iso-camera"></select></label></div>' +
    '<p id="iso-notice" role="status"></p><ol id="iso-takes" aria-label="Separate recordings"></ol>';
  room.append(panel);
  const get = suffix => panel.querySelector('#iso-' + suffix);
  const {consent,mode,notice,badge,mic,camera} = Object.fromEntries(
    ['consent','mode','notice','badge','mic','camera'].map(name=>[name,get(name)])
  );
  const limit = 2 * 1024 ** 3;
  const minFree = 64 * 1024 ** 2;
  let dbPromise;
  let state;
  let api;
  let preflight;
  let activeCapture;
  let starting = false;
  let lastUpdate = 0;
  let watchdog;
  let latency = 0;
  let sending = '';
  let retryTimer;
  let retryCount = 0;
  let inFlightReport = '';
  const rememberedSlot = 'mymio-iso-slot:'+location.hash.slice(1);
  const oldSlot = sessionStorage.getItem(rememberedSlot);
  if (oldSlot) state={slot:oldSlot,active:false,desired:false};

  function database() {
    if (!dbPromise) dbPromise = new Promise((resolve,reject)=>{
      const request = indexedDB.open('mymio-guest-recordings',1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('takes',{keyPath:'id'}).createIndex('slot','slot');
        request.result.createObjectStore('parts');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error=>{dbPromise=undefined;throw error;});
    return dbPromise;
  }

  async function transaction(names, mode, work) {
    const db = await database();
    return new Promise((resolve,reject)=>{
      const tx = db.transaction(names,mode);
      const result = work(tx);
      tx.oncomplete = () => resolve(result?.result);
      tx.onabort = () => reject(tx.error ?? new Error('Local recording storage stopped.'));
      tx.onerror = () => reject(tx.error ?? new Error('Local recording storage failed.'));
    });
  }

  function saveTake(take) {
    return transaction('takes','readwrite',tx=>tx.objectStore('takes').put(take));
  }

  function appendPart(take,part) {
    return transaction(['takes','parts'],'readwrite',tx=>{
      tx.objectStore('parts').add(part,[take.id,take.parts-1]);
      tx.objectStore('takes').put(take);
    });
  }

  function readPart(take,index) {
    return transaction('parts','readonly',tx=>tx.objectStore('parts').get([take.id,index]));
  }

  async function removeTake(take) {
    return transaction(['takes','parts'],'readwrite',tx=>{
      tx.objectStore('parts').delete(IDBKeyRange.bound([take.id,0],[take.id,Number.MAX_SAFE_INTEGER]));
      tx.objectStore('takes').delete(take.id);
    });
  }

  function slotTakes() {
    return state?.slot ? transaction('takes','readonly',
      tx=>tx.objectStore('takes').index('slot').getAll(state.slot)) : Promise.resolve([]);
  }

  async function report(payload) {
    if (!api) return;
    const signature = JSON.stringify(payload);
    if (signature === inFlightReport) return;
    inFlightReport = signature;
    try { await api('iso/status',{method:'POST',data:payload}); }
    catch { if (inFlightReport === signature) inFlightReport = ''; }
  }

  function say(text,status='') {
    notice.textContent = text;
    badge.textContent = status ? ' · ' + status : '';
  }

  function pickDevices(devices, type, field, title) {
    const selected = field.value;
    const list = devices.filter(device=>device.kind===type && device.deviceId);
    field.replaceChildren(new Option('System default',''), ...list.map((device,index)=>new Option(device.label || title + ' ' + (index+1), device.deviceId)));
    if ([...field.options].some(item=>item.value===selected)) field.value = selected;
  }

  function captureRequest() {
    return {audio:{deviceId:mic.value ? {exact:mic.value} : undefined,channelCount:1,echoCancellation:true},
      video:mode.value==='video' ? {deviceId:camera.value ? {exact:camera.value} : undefined,
        width:{ideal:1280},height:{ideal:720},frameRate:{ideal:30,max:30}} : false};
  }

  function stopTracks(stream) {
    stream?.getTracks().forEach(track=>track.stop());
  }

  function mimeType(video) {
    const formats = video ? ['video/webm;codecs=vp8,opus','video/webm','video/mp4']
      : ['audio/webm;codecs=opus','audio/webm','audio/ogg;codecs=opus','audio/mp4'];
    return formats.find(type=>MediaRecorder.isTypeSupported(type));
  }

  async function storage() {
    await database();
    const result = await navigator.storage?.estimate?.();
    return result?.quota != null && result?.usage != null ? Math.max(0,result.quota-result.usage) : null;
  }

  get('check').addEventListener('click', async()=>{
    if (!consent.checked || !state?.slot || activeCapture || starting) return;
    preflight = undefined;
    get('check').disabled = true;
    say('Checking your selected devices and available recording space…','Checking');
    await report({state:'checking',mode:mode.value});
    let stream;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder || !window.indexedDB) {
        say('This browser cannot save a separate recording. Try Chrome or Edge, or send a saved file.','Unavailable');
        await report({state:'needs_attention',mode:mode.value,note:'unsupported'});
        return;
      }
      const free = await storage();
      if (free !== null && free < minFree) {
        say('There is too little browser storage to start. Free some space and check again.','Low space');
        await report({state:'needs_attention',mode:mode.value,free_mb:Math.floor(free/1024/1024),note:'storage'});
        return;
      }
      const selectedMode = mode.value;
      const mime = mimeType(selectedMode==='video');
      if (!mime) {
        say('This browser cannot record the selected format. Try microphone only or another browser.','Unavailable');
        await report({state:'needs_attention',mode:selectedMode,note:'unsupported'});
        return;
      }
      const settings = captureRequest();
      stream = await navigator.mediaDevices.getUserMedia(settings);
      if (!consent.checked || !state?.slot || mode.value !== selectedMode) return;
      const devices = await navigator.mediaDevices.enumerateDevices();
      pickDevices(devices,'audioinput',mic,'Microphone');
      pickDevices(devices,'videoinput',camera,'Camera');
      get('devices').hidden = false;
      get('camera-field').hidden = selectedMode==='audio';
      preflight = {mime,settings,mode:selectedMode,slot:state.slot,free};
      say('Ready. Local capture starts when the host arms recording and brings you on screen.','Ready');
      await report({state:'ready',mode:selectedMode,free_mb:free===null?null:Math.min(4_000_000,Math.floor(free/1024/1024))});
    } catch (error) {
      const denied = error?.name==='NotAllowedError';
      say(denied?'Camera or microphone access was declined. Allow access and check again.':
        'The selected device could not open. Try microphone only if the camera is busy.','Check devices');
      await report({state:'needs_attention',mode:mode.value,note:denied?'denied':'device'});
    } finally {
      stopTracks(stream);
      get('check').disabled = !consent.checked;
    }
    void syncCapture();
  });

  function finishCapture() {
    const capture = activeCapture;
    if (capture?.recorder.state !== 'inactive' && capture) capture.recorder.stop();
  }

  function invalidate() {
    preflight = undefined;
    finishCapture();
    get('check').disabled = !consent.checked;
    get('camera-field').hidden = mode.value==='audio';
    if (!activeCapture) {
      say(consent.checked?'Check your devices and storage to enable recording.':'Separate recording is off.');
      void report({state:'off'});
    }
    if (!consent.checked) {
      clearTimeout(retryTimer);
      retryTimer=undefined;
    }
  }

  consent.addEventListener('change',invalidate);
  for (const field of [mode,mic,camera]) field.addEventListener('change',invalidate);

  async function startCapture() {
    starting = true;
    let capture;
    let stream;
    try {
      const current = preflight;
      const canCapture = ()=>consent.checked && state?.desired && preflight===current &&
        state.slot===current?.slot && performance.now()-lastUpdate < 35000;
      if (!canCapture()) return;
      stream = await navigator.mediaDevices.getUserMedia(current.settings);
      if (!canCapture()) return;
      const id = crypto.randomUUID().replaceAll('-','');
      const request = {mimeType:current.mime,audioBitsPerSecond:128000};
      if (current.mode==='video') request.videoBitsPerSecond=3500000;
      const recorder = new MediaRecorder(stream,request);
      const type = recorder.mimeType || current.mime;
      const suffix = type.includes('/mp4') ? (current.mode==='video'?'.mp4':'.m4a') : type.includes('/ogg')?'.ogg':'.webm';
      const take = {id,slot:current.slot,mode:current.mode,type,suffix,bytes:0,parts:0,
        at:Date.now(),status:'capturing',registered:false};
      await saveTake(take);
      if (!canCapture()) {await removeTake(take);return;}
      capture = {recorder,take,stream,write:Promise.resolve(),problem:null,stop:undefined};
      const done = new Promise(resolve=>{capture.stop=resolve;});
      activeCapture = capture;
      for (const track of stream.getTracks()) track.addEventListener('ended',()=>{
        capture.problem='Recording device stopped. The portion already saved can still be sent.';
        finishCapture();
      },{once:true});
      recorder.ondataavailable = event => {
        if (!event.data.size) return;
        capture.write = capture.write.then(async()=>{
          if (take.bytes+event.data.size > limit) {
            capture.problem='The local take reached its size limit. The portion already saved can still be sent.';
            finishCapture();return;
          }
          const next = {...take,bytes:take.bytes+event.data.size,parts:take.parts+1};
          await appendPart(next,event.data);
          take.parts=next.parts;
          take.bytes=next.bytes;
        }).catch(()=>{
          capture.problem='Browser storage filled up. The portion already saved can still be sent.';
          finishCapture();
        });
      };
      recorder.onstop = ()=>capture.stop();
      recorder.onerror = ()=>{
        capture.problem='The recorder stopped. The portion already saved can still be sent.';
        finishCapture();
      };
      const started = performance.now();
      recorder.start(2000);
      say('Recording this device’s clean feed.','Recording');
      const registration = api('iso/start',{method:'POST',data:{take:id,mode:current.mode,
        age_ms:performance.now()-started,roundtrip_ms:latency}})
        .then(()=>{take.registered=true;})
        .catch(()=>{capture.problem='The host could not register this take. Download it or send it as a regular recording.';finishCapture();});
      const heartbeat = setInterval(()=>{
        if (take.registered) void report({state:'recording',mode:take.mode,take:id,local_bytes:take.bytes});
      },4500);
      await done;
      clearInterval(heartbeat);
      stopTracks(stream);
      await registration;
      await capture.write;
      take.status='saved';
      if (take.bytes) {
        await saveTake(take);
        if (take.registered) void report({state:'saved',mode:take.mode,take:id,local_bytes:take.bytes});
        say(capture.problem || 'Local recording saved. It will send when the guest link is available.','Saved');
      } else {
        await removeTake(take);
        say(capture.problem || 'No recording data was captured. Check the devices before trying again.','Check recording');
      }
      if (capture.problem) preflight=undefined;
    } catch (error) {
      preflight=undefined;
      say(error?.name==='NotReadableError'?'The recording device is busy. Choose another device or try microphone only.':
        'Local recording could not finish. Check the devices and storage.','Check recording');
      void report({state:'needs_attention',mode:mode.value,note:'device'});
    } finally {
      stopTracks(stream);
      activeCapture=undefined;
      starting=false;
      void refreshTakes();
      void uploadPending();
    }
  }

  function syncCapture() {
    if (!state?.desired || !consent.checked) {
      finishCapture();
      return;
    }
    if (starting || activeCapture || !preflight || preflight.slot!==state.slot) return;
    if (navigator.locks) {
      const slot = state.slot;
      void navigator.locks.request('mymio-guest-capture:'+slot,{ifAvailable:true},lock=>{
        if (lock && state?.slot===slot && !starting && !activeCapture) return startCapture();
      }).catch(()=>{});
    } else {
      void startCapture();
    }
  }

  async function recovered(take) {
    if (take.status !== 'capturing' || activeCapture?.take.id === take.id) return take;
    if (!navigator.locks) return take;
    return navigator.locks.request('mymio-guest-capture:'+take.slot,{ifAvailable:true},async lock=>{
      if (!lock) return take;
      const next={...take,status:'saved'};
      await saveTake(next);
      return next;
    });
  }

  async function upload(take) {
    const fingerprint=(take.id+take.id);
    const initialized=await api('recording',{method:'POST',data:{filename:'guest'+take.suffix,size:take.bytes,
      fingerprint,iso_take:take.registered?take.id:undefined}});
    let offset=initialized.offset;
    let read=0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > take.bytes || !initialized.chunk_size)
      throw new Error('Mymio reported a different upload position.');
    for (let index=0; index<take.parts && offset<take.bytes; index++) {
      const part=await readPart(take,index);
      if (!part) throw new Error('A local recording segment is missing. Download a backup if available.');
      const end=read+part.size;
      while (offset<end) {
        if (!consent.checked) throw new Error('Sending paused.');
        const size=Math.min(end-offset,initialized.chunk_size);
        const response=await api('recording/'+offset,{method:'PUT',chunk:part.slice(offset-read,offset-read+size)});
        if (!Number.isSafeInteger(response.offset) || response.offset<=offset || response.offset>take.bytes)
          throw new Error('Mymio is already saving this part. The transfer will retry.');
        offset=response.offset;
        say('Sending separate recording '+Math.floor(100*offset/take.bytes)+'%.','Sending');
        const tick=Date.now();
        if (take.registered&&tick-(take.lastReport??0)>2000) {
          take.lastReport=tick;
          void report({state:'uploading',mode:take.mode,take:take.id,local_bytes:take.bytes,sent_bytes:offset});
        }
      }
      read=end;
    }
    if (offset!==take.bytes) throw new Error('The local data is incomplete.');
    take.status='uploaded';
    await saveTake(take);
    if (take.registered) await report({state:'uploaded',mode:take.mode,take:take.id,local_bytes:take.bytes,sent_bytes:offset});
    say('The host received your separate recording.','Sent');
  }

  async function uploadPending() {
    if (sending || !consent.checked || !api || !state?.slot || activeCapture || starting || retryTimer) return;
    const work=async()=>{
      try {
        const items=(await slotTakes()).filter(item=>item.status!=='uploaded'&&item.bytes>0).sort((a,b)=>a.at-b.at);
        for (const item of items) {
          const take=await recovered(item);
          if (take.status==='capturing') continue;
          if (!consent.checked || activeCapture || starting) return;
          sending=take.id;
          await upload(take);
        }
        retryCount=0;
      } catch (error) {
        say((error?.message || 'The guest connection is unavailable.')+' Your recording remains on this device.','Saved');
        if (error?.status!==404 && consent.checked) {
          retryTimer=setTimeout(()=>{retryTimer=undefined;void uploadPending();},Math.min(30000,2000*2**retryCount++));
        }
      } finally {
        sending='';
        void refreshTakes();
      }
    };
    if (navigator.locks) {
      await navigator.locks.request('mymio-guest-send:'+state.slot,{ifAvailable:true},lock=>lock?work():undefined);
    } else {
      // Mark the whole pass busy before enumerating on browsers without Web Locks.
      sending='checking';
      await work();
    }
  }

  async function download(take) {
    try {
      const parts=[];
      for (let index=0; index<take.parts; index++) {
        const part=await readPart(take,index);
        if (part) parts.push(part);
      }
      const url=URL.createObjectURL(new Blob(parts,{type:take.type}));
      const link=document.createElement('a');
      link.download='guest-recording-'+take.id.slice(0,8)+take.suffix;
      link.href=url;link.click();
      setTimeout(()=>URL.revokeObjectURL(url),60000);
    } catch {
      say('This browser could not create a download. Keep the saved data and retry.','Saved');
    }
  }

  async function refreshTakes() {
    try {
      const items=await slotTakes();
      const target=get('takes');
      const rows=[];
      for (const item of items.filter(row=>row.bytes>0&&row.id!==activeCapture?.take.id)) {
        const row=document.createElement('li');
        const label=document.createElement('span');
        label.textContent=(item.status==='uploaded'?'Sent':'Local copy')+' · '+(item.bytes/1024/1024).toFixed(1)+' MB';
        const save=document.createElement('button');
        save.type='button';save.className='quiet';save.textContent='Download copy';
        save.addEventListener('click',()=>void download(item));
        row.append(label,save);
        if (item.status==='uploaded') {
          const clear=document.createElement('button');
          clear.type='button';clear.className='quiet';clear.textContent='Remove local copy';
          clear.addEventListener('click',async()=>{await removeTake(item);void refreshTakes();});
          row.append(clear);
        } else {
          const retry=document.createElement('button');
          retry.type='button';retry.className='quiet';retry.textContent='Send again';
          retry.disabled=!consent.checked || !state?.active;
          retry.addEventListener('click',()=>{clearTimeout(retryTimer);retryTimer=undefined;void uploadPending();});
          row.append(retry);
        }
        rows.push(row);
      }
      target.replaceChildren(...rows);
    } catch {
      // Storage setup reports its error when the user opts in.
    }
  }

  window.addEventListener('mymio-guest-iso',event=>{
    const {state:next, active, api:access, roundtripMs}=event.detail;
    if (active && next?.iso) {
      lastUpdate=performance.now();
      if (Number.isFinite(roundtripMs)) latency=latency?Math.min(latency,roundtripMs):roundtripMs;
      const changed=state?.slot!==next.iso.slot;
      if (changed) invalidate();
      state={...next.iso,active:true};
      sessionStorage.setItem(rememberedSlot,state.slot);
      api=access;
      if (changed || !activeCapture) void refreshTakes();
      void syncCapture();
      void uploadPending();
      clearTimeout(watchdog);
      watchdog=setTimeout(()=>{
        if (state) state.desired=false;
        finishCapture();
      },35000);
    } else if (state) {
      state={...state,active:false,desired:false};
      clearTimeout(watchdog);
      finishCapture();
      void refreshTakes();
    }
  });
  window.addEventListener('online',()=>{
    clearTimeout(retryTimer);retryTimer=undefined;
    void uploadPending();
  });
  // Once the main room hides during a disconnect, the local file can still be downloaded.
  window.addEventListener('mymio-guest-iso',event=>{
    if (!event.detail.active && state?.slot) document.querySelector('main')?.append(panel);
    if (event.detail.active && panel.parentElement!==room) room.append(panel);
  });
  if (oldSlot) {
    document.querySelector('main')?.append(panel);
    void refreshTakes();
  }
})();
