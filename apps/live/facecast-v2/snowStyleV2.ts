import {effectStyleRegistryV2,isEffectStyleId} from './effectStyleRegistryV2.js';
import type {StyleId} from './styleRegistryV2.js';

const snowWindow=window as Window & {MymioFacecastSnowLook?: {colors:readonly string[];pixel:boolean}};
let revision=0;
function paintStyle(style:StyleId) {
  const {palette,fps}=effectStyleRegistryV2[style];
  snowWindow.MymioFacecastSnowLook={colors:palette,pixel:Boolean(fps)};
  window.dispatchEvent(new Event('facecast-snow-art'));
}
paintStyle('ANIME_LIVE2D');

let socket:WebSocket|undefined;
let retry:number|undefined;
async function readStyle() {
  const current=revision;
  try {
    const reply=await fetch('/api/facecast/v2/effects-style',{cache:'no-store',signal:AbortSignal.timeout(5000)});
    if (!reply.ok) return;
    const {style}=await reply.json();
    if (revision===current && isEffectStyleId(style)) paintStyle(style);
  } catch {}
}
function connect() {
  if (!/^https?:$/.test(location.protocol) || socket) return;
  const url=new URL('/ws/events?delivery=2',location.href);
  url.protocol=location.protocol==='https:'?'wss:':'ws:';
  const connection=socket=new WebSocket(url);
  connection.addEventListener('message',({data})=>{
    if (typeof data!=='string' || data.length>1024) return;
    let event;
    try { event=JSON.parse(data); } catch { return; }
    if (!event || typeof event!=='object') return;
    if (event.type==='connected') void readStyle();
    else if (event.type==='facecast_effect_style_changed' && isEffectStyleId(event.style)) {
      ++revision;
      paintStyle(event.style);
    }
  });
  connection.addEventListener('close',()=>{
    if (socket!==connection) return;
    socket=undefined;
    retry=window.setTimeout(connect,3000);
  });
}
void readStyle();
connect();
window.addEventListener('pagehide',()=>{
  window.clearTimeout(retry);
  const previous=socket;
  socket=undefined;
  previous?.close();
});
window.addEventListener('pageshow',event=>{ if (event.persisted) connect(); });
