(() => {
  'use strict';

  const get = id => document.getElementById(id);
  const ticketKey = 'mymio-episode-invitation';
  const fragment = location.hash.slice(1);
  let ticket = /^[A-Za-z0-9_-]{32}$/.test(fragment) ? fragment : '';
  try {
    if (ticket) sessionStorage.setItem(ticketKey,ticket);
    else ticket = sessionStorage.getItem(ticketKey) || '';
  } catch { /* A restricted browser can still use the original link. */ }
  if (fragment && ticket) history.replaceState(null,'',location.pathname);

  const limit = 2 * 1024 ** 3;
  const memoryPreview = 128 * 1024 ** 2;
  const is = id => get(id).checked;
  const activeMessage = text => { get('status').textContent = text; };
  const clock = seconds => {
    const value = Math.max(0,Math.floor(seconds));
    return [Math.floor(value/60),value%60].map(part=>String(part).padStart(2,'0')).join(':');
  };
  const errorText = error => error?.name==='NotAllowedError' ?
    'Allow device access in your browser or choose another source.' : error?.message || 'Mymio could not finish this recording.';

  let invitation, samples=[], streams=[], prepared=[], capture=null, waiting=false, timer, dbRequest, playerUrl;
  let uploading=false, uploadAgain=false, retryTimer;
  const handling = new Set();

  async function request(path,method='GET',payload,type='application/json') {
    const headers = {'X-Mymio-Episode-Ticket':ticket};
    if (payload!==undefined) headers['Content-Type'] = type;
    const response = await fetch('/record-api/'+path,{method,headers,cache:'no-store',
      body:payload===undefined ? undefined : type==='application/json' ? JSON.stringify(payload) : payload,
      signal:AbortSignal.timeout(30000)});
    if (!response.ok) {
      let reason;
      try { reason=(await response.json()).detail; } catch { /* HTTP/network status is the fallback. */ }
      const error = new Error(typeof reason==='string' ? reason : `Mymio could not receive the recording (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  function db() {
    if (!dbRequest) dbRequest = new Promise((resolve,reject) => {
      const opened = indexedDB.open('mymio-episode-recording',1);
      opened.onupgradeneeded = () => {
        opened.result.createObjectStore('takes',{keyPath:'id'}).createIndex('invite','invite');
        opened.result.createObjectStore('chunks');
      };
      opened.onsuccess = () => resolve(opened.result);
      opened.onerror = () => reject(opened.error);
    }).catch(error=>{dbRequest=null;throw error;});
    return dbRequest;
  }

  async function store(names,mode,apply) {
    const database = await db();
    return new Promise((resolve,reject) => {
      const tx = database.transaction(names,mode);
      const result = apply(tx);
      tx.oncomplete = () => resolve(result?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('The local take could not be saved.'));
    });
  }

  const save = take => store('takes','readwrite',tx=>tx.objectStore('takes').put(take));
  const list = () => store('takes','readonly',tx=>tx.objectStore('takes').index('invite').getAll(invitation.id));
  const part = (take,track,n) => store('chunks','readonly',tx=>tx.objectStore('chunks').get([take.id,track.id,n]));

  function append(take,track,blob) {
    return store(['chunks','takes'],'readwrite',tx=>{
      tx.objectStore('chunks').add(blob,[take.id,track.id,track.parts]);
      track.parts++;
      track.bytes += blob.size;
      if (Array.isArray(track.ends)) track.ends.push(track.bytes);
      tx.objectStore('takes').put(take);
    });
  }

  async function showInvitation() {
    const before = performance.now();
    const data = await request('invitation');
    const after = performance.now();
    samples = [...samples,{roundtrip:after-before,point:(before+after)/2,epoch:data.server_time}].slice(-8);
    const first = !invitation;
    invitation = data;
    get('title').textContent = data.title;
    get('guest').textContent = data.name+(data.mode==='pickup'?' · Pickup request':data.mode==='live'?' · Live episode':' · Record on your own time');
    get('range').textContent = data.mode==='pickup' ? `Source passage ${clock(data.start)}–${clock(data.end)}. Record the requested correction as a fresh take.` : '';
    get('prompt').textContent = data.prompt;
    get('prompt-guide').hidden = !data.prompt;
    get('expectation').textContent = data.mode==='live' ?
      'Recording starts when you arm your selected sources and the host starts the episode. Consented tracks send while you record. Your local copy stays here.' :
      'Check your devices, record a take, then choose Send take. Review or record again before sharing.';
    get('recorder').hidden = false;
    if (first) {
      activeMessage(data.mode==='live'&&!data.ready?'Waiting for your host to start the recording.':'Choose the sources you want to record.');
      const takeList = await list();
      for (const take of takeList.filter(take=>!take.finished)) {
        await save({...take,tracks:take.tracks.filter(track=>track.bytes>0),finished:true,recovered:true});
      }
      await renderTakes();
      void uploadPending();
    }
    if (waiting && data.ready && !capture) await startCapture();
    if (capture&&data.mode==='live'&&data.session_stopped) stopCapture();
    controls();
  }

  function controls() {
    const valid = is('consent') && (is('mic')||is('camera')||is('screen'));
    get('check').disabled = !valid || Boolean(capture) || waiting;
    get('start').disabled = !valid || !prepared.length || Boolean(capture) || waiting || Boolean(invitation?.mode==='live'&&invitation.session_stopped);
    get('start').textContent = invitation?.mode==='live'&&!invitation.ready ? 'Arm and wait for host' : 'Record take';
    get('stop').disabled = !capture && !waiting;
    get('stop').textContent = waiting?'Disarm':'Finish take';
    get('sources').disabled = Boolean(capture)||waiting;
    get('consent').disabled = Boolean(capture)||waiting;
  }

  function release() {
    streams.flatMap(stream=>stream.getTracks()).forEach(track=>track.stop());
    streams=[];prepared=[];
    get('camera-preview').srcObject=null;
    get('camera-preview').hidden=true;
  }

  async function checkDevices() {
    release();
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder || !window.indexedDB) {
      throw new Error('This browser cannot record here. Open the invitation in Chrome or Edge over HTTPS.');
    }
    const quota = await navigator.storage?.estimate();
    if (quota?.quota && quota.quota-(quota.usage??0)<32*1024**2) {
      throw new Error('Free some browser storage space before recording.');
    }
    // Screen capture requires a click in the owning tab. Keep its permission prompt first.
    if (is('screen')) {
      if (!navigator.mediaDevices.getDisplayMedia) throw new Error('Screen recording is unavailable in this browser.');
      const screen = await navigator.mediaDevices.getDisplayMedia({video:{frameRate:{ideal:25,max:30}},audio:true});
      streams.push(screen);
      prepared.push({kind:'screen',stream:screen});
    }
    if (is('mic')||is('camera')) {
      const av = await navigator.mediaDevices.getUserMedia({
        audio:is('mic')?{channelCount:{ideal:1},echoCancellation:true,noiseSuppression:false,autoGainControl:false}:false,
        video:is('camera')?{width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:25,max:30}}:false,
      });
      streams.push(av);
      if (av.getAudioTracks().length) prepared.push({kind:'audio',stream:new MediaStream(av.getAudioTracks())});
      if (av.getVideoTracks().length) {
        const picture = new MediaStream(av.getVideoTracks());
        prepared.push({kind:'camera',stream:picture});
        get('camera-preview').srcObject = picture;
        get('camera-preview').hidden=false;
      }
    }
    activeMessage(prepared.length ? 'Your selected sources are ready.' : 'Choose at least one recording source.');
  }

  function recorderFor(source) {
    const candidates = source.kind==='audio'?['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'] :
      ['video/webm;codecs=vp8,opus','video/webm;codecs=vp8','video/mp4','video/webm'];
    const mime = candidates.find(type=>MediaRecorder.isTypeSupported(type));
    if (!mime) throw new Error('This browser cannot create a readable recording format.');
    const tuning = source.kind==='audio'?{audioBitsPerSecond:128000}:{videoBitsPerSecond:5000000};
    return new MediaRecorder(source.stream,{mimeType:mime,...tuning});
  }

  async function startCapture() {
    if (capture||!prepared.length||!is('consent')) return;
    waiting=false;
    const running = prepared.filter(source=>source.stream.getTracks().some(track=>track.readyState==='live'));
    if (running.length !== prepared.length) throw new Error('A selected source closed. Check your devices again.');
    const recorders = running.map(source=>({kind:source.kind, recorder:recorderFor(source)}));
    const sample = samples.reduce((best,current)=>!best||current.roundtrip<best.roundtrip?current:best,null);
    const beginning = performance.now();
    const captureTime = sample ? sample.epoch + (beginning-sample.point)/1000 : Date.now()/1000;
    const take = {
      id:crypto.randomUUID().replaceAll('-',''),invite:invitation.id,mode:invitation.mode,created:Date.now(),
      captureTime,roundtrip:sample?.roundtrip || 0,duration:.001,finished:false,submitted:false,send:invitation.mode==='live',
      tracks:recorders.map(({kind,recorder})=>({id:crypto.randomUUID().replaceAll('-',''),kind,
        container:recorder.mimeType.split(/[\/;]/)[1],delay_ms:0,parts:0,bytes:0,ends:[]})),
    };
    await save(take);
    const context = {take,recorders,beginning,stopping:false,problem:null,writes:Promise.resolve()};
    capture=context;
    let stopped=0;
    for (const [index,{recorder}] of recorders.entries()) {
      const track = take.tracks[index];
      recorder.ondataavailable = event => {
        if (!event.data.size) return;
        context.writes = context.writes.then(async()=>{
          if (context.problem) return;
          if (track.bytes+event.data.size>limit) {
            context.problem = 'The track reached the 2 GB cap. The saved portion is still available.';
            stopCapture();
            return;
          }
          take.duration=Math.max(.001,(performance.now()-beginning)/1000);
          await append(take,track,event.data);
          if (take.send) void uploadPending();
        }).catch(error=>{
          context.problem=errorText(error);
          stopCapture();
        });
      };
      recorder.onerror = event => {context.problem=errorText(event.error);stopCapture();};
      recorder.onstop = () => {
        if(++stopped===recorders.length)void finishCapture(context).catch(error=>activeMessage(errorText(error)));
      };
      try{
        track.delay_ms=Math.round(performance.now()-beginning);
        recorder.start(1500);
      }catch(error){
        context.problem=errorText(error);
        recorder.onstop();
      }
    }
    if(context.problem)stopCapture();
    timer=setInterval(()=>{
      const elapsed=(performance.now()-beginning)/1000;
      get('clock').value=clock(elapsed);
      if (elapsed>=invitation.maximum_seconds) stopCapture();
    },250);
    activeMessage(take.send?'Recording and sending saved parts to the host…':'Recording locally. Finish to review and send the take.');
    controls();
  }

  function stopCapture() {
    if (!capture) {
      waiting=false;
      controls();
      return;
    }
    if (capture.stopping) return;
    capture.stopping=true;
    clearInterval(timer);
    for (const {recorder} of capture.recorders) {
      if(recorder.state!=='inactive')recorder.stop();
    }
  }

  async function finishCapture(context) {
    const take = context.take;
    let finished;
    try {
      await context.writes;
      const current = await store('takes','readonly',tx=>tx.objectStore('takes').get(take.id));
      finished={...current,...take,submitted:Boolean(current?.submitted||take.submitted),finished:true,
        tracks:take.tracks.filter(track=>track.bytes>0)};
      await save(finished);
    } finally {
      capture=null;
      controls();
    }
    await renderTakes();
    if (!finished.tracks.length) activeMessage(context.problem || 'No recording arrived from these devices. Check access and record a longer take.');
    else if (take.send) void uploadPending();
    else activeMessage(context.problem || 'Take saved locally. Review it, record another, or choose Send take.');
  }

  async function uploadTake(take) {
    const available = take.tracks.filter(track=>track.bytes);
    if (!available.length||take.tracks.length!==available.length) return;
    const body = {id:take.id, age_ms:0,roundtrip_ms:Math.min(15000,take.roundtrip),capture_time:take.captureTime,
      tracks:take.tracks.map(({id,kind,container,delay_ms})=>({id,kind,container,delay_ms}))};
    const registered = await request('takes','POST',body);
    let sent = 0;
    for (const track of take.tracks) {
      let position = registered.tracks.find(row=>row.id===track.id)?.offset || 0;
      if (position>track.bytes) return;
      let index=0, endIndex=track.parts;
      if(track.ends?.length===track.parts){
        while(index<endIndex){
          const middle=Math.floor((index+endIndex)/2);
          if(track.ends[middle]<=position)index=middle+1;
          else endIndex=middle;
        }
      }
      let start=index?track.ends[index-1]:0;
      for (;index<track.parts && position<track.bytes;index++) {
        const blob = await part(take,track,index);
        if (!blob) throw new Error('A saved local recording part is missing.');
        const end = start+blob.size;
        while (position>=start && position<end) {
          const slice = blob.slice(position-start,Math.min(blob.size,position-start+registered.chunk_size));
          const result = await request(`takes/${take.id}/tracks/${track.id}/${position}`,'PUT',slice,'application/octet-stream');
          if (result.offset<=position) throw new Error('The host could not confirm the saved position. Retry the take.');
          position=result.offset;
        }
        start=end;
      }
      sent += position;
    }
    const total = take.tracks.reduce((sum,track)=>sum+track.bytes,0);
    if (registered.complete || sent===total && take.finished) {
      if (!registered.complete) await request(`takes/${take.id}/complete`,'POST',{
        tracks:take.tracks.map(({id,bytes})=>({id,bytes})),duration:take.duration});
      await save({...take,submitted:true});
      activeMessage('The host received this take. Your local copy is still available.');
    }
  }

  async function uploadPending() {
    if (!invitation) return;
    if (uploading) {uploadAgain=true;return;}
    uploading=true;
    try {
      for(const take of (await list()).filter(take=>take.send&&!take.submitted)){
        await uploadTake(take);
      }
      await renderTakes();
    } catch(error) {
      activeMessage(errorText(error)+' Your local take is still on this device.');
      clearTimeout(retryTimer);
      if (![403,404].includes(error?.status)) retryTimer=setTimeout(()=>void uploadPending(),6000);
    } finally {
      uploading=false;
      if(uploadAgain){uploadAgain=false;setTimeout(()=>void uploadPending(),1200);}
    }
  }

  async function getBlob(take,track) {
    const blobs=[];
    for(let i=0;i<track.parts;i++) {
      const blob=await part(take,track,i);
      if(!blob)throw new Error('A saved local recording part is missing.');
      blobs.push(blob);
    }
    return new Blob(blobs,{type:(track.kind==='audio'?'audio':'video')+'/'+track.container});
  }

  async function preview(take,track,element) {
    if (track.bytes>memoryPreview) throw new Error('This take is too large for a browser preview. Send it and ask the host to review it in Mymio.');
    const blob=await getBlob(take,track);
    if (playerUrl) URL.revokeObjectURL(playerUrl);
    document.querySelector('#takes video, #takes audio')?.remove();
    const player=document.createElement(track.kind==='audio'?'audio':'video');
    player.controls=true;
    playerUrl=URL.createObjectURL(blob);
    player.src=playerUrl;
    element.append(player);
  }

  async function download(take,track) {
    const filename=`mymio-${track.kind}-${take.id.slice(0,8)}.${track.container}`;
    if (track.bytes>memoryPreview) {
      if (!window.showSaveFilePicker) throw new Error('Open this invitation in Chrome or Edge to save a large recording to a file.');
      let file;
      try {file=await window.showSaveFilePicker({suggestedName:filename});}
      catch(error) {if(error.name==='AbortError')return;throw error;}
      const stream=await file.createWritable();
      try {
        for(let i=0;i<track.parts;i++) {
          const blob=await part(take,track,i);
          if(!blob)throw new Error('A saved local recording part is missing.');
          await stream.write(blob);
        }
        await stream.close();
      } catch(error) {await stream.abort().catch(()=>{});throw error;}
      activeMessage('Local copy saved.');
      return;
    }
    const localUrl=URL.createObjectURL(await getBlob(take,track));
    const link=document.createElement('a');
    link.href=localUrl;
    link.download=filename;
    link.click();
    setTimeout(()=>URL.revokeObjectURL(localUrl),60000);
  }

  function button(label,work) {
    const element=document.createElement('button');
    element.type='button';
    element.textContent=label;
    element.onclick=()=>void work().catch(error=>activeMessage(errorText(error)));
    return element;
  }

  async function renderTakes() {
    const takes=(await list()).filter(take=>take.finished&&take.tracks.some(track=>track.bytes)).sort((a,b)=>b.created-a.created);
    get('take-list').hidden=!takes.length;
    const wrap=get('takes');
    if (wrap.querySelector('video, audio')) return; // Keep a manually opened preview playing.
    wrap.replaceChildren(...takes.map((take,index)=>{
      const item=document.createElement('li');
      const title=document.createElement('strong');
      title.textContent=`Take ${takes.length-index} · ${clock(take.duration)} · ${take.submitted?'Received':take.send?'Sending when possible':'Saved on this device'}`;
      const actions=document.createElement('div');
      actions.className='actions';
      for(const track of take.tracks.filter(track=>track.bytes>0)){
        actions.append(button('Preview '+track.kind,()=>preview(take,track,item)));
        actions.append(button('Save '+track.kind+' copy',()=>download(take,track)));
      }
      if(!take.submitted && take.tracks.every(track=>track.bytes>0)) actions.append(button(take.send?'Retry send':'Send take',async()=>{
        if (handling.has(take.id))return;
        handling.add(take.id);
        try {
          await save({...take,send:true});
          await uploadPending();
        } finally {handling.delete(take.id);}
      }));
      item.append(title,actions);
      return item;
    }));
  }

  get('check').onclick = () => {
    get('check').disabled=true;
    void checkDevices().catch(error=>{release();activeMessage(errorText(error));}).finally(controls);
  };
  get('start').onclick = () => {
    if(invitation?.mode==='live'&&!invitation.ready){
      waiting=true;
      activeMessage('Armed. Your browser will record when the host starts the episode.');
      controls();
    } else void startCapture().catch(error=>activeMessage(errorText(error)));
  };
  get('stop').onclick = stopCapture;
  for(const id of ['consent','mic','camera','screen']) get(id).onchange=()=>{release();controls();};
  window.addEventListener('online',()=>void uploadPending());
  window.addEventListener('pagehide',()=>{stopCapture();release();});
  if(ticket){
    let checking=false;
    const poll=async()=>{
      if(checking)return;
      checking=true;
      try{await showInvitation();}
      catch(error){activeMessage(errorText(error));}
      finally{checking=false;}
    };
    void poll();
    setInterval(()=>void poll(),2000);
  }else activeMessage('Open the complete link provided by your host.');
})();
