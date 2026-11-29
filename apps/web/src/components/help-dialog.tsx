'use client';

import Link from '@/components/app-link';
import { useEffect, useRef } from 'react';
import { ArrowRight, X } from 'lucide-react';
import {application,appUrl} from '@/lib/application';
import {useInterfaceMode} from './interface-mode';
import {keepDialogTabInside,keepWorkspaceDialogFocus,lockWorkspaceScroll,restoreWorkspaceDialogFocus} from './workspace-dialog-focus';
import {SetupContinuation} from './setup-continuation';
import {FirstVoiceIllustration} from './first-voice-illustration';
import {useHeart} from './heart-context';
import './getting-started.css';

export function HelpDialog({ onClose, onSetup }: { onClose: () => void; onSetup: () => void }) {
  const {advanced}=useInterfaceMode();
  const {health,checkpoints,refreshing,resourceError}=useHeart();
  const ready=Boolean(health?.engine_available&&health.ffmpeg_available!==false&&checkpoints.some(item=>item.model==='OmniVoice'&&item.status==='ready'));
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = dialog.current;
    const returnUrl=window.location.href;
    const unlock=lockWorkspaceScroll();
    element?.showModal();
    return () => { element?.close();unlock();restoreWorkspaceDialogFocus(previous,returnUrl); };
  }, []);
  useEffect(()=>{keepWorkspaceDialogFocus(dialog.current);},[advanced]);
  return <dialog ref={dialog} className="modal help-dialog" aria-labelledby="help-heading" onCancel={event => { event.preventDefault(); onClose(); }} onKeyDown={event => {
    if(event.key==='Tab'&&keepDialogTabInside(event.currentTarget,event.shiftKey))event.preventDefault();
  }} onClick={event => {
    const element = dialog.current;
    if (!element || event.target !== element) return;
    const box = element.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose();
  }}>
    <button className="icon-button modal-close" onClick={onClose} aria-label="Close help"><X size={18}/></button>
    <h2 id="help-heading">Getting started</h2>
    <FirstVoiceIllustration/>
    {ready?<SetupContinuation compact onContinue={onClose}/>:refreshing&&(!health||!checkpoints.length)?<p role="status">Checking the local speech tools…</p>:<div className="setup-continuation is-compact" aria-label="Your next step">
      <p>{!health?'Open the Mymio shortcut on Windows or setup.command on Mac, then check the connection.':resourceError?'Mymio could not confirm which speech tools are installed. Open setup to check again.':'Prepare the speech tools on this computer before generating a preview.'}</p>
      <button type="button" className="button primary" onClick={onSetup}>Open setup wizard <ArrowRight size={15}/></button>
    </div>}
    <details className="help-destinations"><summary>Where do I do each step?</summary><dl>
      <div><dt><Link href="/voices/" onClick={onClose}>My Voices</Link></dt><dd>Manage saved voices. In <Link href="/voices/?section=create" onClick={onClose}>Add a voice</Link>, use your microphone, upload a WAV, or find a speaker in YouTube or local media.</dd></div>
      <div><dt><Link href="/sandbox/?tab=tts" onClick={onClose}>Speech sandbox</Link></dt><dd>Try a message and listen privately.</dd></div>
      {application!=='studio'&&<div><dt><Link href="/streamer/" onClick={onClose}>Streamer dashboard</Link></dt><dd>Choose the voice for your alerts and connect your overlay to OBS.</dd></div>}
      <div><dt><Link href="/studio/?tool=video" onClick={onClose}>Studio</Link></dt><dd>Edit a recording, find stream highlights or add a voiceover.</dd></div>
      {application!=='studio'&&<div><dt><Link href="/streamer/?tab=queue" onClick={onClose}>Review queue</Link></dt><dd>Review held messages and manage playback.</dd></div>}
      <div><dt><Link href="/settings/#workspace-status" onClick={onClose}>Status &amp; setup</Link></dt><dd>Check the local connection and repair missing tools.</dd></div>
      <div><dt><Link href="/settings/#processing" onClick={onClose}>Performance</Link></dt><dd>Choose how Mymio uses your computer.</dd></div>
      <div><dt><Link href="/settings/#voice-expression" onClick={onClose}>Speech defaults</Link></dt><dd>Adjust how messages are read.</dd></div>
    </dl></details>
    {advanced&&<p><Link href="/fine-tuning/" onClick={onClose}>Fine-tuning</Link> lets you train a voice with a larger set of recordings.</p>}
    <button className="button" onClick={onClose}>Got it <ArrowRight size={16}/></button>
    {application!=='workspace'&&<div><a className="help-app-link" href={appUrl(application==='studio'?'live':'studio')}>Open {application==='studio'?'Mymio Live':'Mymio Studio'} <ArrowRight size={14}/></a></div>}
  </dialog>;
}
