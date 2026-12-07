import {api,mediaUrl} from './api';
import type {SourcePlayback} from './live-queue';

type MediaState = 'playing'|'blocked'|'ended'|'failed';
type Delivery = {id:string; delivered_at?:string};

export function sourcePlaybackLabel(value:SourcePlayback) {
  switch(value.state) {
    case 'unconfirmed': return 'Sent to overlay · No OBS playback confirmation yet';
    case 'playing': return (value.muted?'OBS source playing with its audio element muted':'OBS source started the voice')+(value.intro_skipped?' · Intro sound skipped':'');
    case 'ended': return (value.muted?'OBS voice finished with its audio element muted':'OBS source finished the voice')+(value.intro_skipped?' · Intro sound skipped':'');
    case 'blocked': return 'OBS source blocked audio · Open Interact in OBS to enable audio';
    case 'failed':
      if(value.reason==='interrupted')return 'OBS source closed before the voice finished';
      if(value.reason==='expired')return 'OBS skipped audio after its display time expired';
      if(value.reason==='stalled')return 'OBS skipped stalled audio · Check the Browser Source connection';
      return 'OBS source could not play the voice · Check the Browser Source and audio file';
  }
}

/** Only the paired direct source in OBS can acknowledge a media event. */
export function pairedPlaybackToken() {
  const token = new URLSearchParams(location.hash.slice(1)).get('playback') ?? '';
  if (!/^[a-f0-9]{48}$/.test(token) || window.top !== window || !('obsstudio' in window) || !window.crypto?.randomUUID) return null;
  return token;
}

/** A reconnect can race a temporary Heart restart. Never replay without a positive decision. */
export async function mayResumePlayback(delivery:Delivery & {expires_at?:string},token:string,signal?:AbortSignal){
  const expiry=Date.parse(delivery.expires_at??'');
  for(let attempt=0;attempt<3;attempt++){
    const remaining=Number.isFinite(expiry)?expiry-Date.now():2000;
    if(signal?.aborted||remaining<=0)return null;
    const request=new AbortController();
    const cancel=()=>request.abort();
    signal?.addEventListener('abort',cancel,{once:true});
    const timeout=setTimeout(cancel,Math.min(remaining,1800));
    try{
      const result=await api<{play:boolean}>('/api/live/playback/resume',{method:'POST',
        body:JSON.stringify({alert_id:delivery.id,delivery:delivery.delivered_at}),
        headers:{Authorization:'Bearer '+token},signal:request.signal});
      return typeof result.play==='boolean'?result.play:null;
    }catch(error){
      const status=(error as {status?:number})?.status;
      if(signal?.aborted||(status!==undefined&&status<500)||attempt===2)return null;
    }finally{
      clearTimeout(timeout);signal?.removeEventListener('abort',cancel);
    }
    await new Promise(resolve=>setTimeout(resolve,Math.min(250*(attempt+1),remaining)));
  }
  return null;
}
export function createPlaybackReporter() {
  const token=pairedPlaybackToken();
  if(!token)return null;
  const instance = crypto.randomUUID();
  let current = '', signature = '', sequence = 0;
  return (delivery:Delivery, state:MediaState, muted:boolean, reason?:SourcePlayback['reason'], introSkipped=false) => {
    if (!delivery.delivered_at) return;
    const attempt = delivery.id + '/' + delivery.delivered_at;
    if (current !== attempt) { current = attempt; signature = ''; sequence = 0; }
    const next = [state,muted,reason,introSkipped].join('/');
    if (next === signature) return;
    signature = next;
    const body = JSON.stringify({alert_id:delivery.id, delivery:delivery.delivered_at, instance, sequence:++sequence, state, muted,...(reason?{reason}:{}),...(introSkipped?{intro_skipped:true}:{})});
    const send = () => fetch(mediaUrl('/api/live/playback/receipts'), {
      method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + token}, body,
      credentials:'omit', cache:'no-store', keepalive:true,
    });
    // Delivery order is enforced at Heart. A delayed retry cannot overwrite an end event.
    const retry = () => setTimeout(() => {void send().catch(()=>{});}, 600);
    void send().then(response=>{if(response.status>=500)retry();},retry);
  };
}
