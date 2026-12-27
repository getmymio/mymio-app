'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, ExternalLink, FileKey2 } from 'lucide-react';
import { api } from '@/lib/api';

export type YouTubeStatus = {
  configured: boolean;
  connected: boolean;
  can_schedule_private?: boolean;
  pending: boolean;
  channel_id: string;
  channel_title: string;
  persistent: boolean;
  message: string;
};

const root = '/api/studio/video/youtube/';
const headers = { 'X-Mymio-YouTube': '1', 'Content-Type': 'application/json' };
const external = { target: '_blank', rel: 'noopener noreferrer' };
const failure = (error: unknown) => error instanceof Error ? error.message : 'Unable to connect to YouTube.';

async function desktopClient(file:File) {
  if (file.size > 16384) throw new Error('Choose the desktop OAuth JSON file under 16 KB.');
  let raw;
  try { raw = JSON.parse(await file.text()); }
  catch { throw new Error('This file is unreadable. Choose the JSON you downloaded from Google Auth Platform.'); }
  if (raw?.web) throw new Error('This file is for a Web application. Create a Desktop app client instead.');
  if (raw?.type==='service_account') throw new Error('This is a service account. Choose Desktop app in Google Auth Platform → Clients.');
  const {client_id,client_secret}=raw?.installed ?? {};
  if (!client_id || !client_secret) throw new Error('Choose the original client_secret…json download for a Desktop app. An API key cannot sign in to a channel.');
  return JSON.stringify({installed:{client_id,client_secret}});
}

function GoogleSetup() {
  return <div className="cw-oauth">
    <h4>One-time Google setup</h4>
    <p>Yap! uses Google OAuth. For your own channel, use the Google account that manages it. If you have a desktop client file already, choose it below.</p>
    <ol>
      <li>Open <a href="https://console.cloud.google.com/auth/overview/personal" {...external}>Google Personal setup</a>. Create a project or select an existing Personal project. Only its creator can sign in.</li>
      <li>Choose <b>Desktop app</b>. Read the terms, accept if you agree and click <b>Continue</b>. Click <b>Download JSON</b> before closing the window.</li>
      <li>Open <a href="https://console.cloud.google.com/apis/library/youtube.googleapis.com" {...external}>YouTube Data API v3</a> in the same project and click <b>Enable</b>. If you see Manage, it’s enabled.</li>
      <li>Choose the downloaded <b>client_secret…json</b> below. Click <b>Connect YouTube</b>, select your channel in Google and allow both permissions.</li>
    </ol>
    <details><summary>Already using External or setting up a shared project?</summary>
    <ol>
      <li><a href="https://console.cloud.google.com/projectcreate" {...external}>Create a project</a> named <b>Yap Studio</b> or select an existing one. Open <a href="https://console.cloud.google.com/apis/library/youtube.googleapis.com" {...external}>YouTube Data API v3</a> and click <b>Enable</b>.</li>
      <li>Open <a href="https://console.cloud.google.com/auth/branding" {...external}>Google Auth Platform</a>. Choose <b>Get started</b> if prompted. Enter <b>Yap Studio</b> and a support email. For users outside your organisation, choose <b>External</b>. Enter your contact email, accept Google’s terms if you agree and finish setup.</li>
      <li>In <a href="https://console.cloud.google.com/auth/audience" {...external}>Audience</a>, if the project is in Testing, add the Google email you use for your channel under <b>Test users</b>.</li>
      <li>Under <a href="https://console.cloud.google.com/auth/scopes" {...external}>Data Access</a>, choose <b>Add or remove scopes</b>. Find the YouTube permissions ending in <code>youtube.readonly</code> and <code>youtube.upload</code>. Select both, update and save.</li>
      <li><a href="https://console.cloud.google.com/auth/clients" {...external}>Create a desktop client</a>. Choose <b>Create client → Desktop app</b>, name it, click <b>Create</b> and <b>Download JSON</b>. Yap! handles the return address automatically.</li>
      <li>Choose that <b>client_secret…json</b> file below. Keep it private. Then click <b>Connect YouTube</b> and select your channel on Google.</li>
    </ol>
    <small>In Testing, Google access expires after seven days. <a href="https://support.google.com/cloud/answer/15549945" {...external}>Check before planning a long series</a>.</small>
    </details>
    <details><summary>Can I share the JSON?</summary>
      <p>Keep your personal file private. It identifies the Google project and anyone with a copy can read it. Each channel still needs its own sign-in. Ask other users to follow these steps with their own project.</p>
      <p>Distributing an app? Use a dedicated production project, plan for shared quotas and complete Google’s required checks. <a href="https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification" {...external}>Google’s verification guide</a></p>
    </details>
    <details><summary>Trouble signing in?</summary>
      <p>Access blocked? Check you added the exact Google account in Audience. Missing download? Create a new Desktop app client and save the JSON when Google displays it. If the browser blocks sign-in, click Continue on Google.</p>
    </details>
  </div>;
}

export function YouTubeConnect({ onStatus,manage=false }: { onStatus: (status: YouTubeStatus) => void; manage?:boolean }) {
  const [status, setStatus] = useState<YouTubeStatus>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [signInLink, setSignInLink] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const notify = useRef(onStatus);
  notify.current = onStatus;
  const apply = useCallback((value: YouTubeStatus) => {
    if (!value.pending) setSignInLink('');
    setStatus(value);
    notify.current(value);
  }, []);

  // Poll just while the desktop callback is waiting for the user in another tab.
  useEffect(() => {
    if (busy || (status && !status.pending) || error) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const value = await api<YouTubeStatus>(root + 'status', { cache: 'no-store', signal: controller.signal });
        if (!controller.signal.aborted) apply(value);
      } catch (err) {
        if (!controller.signal.aborted) setError(failure(err));
      }
    }, status ? 1400 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [apply, busy, error, status]);

  async function change(action: 'config' | 'connect' | 'disconnect', credentials?: File) {
    if (busy) return;
    setBusy({ config: 'Checking credentials…', connect: 'Opening Google…', disconnect: 'Disconnecting…' }[action]);
    setError('');
    // Start a tab during the user gesture. Keep a plain link for popup blockers.
    const tab = action === 'connect' ? window.open('', '_blank') : null;
    if (tab) tab.opener = null;
    try {
      const response = await api<YouTubeStatus & { auth_url?: string }>(root + action + (manage&&action==='connect'?'?manage=true':''), {
        method: 'POST', headers, body: credentials ? await desktopClient(credentials) : undefined, cache: 'no-store',
      });
      const { auth_url, ...value } = response;
      apply(value);
      if (action === 'connect') {
        if (!auth_url?.startsWith('https://accounts.google.com/o/oauth2/v2/auth?')) {
          throw new Error('No Google sign-in link was returned. Cancel sign-in and retry.');
        }
        setSignInLink(auth_url);
        if (tab && !tab.closed) tab.location.replace(auth_url);
      }
    } catch (err) {
      tab?.close();
      setError(failure(err));
    } finally {
      setBusy('');
    }
  }

  return <section className="cw-stack" aria-label="YouTube connection">
    {manage&&!status?.can_schedule_private&&<div className="cw-stack">
      <h4>Allow changes to private uploads</h4>
      <p>Google’s video management permission includes editing and deleting videos. Yap! uses it here to schedule existing private uploads. Select the same channel and allow all requested permissions.</p>
      <small>For an External project, add <code>youtube.force-ssl</code> in <a href="https://console.cloud.google.com/auth/scopes" {...external}>Data Access</a>.</small>
    </div>}
    {status?.connected&&manage&&!status.can_schedule_private?<div className="cw-stack">
      <p>Channel · {status.channel_title}</p>
      {status.pending&&signInLink?<a href={signInLink} {...external}>Continue on Google</a>:
        <button className="cf-primary" disabled={!!busy} onClick={()=>void change('connect')}>Allow scheduling on Google</button>}
      {status.message&&<small role="status">{status.message}</small>}
    </div>:status?.connected ? <div className="cf-row cf-between cf-wrap">
      <span className="cf-row" role="status">
        <CheckCircle2 size={16} aria-hidden="true" />
        Connected to <strong style={{ overflowWrap: 'anywhere' }}>{status.channel_title}</strong>
      </span>
      <button type="button" disabled={!!busy} onClick={() => void change('disconnect')}>Disconnect</button>
      <small>{manage?'Permission granted. Go back to review your schedule.':'You can now upload from Studio. Review the videos, check the channel and confirm the upload or schedule.'}</small>
    </div> : status && <>
      {!status.configured ? <GoogleSetup/> : !status.pending && <>
        <h4>Sign in with Google</h4>
        <p>Your app is registered. Choose the Google account that manages your channel, then allow the requested permissions.</p>
      </>}
      <div className="cf-row cf-wrap">
        {status.pending ? <>
          {signInLink ? <a className="cf-primary" href={signInLink} {...external}>Continue on Google <ExternalLink size={14} aria-hidden="true" /></a>
            : <button type="button" disabled={!!busy} onClick={() => void change('connect')}>Reopen sign-in</button>}
          <button type="button" disabled={!!busy} onClick={() => void change('disconnect')}>Cancel sign-in</button>
        </> : <>
          {status.configured && <button type="button" className="cf-primary" disabled={!!busy}
            onClick={() => void change('connect')}>Connect YouTube <ExternalLink size={14} aria-hidden="true" /></button>}
          <input type="file" hidden ref={file} accept=".json,application/json" aria-label="Desktop OAuth client JSON"
            onChange={event => {
              const selected = event.target.files?.[0];
              event.target.value = '';
              if (selected) void change('config', selected);
            }} />
          <button type="button" disabled={!!busy} className={status.configured ? '' : 'cf-primary'}
            onClick={() => file.current?.click()}><FileKey2 size={15} aria-hidden="true" />
            {status.configured ? 'Change client file' : 'Choose desktop client JSON'}
          </button>
        </>}
      </div>
      <p>Google will ask for permission to check your channel and upload videos. Connecting sends no clips.</p>
    </>}
    {(busy || (!status && !error) || (!status?.connected && status?.message)) && <div role="status" className="cw-muted">
      {busy || (!status && !error ? 'Checking YouTube connection…' : !status?.connected && status?.message)}
    </div>}
    {error && <div className="cf-row cf-wrap">
      <span className="cw-error" role="alert">{error}</span>
      <button type="button" disabled={!!busy} onClick={() => {
        setError(''); setStatus(undefined);
      }}>Check connection</button>
    </div>}
    {status && !status.persistent && <p>Sign-in and interrupted transfers last for this session only. Keep Yap! open until uploads finish.</p>}
  </section>;
}
