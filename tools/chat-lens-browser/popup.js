const source = document.getElementById('source');
const status = document.getElementById('status');
const form = document.getElementById('start');
const code = document.getElementById('code');
const start = document.getElementById('start-reading');
const stop = document.getElementById('stop-reading');
const platformNames = {twitch:'Twitch',youtube:'YouTube',kick:'Kick'};
const localOrigin = 'http://127.0.0.1/*';
let tabId;
let busy = false;
let stopped = false;
let requestError = '';

function setNote(value, error = false) {
  status.textContent = value;
  status.dataset.error = String(error);
  status.hidden = !value;
}

function render(value) {
  const chosen = value.source || value.available;
  const summary = chosen ? `${platformNames[chosen.platform]} · ${chosen.channel}` : 'Open a live Twitch, YouTube, or Kick stream.';
  source.textContent = summary;
  form.hidden = value.active || !value.available;
  stop.hidden = !value.active;
  if (requestError || value.error) setNote(requestError || value.error,true);
  else if (value.active && value.reading && value.count) {
    setNote(`${value.note} ${value.count.toLocaleString()} ${value.count === 1 ? 'message' : 'messages'} received.`);
  } else setNote(value.note || (value.available ? 'Show the live chat before starting.' : 'Then reopen Chat Lens from the browser toolbar.'));
}

async function refresh() {
  if (busy || stopped) return;
  try { render(await chrome.runtime.sendMessage({type:'chat-lens-popup-status',tabId})); }
  catch { setNote('Reopen Chat Lens from the browser toolbar.',true); }
}

form.addEventListener('submit',async event => {
  event.preventDefault();
  if (busy) return;
  requestError = '';
  const pairingCode = code.value;
  busy = start.disabled = true;
  start.textContent = 'Connecting…';
  try {
    const allowed = await chrome.permissions.request({origins:[localOrigin]});
    if (!allowed) {setNote('Allow the connection to Mymio on this computer to read chat.',true);return;}
    const result = await chrome.runtime.sendMessage({type:'chat-lens-popup-start',tabId,code:pairingCode});
    requestError = result.error || '';
    if (result.active) code.value = '';
    if (requestError) setNote(requestError,true);
    else render(result);
  } catch { requestError='Open Mymio on this computer and try again.';setNote(requestError,true); }
  finally {busy = start.disabled = false;start.textContent = 'Start reading';}
});

stop.addEventListener('click',async () => {
  if (busy) return;
  requestError = '';
  busy = stop.disabled = true;
  try { render(await chrome.runtime.sendMessage({type:'chat-lens-popup-stop',tabId})); }
  catch { setNote('Chat Lens could not stop this tab. Close the stream tab to stop reading.',true); }
  finally { busy = stop.disabled = false; }
});

void chrome.tabs.query({active:true,currentWindow:true}).then(([tab]) => {
  tabId = tab?.id;
  void refresh();
  const timer = setInterval(refresh,2000);
  window.addEventListener('pagehide',() => {stopped=true;clearInterval(timer);},{once:true});
}).catch(()=>setNote('This browser could not open Chat Lens.',true));
