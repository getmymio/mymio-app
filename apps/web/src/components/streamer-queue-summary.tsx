'use client';

import {ArrowRight,Clock3,FlaskConical,ListChecks,LoaderCircle,Pause,Radio} from 'lucide-react';
import Link from './app-link';
import {elapsedPreparation,type QueueSummary} from '@/lib/live-queue';

export function StreamerQueueSummary({queue,error,online,onOpen,firstAlert}:{queue:QueueSummary|null;error:string;online:boolean;onOpen:()=>void;firstAlert:boolean}){
  const held=queue?.counts.held??0,reviewing=queue?.counts.reviewing??0,waiting=queue?.counts.queued??0;
  const phase=queue?.active?.delivery_phase;
  const elapsed=elapsedPreparation(queue?.active);
  const title=!online?'Live delivery is offline':error?'Queue status unavailable':!queue?'Checking the alert queue':queue.settings.paused?'Alert delivery is paused':queue.active?phase==='waiting_scene'?'Prepared alert is waiting':phase==='preparing'?'Preparing alert speech':phase==='cooldown'?'Waiting between alerts':'An alert is on air':queue.scene?.paused?'Alerts are waiting for OBS':held?`${held} ${held===1?'alert needs':'alerts need'} your approval`:reviewing?'Checking incoming alerts':waiting?'Alerts are waiting to play':'No alerts waiting';
  const Icon=!online?Radio:!queue&&!error?LoaderCircle:queue?.settings.paused?Pause:queue?.active?Clock3:ListChecks;
  if(firstAlert&&online&&queue&&!error&&!queue.settings.paused&&!queue.scene?.paused&&!queue.active&&!queue.message&&!queue.voice_failure_count&&Object.values(queue.counts).every(count=>count===0)){
    return <section className="sd-delivery-summary" aria-label="Live delivery status">
      <div className="sd-delivery-heading"><span className="sd-delivery-icon"><FlaskConical size={20} aria-hidden="true"/></span><div><h3>Try your first alert in private</h3><p>Type a sample donation in Speech Sandbox to preview it on this computer. You can add a saved voice there, then set up your overlay in OBS.</p></div></div>
      <Link className="button primary" href="/sandbox/?tab=donation">Try a private donation<ArrowRight size={15}/></Link>
    </section>;
  }
  return <section className={`sd-delivery-summary${held?' needs-review':''}`} aria-label="Live delivery status">
    <div className="sd-delivery-heading">
      <span className="sd-delivery-icon"><Icon size={20} aria-hidden="true" className={!queue&&online&&!error?'spin':undefined}/></span>
      <div className="sd-delivery-copy">
        <div role="status"><h3>{title}</h3><p>{!online?'Start Mymio to resume the feed. Your saved review rules stay in place.':error?`${error}${queue?' Last loaded queue counts are shown.':''}`:!queue?'Loading your saved queue and review state.':queue.settings.paused?'Alerts stay in the queue until you resume delivery.':queue.scene?.paused?queue.scene.message:queue.active&&phase==='waiting_scene'?'Prepared audio will play when delivery resumes.':queue.active&&phase==='preparing'?'The overlay appears when speech is ready.':queue.active&&phase==='cooldown'?'The next alert follows your saved gap between alerts.':held?'Held alerts stay private until you approve them.':'Incoming donations follow your saved review and playback settings.'}</p></div>
        {elapsed&&<small>{elapsed}</small>}
        {queue?.message&&<p role="status">{queue.message}</p>}
        {Boolean(queue?.voice_failure_count)&&<p><Link href="/streamer/?tab=queue#voice-errors">View recent voice errors ({queue?.voice_failure_count})</Link></p>}
      </div>
    </div>
    {queue&&<dl className="sd-delivery-counts"><div data-attention={held>0||undefined}><dt>Needs approval</dt><dd>{held}</dd></div><div><dt>Being checked</dt><dd>{reviewing}</dd></div><div><dt>Queued for delivery</dt><dd>{waiting}</dd></div></dl>}
    <button type="button" className={`button ${held?'primary':''}`} onClick={onOpen}>Open review queue<ArrowRight size={15}/></button>
  </section>;
}
