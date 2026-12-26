'use client';

import Link from '@/components/app-link';
import { useEffect, useRef } from 'react';
import { ArrowRight, X } from 'lucide-react';
import {MYMIO_RELEASE_URL,MYMIO_SOURCE_ZIP_URL} from '@/lib/release';
import {runnableVoiceCheckpoints} from '@/lib/voice-checkpoint';
import {useInterfaceMode} from './interface-mode';
import {keepDialogTabInside,keepWorkspaceDialogFocus,lockWorkspaceScroll,restoreWorkspaceDialogFocus} from './workspace-dialog-focus';
import {SetupContinuation} from './setup-continuation';
import {FirstVoiceIllustration} from './first-voice-illustration';
import {useHeart} from './heart-context';
import './getting-started.css';
import './help-dialog.css';

function DownloadGuide({onClose}:{onClose:()=>void}) {
  return <details className="help-destinations help-downloads">
    <summary>Downloads and installation</summary>
    <section aria-labelledby="help-download-mymio">
      <h3 id="help-download-mymio">Yap! by Mymio</h3>
      <p>Use Yap! for local voices, spoken alerts, personas, and video editing.</p>
      <div className="help-download-links">
        <a className="button" href={MYMIO_SOURCE_ZIP_URL}>Download the release ZIP</a>
        <a href={MYMIO_RELEASE_URL} target="_blank" rel="noreferrer">View release on GitHub</a>
      </div>
      <ol>
        <li>Use the ZIP link above, or open <strong>Assets</strong> on GitHub and choose <strong>Source code (zip)</strong>.</li>
        <li><strong>Windows x64 (Intel or AMD)</strong> · Right-click the ZIP and choose <strong>Extract All</strong>, then double-click <code>setup.bat</code> in the extracted folder.</li>
        <li><strong>macOS</strong> · Double-click the ZIP in Finder, then open <code>setup.command</code>. If the Python installer opens, finish it and open <code>setup.command</code> again. Speech needs an Apple Silicon Mac.</li>
        <li>Keep <strong>Install OmniVoice and its multilingual voice model</strong> selected if you want voice generation. Leave advanced settings at their defaults, allow about 15 GB of free space for speech setup, and choose <strong>Install and open Yap!</strong>. The v0.2.2 installer calls this <strong>Install and open Mymio</strong>.</li>
      </ol>
      <p>On Windows x64, you can also install Fish Audio Drama 3 from <Link href="/models/#fish-drama3" onClick={onClose}>Models &amp; training</Link> after opening the app.</p>
      <p>If setup stays closed on Windows, right-click the ZIP you downloaded from GitHub and open <strong>Properties</strong>. If <strong>Unblock</strong> appears, select it and extract the ZIP again.</p>
    </section>
    <section aria-labelledby="help-download-larynx">
      <h3 id="help-download-larynx">Larynx for OBS</h3>
      <p>Larynx adds audio filters to OBS Studio. The preview was tested with OBS 33 on 64-bit Windows.</p>
      <div className="help-download-links">
        <a className="button" href="https://github.com/getmymio/Larynx/releases/download/v0.1.0/Larynx-0.1.0-windows-x64.rar">Download Larynx for Windows</a>
        <a href="https://github.com/getmymio/Larynx/releases/tag/v0.1.0" target="_blank" rel="noreferrer">Larynx release on GitHub</a>
      </div>
      <ol>
        <li>Use the Windows link above, or choose <code>Larynx-0.1.0-windows-x64.rar</code> under <strong>Assets</strong> on GitHub. Close OBS and extract the archive with an app that opens RAR files.</li>
        <li>In File Explorer, enter <code>%PROGRAMDATA%\obs-studio\plugins</code> in the address bar. If it doesn’t open, go to <code>%PROGRAMDATA%</code>. Create <code>obs-studio</code> if needed, then create <code>plugins</code> inside it.</li>
        <li>Copy the three folders from the archive’s <strong>plugins</strong> folder into the one you opened. Keep each DLL inside its folder. Windows may ask for administrator permission.</li>
        <li>Open OBS and right-click your microphone source. Choose <strong>Filters</strong>, then <strong>+</strong> under <strong>Audio/Video Filters</strong> and <strong>Larynx by Mymio</strong>. Make a short test recording before going live.</li>
      </ol>
    </section>
  </details>;
}

export function HelpDialog({ onClose, onSetup }: { onClose: () => void; onSetup: () => void }) {
  const {advanced}=useInterfaceMode();
  const {health,checkpoints,refreshing,resourceError}=useHeart();
  const ready=runnableVoiceCheckpoints(health,checkpoints).length>0;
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
    <header className="help-header">
      <h2 id="help-heading">Getting started</h2>
      <button className="icon-button modal-close" onClick={onClose} aria-label="Close help"><X size={18}/></button>
    </header>
    <FirstVoiceIllustration/>
    {ready?<SetupContinuation compact onContinue={onClose}/>:refreshing&&(!health||!checkpoints.length)?<p role="status">Checking the local speech tools…</p>:<div className="setup-continuation is-compact" aria-label="Your next step">
      <p>{!health?'Open the Yap! launcher on Windows or setup.command on Mac, then check the connection.':resourceError?'Yap! could not confirm which speech tools are installed. Open setup to check again.':'Prepare the speech tools on this computer before generating a preview.'}</p>
      <button type="button" className="button primary" onClick={onSetup}>Open setup wizard <ArrowRight size={15}/></button>
    </div>}
    <details className="help-destinations"><summary>Where do I do each step?</summary><dl>
      <div><dt><Link href="/voices/" onClick={onClose}>My Voices</Link></dt><dd>Manage saved voices. In <Link href="/voices/?section=create" onClick={onClose}>Add a voice</Link>, use your microphone, upload a WAV, or find a speaker in YouTube or local media.</dd></div>
      <div><dt><Link href="/sandbox/" onClick={onClose}>Speech sandbox</Link></dt><dd>Test a voice, spoken donation, or persona reply privately.</dd></div>
      <div><dt><Link href="/streamer/" onClick={onClose}>Streamer dashboard</Link></dt><dd>Choose the voice for your alerts and connect your overlay to OBS.</dd></div>
      <div><dt><Link href="/addons/" onClick={onClose}>Add-ons</Link></dt><dd>Find optional tools for music, dubbing, video editing and avatars.</dd></div>
      <div><dt><Link href="/streamer/?tab=queue" onClick={onClose}>Review queue</Link></dt><dd>Review held messages and manage playback.</dd></div>
      <div><dt><Link href="/settings/#workspace-status" onClick={onClose}>Status &amp; setup</Link></dt><dd>Check the local connection and repair missing tools.</dd></div>
      <div><dt><Link href="/settings/#processing" onClick={onClose}>Performance</Link></dt><dd>Choose how Yap! uses your computer.</dd></div>
      <div><dt><Link href="/settings/#voice-expression" onClick={onClose}>Speech defaults</Link></dt><dd>Adjust how messages are read.</dd></div>
    </dl></details>
    <DownloadGuide onClose={onClose}/>
    {advanced&&<p><Link href="/fine-tuning/" onClick={onClose}>Fine-tuning</Link> lets you train a voice with a larger set of recordings.</p>}
    <footer className="help-footer"><button className="button" onClick={onClose}>Got it</button></footer>
  </dialog>;
}
