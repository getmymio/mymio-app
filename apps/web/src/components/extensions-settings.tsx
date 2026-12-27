'use client';

import {useEffect, useRef, useState} from 'react';
import {ArrowDownToLine, ArrowRight, ArrowUpRight, Check, ChevronDown, CircleAlert, LoaderCircle} from 'lucide-react';
import {addOnIcons, canOpenAddOn, type Extension} from '@/lib/add-ons';
import {api} from '@/lib/api';
import {useAddOns} from './add-ons-context';
import './extensions-settings.css';

const statusLabels = {
  available: 'Available', bundled: 'Local build', installing: 'Installing', installed: 'Installed', error: 'Install failed',
};
type InstallFocus = {id: string; trigger: HTMLButtonElement};
type Submission = {id: string; checking: boolean};
type ReleaseCheck = {latest_version: string; update_target: string | null};

function AddOnRow({extension, submitting, cancelling, submit, cancel, actionError, result}: {
  extension: Extension;
  submitting: Submission | null;
  cancelling: string | null;
  submit: (extension: Extension, trigger: HTMLButtonElement, target?: string | null) => void;
  cancel: (extension: Extension) => void;
  actionError?: string;
  result?: ReleaseCheck;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const included = extension.id === 'revoice';
  const Icon = addOnIcons(extension.id);
  const open = canOpenAddOn(extension);
  const progress = extension.installation;
  const checking = submitting?.id === extension.id && submitting.checking;
  const working = submitting?.id === extension.id || extension.status === 'installing';
  const stopping = cancelling === extension.id || progress?.phase === 'cancelling';
  const failed = !working && !result && extension.status === 'error';
  const status = included ? (open ? 'Included' : 'Files missing')
    : stopping ? 'Stopping installation' : checking ? 'Checking' : working ? 'Installing'
    : extension.restart_required ? 'Restart required'
    : result ? (result.update_target ? 'Update available' : 'Up to date')
    : failed && open ? 'Update failed'
    : statusLabels[extension.status];
  const label = checking ? 'Checking…' : working ? 'Installing…'
    : result?.update_target ? `Update to ${result.latest_version}`
    : open ? 'Check for update' : failed ? 'Try again' : 'Install';
  const actionName = !open || working ? `${label} ${extension.name}`
    : result?.update_target ? `Update ${extension.name} to ${result.latest_version}` : `Check for ${extension.name} updates`;
  const message = actionError || (stopping ? 'Waiting for the download to stop…' : null)
    || (extension.restart_required ? 'Restart Yap! to use the downloaded build.' : null)
    || (result || checking ? null : extension.message);
  const headingId = `extension-${extension.id}`;
  const detailsId = `${headingId}-details`;
  const issue = Boolean(actionError || failed || extension.restart_required || (included && !open));
  const total = progress?.phase === 'downloading' ? progress.total_bytes : null;
  const percent = total && progress ? Math.min(100, Math.floor(100 * progress.downloaded_bytes / total)) : null;
  const actionButton = <button type="button" className={`button small${open ? '' : ' primary'}`}
      aria-label={actionName} aria-disabled={working || Boolean(submitting)}
      onClick={event => submit(extension, event.currentTarget, result?.update_target)}>
    {!open && !working && <ArrowDownToLine size={15} aria-hidden="true"/>}{label}
  </button>;

  return <li className="extension-row" aria-labelledby={headingId} data-expanded={expanded}>
    <div className="extension-icon"><Icon size={22} aria-hidden="true"/></div>
    <div className="extension-content">
      <div className="extension-heading"><h3 id={headingId} tabIndex={-1}>{extension.name}</h3></div>
      <p>{extension.description}{included && open && ' Revoice updates with Yap!'}</p>
      {message && <p className="extension-message" role={actionError || failed ? 'alert' : undefined}>{message}</p>}
      {percent !== null && total && progress && <div className="extension-download">
        <progress aria-label={`Downloading ${extension.name}`} className="extension-progress"
          max={total} value={progress.downloaded_bytes}/>
        <span aria-hidden="true">{percent}%</span>
      </div>}
    </div>
    <span className="extension-status" role="status" data-state={issue ? 'issue' : working ? 'working' : open ? 'ready' : 'available'}>
      {issue ? <CircleAlert size={15} aria-hidden="true"/> : working ? <LoaderCircle size={15} className="spin" aria-hidden="true"/>
        : open ? <Check size={15} aria-hidden="true"/> : null}
      <span>{status}{extension.version && !working ? <span className="extension-version"> · {extension.version}</span> : null}</span>
    </span>
    <div className="extension-actions">
      {!included && <button ref={detailsButton} type="button" className="extension-more" aria-label={`Details for ${extension.name}`}
        aria-controls={detailsId} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        Details<ChevronDown size={15} aria-hidden="true"/>
      </button>}
      {progress?.can_cancel && <button type="button" className="button small" disabled={Boolean(cancelling) || stopping}
        onClick={() => cancel(extension)} aria-label={`Cancel installation of ${extension.name}`}>Cancel install</button>}
      {!included && extension.status !== 'bundled' && !extension.restart_required && !progress?.can_cancel &&
        (!open || (extension.version && (!working || checking))) && actionButton}
      {open && <a className="button small" href={extension.open_path} aria-label={`Open ${extension.name}`} data-add-on-open>
        Open<ArrowRight size={15} aria-hidden="true"/>
      </a>}
    </div>
    {!included && <div className="extension-details" id={detailsId} hidden={!expanded} onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setExpanded(false);
      detailsButton.current?.focus();
    }}>
      {extension.id === 'akustia' && extension.active_build && <ul className="extension-builds" aria-label="Akustia builds">
        <li>Active {extension.version} <code>{extension.active_build}</code></li>
        {extension.installed_build !== extension.active_build && extension.installed_build &&
          <li>Downloaded {extension.installed_version} <code>{extension.installed_build}</code></li>}
        {extension.host_api && <li>Mymio host API {extension.host_api}</li>}
      </ul>}
      <div className="extension-options">
        <a href={extension.website} aria-label={`About ${extension.name}`} target="_blank" rel="noreferrer">Website <ArrowUpRight size={13} aria-hidden="true"/></a>
        <a href={extension.repository} aria-label={`${extension.name} on GitHub`} target="_blank" rel="noreferrer">GitHub <ArrowUpRight size={13} aria-hidden="true"/></a>
      </div>
    </div>}
  </li>;
}

export function ExtensionsSettings() {
  const {extensions, loadError, refresh, markInstalling} = useAddOns();
  const [actionErrors, setActionErrors] = useState<Partial<Record<string, string>>>({});
  const [checks, setChecks] = useState<Partial<Record<string, ReleaseCheck & {version: string | null}>>>({});
  const [submitting, setSubmitting] = useState<Submission | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const installRequest = useRef<AbortController | null>(null);
  const cancelRequest = useRef<AbortController | null>(null);
  const installFocus = useRef<InstallFocus | null>(null);
  const panel = useRef<HTMLElement>(null);
  const lastFragment = useRef('');

  useEffect(() => () => {installRequest.current?.abort(); cancelRequest.current?.abort();}, []);

  useEffect(() => {
    if (!extensions) return;
    function followFragment() {
      let fragment = '';
      try { fragment = decodeURIComponent(window.location.hash.slice(1)); } catch {}
      if (lastFragment.current === fragment) return;
      const heading = document.getElementById(fragment);
      if (!heading?.matches('.extension-heading h3') || !panel.current?.contains(heading)) {
        lastFragment.current = '';
        return;
      }
      lastFragment.current = fragment;
      heading.scrollIntoView({block: 'nearest'});
      heading.focus({preventScroll: true});
    }
    followFragment();
    window.addEventListener('hashchange', followFragment);
    return () => window.removeEventListener('hashchange', followFragment);
  }, [extensions]);

  useEffect(() => {
    const pending = installFocus.current;
    const extension = pending && extensions?.find(entry => entry.id === pending.id);
    if (!pending || !extension || submitting || extension.status === 'installing') return;
    installFocus.current = null;
    if (pending.trigger.isConnected || document.activeElement !== document.body) return;
    const heading = document.getElementById(`extension-${pending.id}`);
    const openButton = heading?.closest('li')?.querySelector<HTMLAnchorElement>('[data-add-on-open]');
    (openButton ?? heading)?.focus({preventScroll: true});
  }, [extensions, submitting]);

  async function submit(extension: Extension, trigger: HTMLButtonElement, target?: string | null) {
    if (installRequest.current || extension.status === 'installing' || extension.restart_required ||
        extension.id === 'revoice' || extension.status === 'bundled') return;
    const controller = new AbortController();
    installRequest.current = controller;
    const checking = canOpenAddOn(extension) && !target;
    if (!checking && document.activeElement === trigger) installFocus.current = {id: extension.id, trigger};
    setSubmitting({id: extension.id, checking});
    setActionErrors(previous => ({...previous, [extension.id]: undefined}));
    setChecks(previous => ({...previous, [extension.id]: undefined}));
    try {
      const path = `/api/extensions/${encodeURIComponent(extension.id)}`;
      const options = {headers: {'X-Mymio-Launchpad': '1'}, signal: controller.signal};
      if (checking) {
        const result = await api<ReleaseCheck>(`${path}/check`, {...options, cache: 'no-store'});
        if (!controller.signal.aborted) {
          setChecks(previous => ({...previous, [extension.id]: {...result, version: extension.version}}));
        }
        return;
      }
      const query = target ? `?target=${encodeURIComponent(target)}` : '';
      await api(`${path}/install${query}`, {...options, method: 'POST'});
      if (!controller.signal.aborted) {
        markInstalling(extension.id);
        await refresh();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setActionErrors(previous => ({
          ...previous, [extension.id]: error instanceof Error ? error.message : 'Could not reach Yap! Try again.',
        }));
      }
    } finally {
      if (!controller.signal.aborted) {
        installRequest.current = null;
        setSubmitting(null);
      }
    }
  }

  async function cancel(extension: Extension) {
    if (!extension.installation?.can_cancel || cancelRequest.current) return;
    const controller = new AbortController();
    cancelRequest.current = controller;
    setCancelling(extension.id);
    setActionErrors(previous => ({...previous, [extension.id]: undefined}));
    try {
      await api(`/api/extensions/${encodeURIComponent(extension.id)}/cancel`, {
        method: 'POST', headers: {'X-Mymio-Launchpad':'1'}, signal: controller.signal,
      });
    } catch (error) {
      if (!controller.signal.aborted) setActionErrors(previous => ({...previous,
        [extension.id]: error instanceof Error ? error.message : 'Could not stop the installation. Try again.'}));
    } finally {
      if (!controller.signal.aborted) {
        await refresh();
        if (!controller.signal.aborted) {
          cancelRequest.current = null;
          setCancelling(null);
        }
      }
    }
  }

  const owned = (extension: Extension) => extension.id === 'revoice' || canOpenAddOn(extension) || extension.restart_required;
  const yours = extensions?.filter(owned) ?? [];
  const available = extensions?.filter(extension => !owned(extension)) ?? [];
  const row = (extension: Extension) => <AddOnRow key={extension.id} extension={extension}
    submitting={submitting} cancelling={cancelling} submit={submit} cancel={cancel} actionError={actionErrors[extension.id]}
    result={checks[extension.id]?.version === extension.version ? checks[extension.id] : undefined}/>;

  return <section ref={panel} className="extensions-panel" aria-label="Manage add-ons">
    {loadError && <div className="panel extensions-notice">
      <p role="alert">{loadError}</p>
      <button type="button" className="button small" onClick={() => void refresh()}>Try again</button>
    </div>}
    {!extensions && !loadError && <p className="panel extensions-notice" role="status">Checking your add-ons…</p>}
    {extensions?.length === 0 && <p className="panel extensions-notice" role="status">No add-ons are available.</p>}
    {Boolean(extensions?.length) && <div className="extensions-groups">
      {Boolean(yours.length) && <section className="extensions-group" aria-label="Your add-ons">
        <h2>Your add-ons <span aria-hidden="true">{yours.length}</span></h2>
        <ul className="panel extensions-list">{yours.map(row)}</ul>
      </section>}
      {Boolean(available.length) && <section className="extensions-group" aria-label="Available to install">
        <h2>Available to install <span aria-hidden="true">{available.length}</span></h2>
        {!yours.length && <p className="extensions-hint">Add-ons appear in the sidebar after you install them.</p>}
        <ul className="panel extensions-list">{available.map(row)}</ul>
      </section>}
    </div>}
  </section>;
}
