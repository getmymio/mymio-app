importScripts('sources.js');

const {identify,sameSource,text} = globalThis.MymioChatLensSources;
const ENDPOINT = 'http://127.0.0.1:8765/api/chat-lens/ingest';
const LOCAL_ORIGIN = 'http://127.0.0.1/*';
const KEY = 'chatLensCapture';
const POPUP = chrome.runtime.getURL('popup.html');
const ROLES = new Set(['viewer','streamer','moderator']);
let queue = Promise.resolve();

function serial(action) {
  const result = queue.then(action);
  queue = result.catch(()=>{});
  return result;
}

async function getCapture() { return (await chrome.storage.session.get(KEY))[KEY] ?? {}; }
async function saveCapture(value) { await chrome.storage.session.set({[KEY]:value}); }

async function readTab(id) {
  try { return await chrome.tabs.get(id); } catch { return null; }
}

async function request(capture, reading, messages) {
  const {source,token} = capture;
  return fetch(ENDPOINT, {
    method:'POST', credentials:'omit', referrerPolicy:'no-referrer', redirect:'error', cache:'no-store',
    signal:AbortSignal.timeout(4500), headers:{'Content-Type':'application/json', Authorization:`Bearer ${token}`},
    body:JSON.stringify({platform:source.platform, channel:source.channel, reading, messages}),
  });
}

async function stop(capture, note = 'Stopped reading chat.', notifyHeart = false) {
  await saveCapture({note});
  if (!capture.sessionId) return;
  await chrome.tabs.sendMessage(capture.tabId, {type:'chat-lens-stop-reader', sessionId:capture.sessionId}).catch(()=>{});
  if (notifyHeart) void request(capture,false,[]).catch(()=>{});
}

function present(capture) {
  return {active:Boolean(capture.sessionId), source:capture.source ?? null, reading:capture.reading ?? false,
    count:capture.count ?? 0, note:capture.note ?? ''};
}

async function popupStatus(tabId) {
  const capture = await getCapture();
  const tab = await readTab(tabId);
  return {...present(capture), available:identify(tab?.url)};
}

function connectionProblem(status) {
  if (status === 401 || status === 403) return 'Copy a new pairing code from Chat Lens in Mymio.';
  if (status === 409) return 'This code is already paired with another stream. Start a new connection in Mymio.';
  if (status === 429) return 'Chat Lens is busy. Wait a moment, then try again.';
  return 'Mymio could not receive chat. Open Chat Lens and try again.';
}

async function start(tabId, code) {
  const tab = await readTab(tabId);
  const source = identify(tab?.url);
  if (!tab?.active || !source) return {error:'Open a live Twitch, YouTube, or Kick stream and show its chat.'};
  const token = typeof code === 'string' ? code.trim() : '';
  if (!/^[a-zA-Z0-9_-]{12,128}$/.test(token)) return {error:'Paste the pairing code shown in Chat Lens.'};
  if (!await chrome.permissions.contains({origins:[LOCAL_ORIGIN]})) return {error:'Allow the local Mymio connection in the browser prompt.'};
  const previous = await getCapture();
  if (previous.sessionId) return {error:'Stop reading the current chat first.'};

  const capture = {token, sessionId:crypto.randomUUID(), tabId, source, reading:false, count:0,
    note:'Waiting for the live chat panel.'};
  try {
    // Access to the selected page is granted by opening the toolbar popup.
    await chrome.scripting.executeScript({target:{tabId}, files:['sources.js','reader.js']});
  } catch { return {error:'Open the stream chat in its own tab, then try Start reading again.'}; }
  let check;
  try { check = await request(capture,false,[]); }
  catch { return {error:'Open Mymio on this computer, then try Start reading again.'}; }
  if (!check.ok) return {error:connectionProblem(check.status)};

  await saveCapture(capture);
  try {
    const reply = await chrome.tabs.sendMessage(tabId, {type:'chat-lens-start-reader', sessionId:capture.sessionId, source});
    if (!reply?.started) throw new Error('Chat source changed.');
  } catch {
    const note = 'The stream page changed. Open its chat and copy a new code from Chat Lens.';
    await stop(capture,note,true);
    return {error:note};
  }
  return {...present(capture), available:source};
}

function batchRows(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0,32).flatMap(item => {
    if (!item || typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(item.id)) return [];
    const user = text(item.user,80), body = text(item.text,500);
    if (!user || !body) return [];
    const timestamp = typeof item.timestamp === 'string' ? Date.parse(item.timestamp) : NaN;
    return [{id:item.id, user, text:body, role:ROLES.has(item.role)?item.role:'viewer',
      ...(Number.isFinite(timestamp)?{timestamp:new Date(timestamp).toISOString()}:{})}];
  });
}

async function receive(message, sender) {
  const capture = await getCapture();
  if (!capture.sessionId || capture.sessionId !== message.sessionId || capture.tabId !== sender.tab?.id
      || sender.frameId !== 0) return {stopped:true};
  if (message.type === 'chat-lens-tab-ended' || !sameSource(capture.source,identify(sender.url))) {
    await stop(capture,'Stopped because the stream tab or channel changed.',true);
    return {stopped:true};
  }
  const reading = message.reading === true;
  try {
    const response = await request(capture,reading,reading?batchRows(message.messages):[]);
    if ([401,403,409,410].includes(response.status)) {
      await stop(capture,connectionProblem(response.status));
      return {stopped:true};
    }
    if (!response.ok) return {retry:true, retryAfterMs:3000};
    const value = await response.json();
    capture.reading = reading;
    capture.count += Math.max(0,Math.min(32,Number(value.accepted)||0));
    capture.note = reading ? 'Sending visible chat to Mymio.' : 'Open the live chat panel. If it is already open, use pop-out chat.';
    await saveCapture(capture);
    return {ok:true};
  } catch {
    capture.reading = false;
    capture.note = 'Waiting for Mymio. Check that it is running on this computer.';
    await saveCapture(capture);
    return {retry:true, retryAfterMs:3000};
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !message) return;
  let action;
  if (!sender.tab && sender.url === POPUP) {
    if (message.type === 'chat-lens-popup-status') action = () => popupStatus(message.tabId);
    else if (message.type === 'chat-lens-popup-start') action = () => start(message.tabId,message.code);
    else if (message.type === 'chat-lens-popup-stop') action = async () => {
      await stop(await getCapture(),'Stopped reading chat.',true);
      return popupStatus(message.tabId);
    };
  } else if (sender.tab && (message.type === 'chat-lens-batch' || message.type === 'chat-lens-tab-ended')) {
    action = () => receive(message,sender);
  }
  if (!action) return;
  serial(action).then(respond,()=>respond({error:'Chat Lens could not finish that action. Try again.'}));
  return true;
});

function stopTab(tabId) {
  void serial(async () => {
    const capture = await getCapture();
    if (capture.tabId === tabId && capture.sessionId) await stop(capture,'Stopped because the stream tab or channel changed.',true);
  }).catch(()=>{});
}
chrome.tabs.onUpdated.addListener((id, info) => {if (info.status === 'loading') stopTab(id);});
chrome.tabs.onRemoved.addListener(stopTab);
