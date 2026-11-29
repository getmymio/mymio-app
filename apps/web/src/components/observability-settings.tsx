'use client';
import {useEffect,useRef,useState} from 'react';
import Link from './app-link';
import {useObservability} from './observability-provider';
import type {LogSettings} from '@/lib/observability';
import './observability.css';

export function ObservabilitySettings(){
  const {settings,settingsLoading,settingsError,loadSettings,saveSettings,online}=useObservability();
  const [draft,setDraft]=useState<LogSettings>(()=>settings?{...settings}:{show_live_logs:false,record_history:true}),[saving,setSaving]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');
  const current=useRef(settings),mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  useEffect(()=>{if(settings){const prior=current.current;current.current=settings;setDraft(previous=>!prior||JSON.stringify(previous)===JSON.stringify(prior)?{...settings}:previous);}},[settings]);
  const dirty=Boolean(settings&&(settings.show_live_logs!==draft.show_live_logs||settings.record_history!==draft.record_history));
  async function save(){setSaving(true);setError('');setNotice('');try{await saveSettings(draft);if(mounted.current){current.current=draft;setNotice('Logging preferences saved.');}}catch(failure){if(mounted.current)setError(failure instanceof Error?failure.message:'Logging preferences were not confirmed. Refresh to retry.');}finally{if(mounted.current)setSaving(false);}}
  return <section className="panel observability-settings" id="observability-settings" aria-label="Logging preferences"><div className="panel-header"><h2>Logs and progress</h2></div><div className="panel-content">
    <p>Choose whether the workspace shows its live log drawer and whether Heart keeps local history.</p>
    <fieldset disabled={!settings||!online||saving||settingsLoading}>
      <label className="check-label"><input type="checkbox" checked={draft.show_live_logs} onChange={event=>{setDraft(value=>({...value,show_live_logs:event.target.checked}));setNotice('');}}/>Show live log viewer</label>
      <p className="observability-help">The bottom log bar shows the current action even when folded. Open it to see recent stages and messages, or use Observability to search history.</p>
      <label className="check-label"><input type="checkbox" checked={draft.record_history} onChange={event=>{setDraft(value=>({...value,record_history:event.target.checked}));setNotice('');}}/>Save log history on this computer</label>
      <p className="observability-help">Turning this off stops new history writes. Existing history is retained and live session messages remain available.</p>
    </fieldset>
    {(settingsError||error)&&<p className="notice error-text" role="alert">{error||settingsError}</p>}
    {!online&&<p className="observability-help">Connect Heart to read or change logging preferences.</p>}
    {settingsLoading&&<p role="status">Loading logging preferences…</p>}{notice&&<p role="status">{notice}</p>}
    <div className="observability-actions"><button className="button primary" disabled={!dirty||!online||saving||settingsLoading} onClick={()=>void save()}>{saving?'Saving…':'Save logging preferences'}</button><button className="text-button" disabled={!online||saving||settingsLoading} onClick={()=>{setError('');void loadSettings();}}>Refresh logging preferences</button><Link className="text-button" href="/observability/">Open Observability</Link></div>
  </div></section>;
}
