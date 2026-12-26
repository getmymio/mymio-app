'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, ExternalLink, FileKey2 } from 'lucide-react';
import { api } from '@/lib/api';

export type YouTubeStatus = {
  configured: boolean;
  connected: boolean;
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

export function YouTubeConnect({ onStatus }: { onStatus: (status: YouTubeStatus) => void }) {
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
      if (credentials && credentials.size > 16384) throw new Error('Choose a desktop OAuth JSON file under 16 KB.');
      const response = await api<YouTubeStatus & { auth_url?: string }>(root + action, {
        method: 'POST', headers, body: credentials ? await credentials.text() : undefined, cache: 'no-store',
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
    {status?.connected ? <div className="cf-row cf-between cf-wrap">
      <span className="cf-row" role="status">
        <CheckCircle2 size={16} aria-hidden="true" />
        Connected to <strong style={{ overflowWrap: 'anywhere' }}>{status.channel_title}</strong>
      </span>
      <button type="button" disabled={!!busy} onClick={() => void change('disconnect')}>Disconnect</button>
    </div> : status && <>
      {!status.configured && <details className="cf-clip-access">
        <summary>First time? Get your Google client file</summary>
        <ol style={{ listStyle: 'decimal', paddingInlineStart: '1.4rem' }}>
          <li>Choose or create a project in Google Cloud and enable YouTube Data API v3.</li>
          <li>Set up Google Auth Platform. If your app is in testing, add your channel’s Google account as a test user.</li>
          <li>In Clients, create a <strong>Desktop app</strong> OAuth client. Download its JSON file and choose it here.</li>
        </ol>
        <div className="cf-row cf-wrap">
          <a href="https://console.cloud.google.com/apis/library/youtube.googleapis.com" {...external}>
            Enable YouTube API <ExternalLink size={13} aria-hidden="true" />
          </a>
          <a href="https://console.cloud.google.com/auth/clients" {...external}>
            Google Auth clients <ExternalLink size={13} aria-hidden="true" />
          </a>
        </div>
      </details>}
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
