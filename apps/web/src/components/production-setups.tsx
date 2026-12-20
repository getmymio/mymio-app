'use client';

import {useCallback, useEffect, useRef, useState} from 'react';
import {ArrowDown, ArrowRight, Check, ClipboardCheck, Layers, Plus, RotateCcw} from 'lucide-react';
import {api} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {showSetupChanged} from '@/lib/show-setup-selection';
import {ChatDialog} from './chat-dialog';
import './production-setups.css';

const endpoint = '/api/production/setups';
const panelId = 'production-setups';
const linkLabels = {
  cue_plan: 'Cue Cards plan',
  board: 'Launchpad board',
  output_plan: 'Output plan',
  voice: 'Default voice',
  look: 'Default alert look',
};
const obsLabels = {profile: 'OBS profile', collection: 'Scene collection', scene: 'Opening scene'};
const labels = {...linkLabels, ...obsLabels};
type LinkKey = keyof typeof linkLabels;
type ObsKey = keyof typeof obsLabels;
type ChoiceKey = keyof typeof labels;
type Choices = Record<ChoiceKey, string | null>;
type Setup = {id: string | null; name: string; choices: Choices};
type Saved = Setup & {id: string; checked: string[]; version: string};
type Option = {id: string; name: string};
type Workspace = {
  setups: Saved[];
  active: Setup | null;
  previous: Setup | null;
  recovery: boolean;
  current: Choices;
  resources: Record<LinkKey, Option[]>;
  obs: (Record<ObsKey, string[]> & {current: Record<ObsKey, string>}) | null;
  blocked: string | null;
  checklist_labels: Record<string, string>;
};
type Review = {
  target: Setup;
  changes: {key: ChoiceKey; before: string | null; after: string | null}[];
  reasons: string[];
  notes?: string[];
  token: string;
};
type Dialog = {kind: 'edit'; id: string | null; name: string; choices: Choices; version: string | null}
  | {kind: 'review'; id: string; review: Review}
  | {kind: 'remove'; row: Saved};

function command<T>(method: string, path = '', body?: object) {
  return api<T>(endpoint + path, {
    method,
    headers: {'X-Mymio-Production-Tools': '1'},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
}

function described(error: unknown) {
  return error instanceof Error ? error.message : 'Mymio could not complete this show setup request.';
}

function choiceName(key: ChoiceKey, value: string | null, workspace: Workspace) {
  if (value == null) return key === 'voice' || key === 'look' ? 'App default' : 'None selected';
  if (key in obsLabels) return value;
  return workspace.resources[key as LinkKey].find(option => option.id === value)?.name ?? 'Unavailable';
}

export function ProductionSetups({online = true}: {online?: boolean}) {
  useProducerAnchor(panelId);
  const [open, setOpen] = useState(false);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const panel = useRef<HTMLDetailsElement>(null);
  const working = useRef(false);
  const read = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    read.current?.abort();
    const scope = new AbortController();
    read.current = scope;
    try {
      const value = await api<Workspace>(endpoint, {signal: scope.signal});
      if (!scope.signal.aborted) setWorkspace(value);
    } catch (error) {
      if (!scope.signal.aborted) setProblem(described(error));
    }
  }, []);

  useEffect(() => {
    if (online && open) void refresh();
    return () => read.current?.abort();
  }, [open, online, refresh]);

  async function run(label: string, action: () => Promise<void>) {
    if (working.current || !online) return;
    working.current = true;
    setBusy(label);
    setProblem('');
    setNotice('');
    try {
      await action();
    } catch (error) {
      setProblem(described(error));
      await refresh();
    } finally {
      working.current = false;
      setBusy('');
    }
  }

  function edit(row?: Saved) {
    if (!workspace) return;
    setProblem('');
    setDialog({kind: 'edit', id: row?.id ?? null, name: row?.name ?? '',
      choices: {...(row?.choices ?? workspace.current)}, version: row?.version ?? null});
  }

  function save() {
    if (!dialog || dialog.kind !== 'edit' || !dialog.name.trim()) return;
    const draft = dialog;
    void run('Saving setup…', async () => {
      const value = await command<Saved>(draft.id ? 'PUT' : 'POST', draft.id ? '/' + draft.id : '',
        {name: draft.name.trim(), choices: draft.choices, expected: draft.version});
      setSelected(value.id);
      setDialog(null);
      setNotice('Show setup saved. Review and apply it when you are ready.');
      await refresh();
    });
  }

  function review(id: string) {
    void run('Checking current setup…', async () => {
      setDialog({kind: 'review', id, review: await command<Review>('GET', '/review/' + id)});
    });
  }

  function apply() {
    if (!dialog || dialog.kind !== 'review' || dialog.review.reasons.length) return;
    const {id, review} = dialog;
    void run(id === 'previous' ? 'Restoring setup…' : 'Applying setup…', async () => {
      const value = await command<Workspace>('POST', '/apply', {setup: id, token: review.token});
      setWorkspace(value);
      setSelected(value.active?.id ?? null);
      setDialog(null);
      setNotice(id === 'previous' ? 'Previous show setup restored.' : 'Show setup applied. Rehearse it before going live.');
      window.dispatchEvent(new Event(showSetupChanged));
    });
  }

  function checklist(row: Saved, items: string[]) {
    void run('Saving rehearsal check…', async () => {
      const updated = await command<Saved>('PUT', '/' + row.id + '/checklist', {
        items, expected: row.version,
      });
      setWorkspace(current => current ? {...current, setups: current.setups.map(value => value.id === row.id ? updated : value)} : current);
    });
  }

  function remove(row: Saved) {
    void run('Removing saved setup…', async () => {
      await command('DELETE', '/' + row.id + '?expected=' + encodeURIComponent(row.version));
      setDialog(null);
      setSelected(null);
      setNotice('Show setup removed.');
      await refresh();
    });
  }

  const row = workspace?.setups.find(value => value.id === selected)
    ?? workspace?.setups.find(value => value.id === workspace.active?.id) ?? workspace?.setups[0];
  const choices = row?.choices;
  const matchesActive = Boolean(row && !workspace?.recovery && row.id === workspace?.active?.id
    && (Object.keys(labels) as ChoiceKey[]).every(key => row.choices[key] === workspace.active?.choices[key]));

  return <details ref={panel} id={panelId} className="panel producer-tool show-setups" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span><Layers size={18}/>Show setups</span>{workspace?.active && <small>{workspace.active.name}</small>}</summary>
    <div className="show-setup-content">
      <p className="muted">Save the OBS setup and Mymio controls for each show. Switch setups off air, then run through your rehearsal checks.</p>
      {!online && <p role="status">Start Mymio Heart to manage show setups.</p>}
      {online && !workspace && !problem && <p role="status">Checking your workspace…</p>}
      {workspace && <>
        {workspace.recovery && <p role="status" className="show-setup-warning">A switch needs attention. Review the previous show setup and restore it when OBS is off air.</p>}
        <div className="show-setup-actions">
          <button className="button primary" type="button" disabled={!online || Boolean(busy)} onClick={() => edit()}><Plus size={15}/>Save a show setup</button>
          {workspace.previous && <button className="button" type="button" disabled={!online || Boolean(busy)} onClick={() => review('previous')}><RotateCcw size={15}/>Restore previous setup</button>}
          <button className="text-button" type="button" disabled={!online || Boolean(busy)} onClick={() => void run('Refreshing…', refresh)}>Refresh</button>
        </div>
        {row && choices && <>
          <div className="show-setup-current">
            <label>Saved show<select value={row.id} onChange={event => {setSelected(event.target.value);setProblem('');setNotice('');}}>
              {workspace.setups.map(value => <option key={value.id} value={value.id}>{value.name}{value.id === workspace.active?.id ? ' · Applied' : ''}</option>)}
            </select></label>
            <div className="show-setup-actions">
              <button className="button" type="button" disabled={!online || Boolean(busy) || workspace.recovery} onClick={() => review(row.id)}>Review and switch<ArrowRight size={15}/></button>
              <button className="text-button" type="button" disabled={!online || Boolean(busy)} onClick={() => edit(row)}>Edit setup</button>
            </div>
          </div>
          <dl className="show-setup-values">
            {(Object.keys(labels) as ChoiceKey[]).filter(key => choices[key] != null).map(key => <div key={key}><dt>{labels[key]}</dt><dd>{choiceName(key, choices[key], workspace)}</dd></div>)}
          </dl>
          <details className="show-setup-rehearsal">
            <summary><ClipboardCheck size={16}/>Rehearsal checklist <span>{row.checked.length} of {Object.keys(workspace.checklist_labels).length} checked</span></summary>
            <p className="muted">{matchesActive ? 'Run these checks before you broadcast.' : 'Apply this show setup before marking its rehearsal checks.'}</p>
            <div className="show-setup-links">
              <a href={appUrl('live', '/sandbox/?tab=rehearsal')}>Open Greenroom</a>
              {choices.cue_plan && <a href={appUrl('live', '/cue-cards/?plan=' + encodeURIComponent(choices.cue_plan))}>Open Cue Cards plan</a>}
              {choices.board && <a href={appUrl('live', '/launchpad/?board=' + encodeURIComponent(choices.board))}>Open Launchpad board</a>}
              {choices.output_plan && <a href={appUrl('live', '/streamer/?tab=dashboard#broadcast-outputs')}>Open broadcast outputs</a>}
            </div>
            {Object.entries(workspace.checklist_labels).map(([item, label]) => <label className="show-setup-check" key={item}>
              <input type="checkbox" checked={row.checked.includes(item)} disabled={!matchesActive || !online || Boolean(busy)}
                onChange={event => checklist(row, event.target.checked ? [...row.checked, item] : row.checked.filter(value => value !== item))}/>{label}
            </label>)}
            {matchesActive && row.checked.length > 0 && <button type="button" className="text-button" disabled={!online || Boolean(busy)}
              onClick={() => checklist(row, [])}>Clear rehearsal checks</button>}
          </details>
        </>}
      </>}
      {!dialog && problem && <p role="alert" className="show-setup-warning">{problem}</p>}
      {!dialog && !workspace && problem && <button className="button small" type="button" disabled={!online || Boolean(busy)} onClick={() => void run('Refreshing…', refresh)}>Try again</button>}
      {!dialog && (busy || notice) && <p role="status">{busy || notice}</p>}
    </div>
    {workspace && dialog && <ChatDialog id={'show-setup-' + dialog.kind}
      title={dialog.kind === 'edit' ? dialog.id ? 'Edit show setup' : 'Save a show setup' : dialog.kind === 'remove' ? 'Remove saved setup' : dialog.id === 'previous' ? 'Restore previous setup' : 'Review show switch'}
      onClose={() => {if (!busy) {setDialog(null);setProblem('');}}}>
      <div className="show-setup-dialog" aria-busy={Boolean(busy)}>
        {dialog.kind === 'edit' && <>
          <label>Show name<input maxLength={80} placeholder="e.g. Friday community night" value={dialog.name}
            onChange={event => setDialog({...dialog, name: event.target.value})}/></label>
          <details open>
            <summary>OBS opening setup</summary>
            <p className="muted">OBS profiles bring their own video and output settings. Scene collections bring their existing sources and audio devices.</p>
            <div className="show-setup-fields">
              {(Object.keys(obsLabels) as ObsKey[]).map(key => {
                const value = dialog.choices[key] ?? '';
                const sceneChoices = dialog.choices.collection === workspace.obs?.current.collection;
                const options = key === 'scene' && !sceneChoices ? [] : workspace.obs?.[key] ?? [];
                return <label key={key}>{obsLabels[key]}<select value={value} onChange={event => setDialog({...dialog, choices: {...dialog.choices,
                  [key]: event.target.value || null, ...(key === 'collection' && value !== event.target.value ? {scene: null} : {})}})}>
                  <option value="">Keep current in OBS</option>
                  {value && !options.includes(value) && <option value={value}>{value} · Saved</option>}
                  {options.map(name => <option value={name} key={name}>{name}</option>)}
                </select></label>;
              })}
            </div>
            {!workspace.obs && <p className="muted">Connect OBS to view its profiles and scenes.</p>}
          </details>
          <details>
            <summary>Mymio controls and defaults</summary>
            <div className="show-setup-fields">
              {(Object.keys(linkLabels) as LinkKey[]).map(key => {
                const value = dialog.choices[key] ?? '';
                const options = workspace.resources[key];
                return <label key={key}>{linkLabels[key]}<select value={value} onChange={event => setDialog({...dialog,
                  choices: {...dialog.choices, [key]: event.target.value || null}})}>
                  <option value="">{key === 'voice' || key === 'look' ? 'App default' : 'None selected'}</option>
                  {value && !options.some(option => option.id === value) && <option value={value}>Unavailable</option>}
                  {options.map(option => <option value={option.id} key={option.id}>{option.name}</option>)}
                </select></label>;
              })}
            </div>
          </details>
          <div className="show-setup-actions">
            <button className="button primary" type="button" disabled={!dialog.name.trim() || Boolean(busy)} onClick={save}>Save setup</button>
            {dialog.id && dialog.id !== workspace.active?.id && <button className="text-button" type="button" disabled={Boolean(busy)}
              onClick={() => {const saved = workspace.setups.find(value => value.id === dialog.id);if (saved) setDialog({kind: 'remove', row: saved});}}>Remove setup</button>}
          </div>
        </>}
        {dialog.kind === 'review' && <>
          <p className="show-setup-target">{dialog.review.target.name}</p>
          {dialog.review.reasons.length > 0 && <ul className="show-setup-warning">{dialog.review.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
          {Boolean(dialog.review.notes?.length) && <ul className="show-setup-warning">{dialog.review.notes?.map(note => <li key={note}>{note}</li>)}</ul>}
          {dialog.review.changes.length === 0 ? <p className="muted">The selected settings already match this workspace.</p> : <dl className="show-setup-review">
            {dialog.review.changes.map(change => <div key={change.key}>
              <dt>{labels[change.key]}</dt><dd><span>{choiceName(change.key, change.before, workspace)}</span>
                <ArrowDown size={14}/><strong>{choiceName(change.key, change.after, workspace)}</strong></dd>
            </div>)}
          </dl>}
          <div className="show-setup-actions">
            <button className="button primary" type="button" onClick={apply}
              disabled={Boolean(busy || problem || dialog.review.reasons.length)}><Check size={15}/>{dialog.id === 'previous' ? 'Restore setup' : 'Apply setup'}</button>
            {(dialog.review.reasons.length > 0 || problem) && <button className="button" type="button" disabled={Boolean(busy)} onClick={() => review(dialog.id)}>Check again</button>}
          </div>
        </>}
        {dialog.kind === 'remove' && <>
          <p>Remove the saved setup “{dialog.row.name}”?</p>
          <button className="button" type="button" disabled={Boolean(busy)} onClick={() => remove(dialog.row)}>Remove saved setup</button>
        </>}
        {busy && <p role="status">{busy}</p>}
        {problem && <p role="alert" className="show-setup-warning">{problem}</p>}
      </div>
    </ChatDialog>}
  </details>;
}
