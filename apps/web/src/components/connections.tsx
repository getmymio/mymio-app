'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Eye, EyeOff, Link2, LoaderCircle, PlugZap, Radio, RefreshCw, ShieldCheck, Unplug } from 'lucide-react';
import { api } from '@/lib/api';
import {pollWhileVisible} from '@/lib/visible-polling';
import { useHeart } from './workspace';
import './connections-layout.css';
import {OBSControls} from './obs-scenes';
import {useInterfaceMode} from './interface-mode';
import {SetupRepairLink} from './setup-continuation';
import Link from './app-link';
import {DonationWebhookConnections} from './donation-webhook-connections';

type Provider = 'streamelements' | 'streamlabs';
export type ProviderConnection = { provider: Provider; status: string; message: string; token_configured: boolean; credentials_persisted: boolean; dependencies_available: boolean; connected_at: string|null; last_event_at: string|null; accepted: number; blocked: number; duplicates: number; dropped: number; invalid: number; dispatch_status?: 'ready'|'retrying'|'degraded'; dispatch_message?: string|null; dispatch_retries?: number };
type Connection = ProviderConnection;
type ConnectionAction='connect'|'disconnect';
type ActionIssue={message:string;checkStatus:boolean};
const isActive=(status:string)=>['connected','connecting','reconnecting'].includes(status);
const details = {
  streamelements: { name: 'StreamElements', initials: 'SE', description: 'Bring tips from your StreamElements channel into your local overlay.', url: 'https://docs.streamelements.com/getting-started/account-settings#finding-your-account-id-and-jwt-token', dashboard:'https://streamelements.com/dashboard/account/channels' },
  streamlabs: { name: 'Streamlabs', initials: 'SL', description: 'Read donation events from your Streamlabs socket connection.', url: 'https://dev.streamlabs.com/docs/socket-api', dashboard:'https://streamlabs.com/dashboard' },
};
export function Connections({ embedded = false, active = true }: { embedded?: boolean; active?:boolean }) {
  const { health, notify } = useHeart();
  const {advanced}=useInterfaceMode();
  const [selectedProvider,setSelectedProvider]=useState<Provider>('streamelements');
  const providerChosen=useRef(false);
  const [statusChecked,setStatusChecked]=useState(false);
  const [webhookCount,setWebhookCount]=useState(0);
  useEffect(()=>{
    if(!active)return;
    const followLink=()=>{
      const provider=window.location.hash.slice('#connect-'.length);
      if(window.location.hash===`#connect-${provider}`&&(provider==='streamelements'||provider==='streamlabs')){
        providerChosen.current=true;setSelectedProvider(provider);
      }
    };
    followLink();
    window.addEventListener('hashchange',followLink);
    return()=>window.removeEventListener('hashchange',followLink);
  },[active]);
  // Server-rendered fields are visible before React can retain edits. Heart
  // becomes available only after hydration; keep early typing out of that gap.
  const online = Boolean(health);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [tokens, setTokens] = useState<Record<Provider,string>>({ streamelements:'',streamlabs:'' });
  const [channel, setChannel] = useState('');
  const [tokenType, setTokenType] = useState('jwt');
  const [show, setShow] = useState<Provider|null>(null);
  const [busy, setBusy] = useState<Record<Provider, boolean>>({ streamelements: false, streamlabs: false });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [issues,setIssues]=useState<Partial<Record<Provider,ActionIssue>>>({});
  const pending=useRef(new Map<Provider,AbortController>());
  const unconfirmed=useRef(new Map<Provider,ConnectionAction>());
  const mounted=useRef(false),requestVersion=useRef(0),request=useRef<AbortController|null>(null);
  useEffect(()=>{
    mounted.current=true;
    const actions=pending.current;
    return ()=>{
      mounted.current=false;
      requestVersion.current++;
      request.current?.abort();request.current=null;
      for(const action of actions.values())action.abort();
    };
  },[]);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!online || !active || signal?.aborted || request.current&&!request.current.signal.aborted) return;
    const version = ++requestVersion.current;
    const controller=new AbortController();request.current=controller;let expired=false;
    const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
    const timeout=setTimeout(()=>{expired=true;controller.abort();},8000);
    setLoading(true);
    try {
      const result=await api<Connection[]>('/api/integrations',{signal:controller.signal});
      if(mounted.current&&!controller.signal.aborted&&!signal?.aborted&&version===requestVersion.current){
        setConnections(result);setStatusChecked(true);setError('');
        for(const state of result){
          const action=unconfirmed.current.get(state.provider);
          if(!action)continue;
          unconfirmed.current.delete(state.provider);
          const applied=action==='connect'?isActive(state.status):state.status==='disconnected';
          if(applied){
            setTokens(current=>({...current,[state.provider]:''}));
            setShow(current=>current===state.provider?null:current);
          }
          const issue=applied?undefined:{message:action==='connect'?'Your provider is still disconnected. Check your details and try connecting again.':'Your provider is still connected. You can try disconnecting again.',checkStatus:false};
          setIssues(current=>({...current,[state.provider]:issue}));
        }
        if(!providerChosen.current){
          const connected=result.find(item=>item.status==='connected');
          if(connected)setSelectedProvider(connected.provider);
          providerChosen.current=true;
        }
      }
    }
    catch (reason) { if (mounted.current && !signal?.aborted && version === requestVersion.current&&(!controller.signal.aborted||expired)) setError(expired?'Connection status timed out. Your last known connections are kept. Retry when Heart responds.':reason instanceof Error ? reason.message : 'Connection status could not be refreshed.'); }
    finally { clearTimeout(timeout);signal?.removeEventListener('abort',abort);if(request.current===controller){request.current=null;if(mounted.current)setLoading(false);} }
  }, [online,active]);
  useEffect(() => {
    if(!online||!active){setLoading(false);if(!active)setShow(null);return;}
    const controller = new AbortController();
    const stop=pollWhileVisible(()=>void refresh(controller.signal),3000);
    return () => { controller.abort(); stop(); };
  }, [refresh,online,active]);
  const connectedCount = online ? connections.filter(item => item.status === 'connected').length + webhookCount : 0;
  const recovering = online && connections.some(item => item.dispatch_status && item.dispatch_status !== 'ready');
  const update = (connection:Connection) => setConnections(current=>[...current.filter(item=>item.provider!==connection.provider),connection]);
  async function changeConnection(provider:Provider,action:ConnectionAction){
    if(!online||pending.current.has(provider)||unconfirmed.current.has(provider))return;
    const controller=new AbortController();
    pending.current.set(provider,controller);requestVersion.current++;
    setBusy(current=>({...current,[provider]:true}));setIssues(current=>({...current,[provider]:undefined}));
    const timer=setTimeout(()=>controller.abort(),15000);
    try{
      const body=action==='connect'?JSON.stringify({token:tokens[provider].trim(),...(provider==='streamelements'?{channel_id:channel.trim(),token_type:tokenType}:{})}):undefined;
      const connection=await api<Connection>(`/api/integrations/${provider}/${action}`,{method:'POST',body,signal:controller.signal});
      if(!mounted.current)return;
      requestVersion.current++;
      update(connection);
      setTokens(current=>({...current,[provider]:''}));setShow(current=>current===provider?null:current);
      notify(action==='connect'?'Connection requested. The provider status will confirm authentication.':'Disconnected. The connection token has been forgotten.');
    }catch(failure){
      if(!mounted.current)return;
      const status=(failure as {status?:number})?.status;
      if(status&&status>=400&&status<500){
        setIssues(current=>({...current,[provider]:{message:failure instanceof Error?failure.message:'Check your connection details and try again.',checkStatus:false}}));
      }else{
        // A lost response can follow a successful action. Only a new status read
        // may release the retry button or clear the user's submitted credential.
        unconfirmed.current.set(provider,action);
        requestVersion.current++;request.current?.abort();request.current=null;
        setIssues(current=>({...current,[provider]:{message:'Mymio could not confirm this request. Check connection status before trying again.',checkStatus:true}}));
        void refresh();
      }
    }finally{
      clearTimeout(timer);pending.current.delete(provider);
      if(mounted.current)setBusy(current=>({...current,[provider]:false}));
    }
  }
  return <div className={`streamer-connections ${embedded ? 'is-embedded' : ''}`}>{!embedded && <div className="page-heading"><div><div className="eyebrow">YOUR COMMUNITY, CONNECTED</div><h1>Bring the moment <span>into Mymio.</span></h1><p>Read live tips directly from your streaming provider, then apply your voice and overlay rules.</p></div><Radio size={28}/></div>}
    <div className="streamer-connection-readiness" aria-label="Provider readiness"><div><span className={`status-dot ${online ? 'online' : ''}`}/><span>Heart <strong>{online ? 'connected' : 'offline'}</strong></span></div><div><Link2 size={16}/><span>Providers <strong>{error ? 'Status unavailable' : online && !statusChecked ? 'Checking…' : `${connectedCount} connected`}</strong></span></div><div><ShieldCheck size={16}/><span>Alert delivery <strong>{error ? 'Status unavailable' : online && !statusChecked ? 'Checking…' : recovering ? 'Recovering' : connectedCount ? 'Ready' : 'Connect a provider'}</strong></span></div><button className="icon-button" disabled={!online || loading} aria-label="Refresh provider connections" onClick={() => void refresh()}><RefreshCw size={15} className={loading ? 'spin' : ''}/></button></div>
    {error && <div className="notice" role="alert">{error} <button className="text-button" disabled={!online || loading} onClick={() => void refresh()}>Try again</button></div>}
    <nav className="connection-provider-navigation" aria-label="Choose a streaming provider">{(Object.keys(details) as Provider[]).map(provider=><a className={`button ${selectedProvider===provider?'selected':''}`} href={`#connect-${provider}`} aria-current={selectedProvider===provider?'true':undefined} onClick={()=>{providerChosen.current=true;setSelectedProvider(provider);}} key={provider}><span className="connection-provider-initials" aria-hidden="true">{details[provider].initials}</span><span>{details[provider].name}</span><small>{online?connections.find(item=>item.provider===provider)?.status??(error?'unavailable':statusChecked?'disconnected':'checking…'):'offline'}</small></a>)}</nav>
    <div className="connection-provider-list" onFocusCapture={()=>{providerChosen.current=true;}}>{(Object.keys(details) as Provider[]).map(provider=>{
      const meta=details[provider], connection=connections.find(item=>item.provider===provider);
      const status=online?connection?.status??(error?'unavailable':statusChecked?'disconnected':'checking…'):'offline';const active=isActive(status);
      const awaitingStatus=Boolean(issues[provider]?.checkStatus);
      return <section className="panel" hidden={!advanced&&selectedProvider!==provider} id={`connect-${provider}`} key={provider} tabIndex={-1}><div className="panel-header"><h2><Link2 size={17}/>{meta.name}</h2><span className={`tag ${status==='connected'&&!error?'success':''}`}>{status}{error && online ? ' · last known' : ''}</span></div><div className="panel-content">
        <p>{meta.description}</p><p className="muted" role="status">{online?connection?.message??'Ready for your connection details.':'Start Mymio Heart to connect an account.'}</p>
        {online && connection?.dispatch_status && connection.dispatch_status !== 'ready' && <div className="notice" role="alert">{connection.dispatch_message || 'Alert delivery needs attention. Check local storage and logs; Heart will retry safely.'}</div>}
        {online&&!error&&status==='connected'&&(!connection?.dispatch_status||connection.dispatch_status==='ready')&&<p>New donations go to your <Link href="/streamer/?tab=dashboard">Streamer dashboard</Link> and follow your saved alert rules.</p>}
        {connection&&!connection.dependencies_available&&<div className="notice">Install streaming connection support to use this provider. <SetupRepairLink fallback="/streamer/?tab=connections" focusHelp label="Open setup help"/></div>}
        {!active&&<details className="connection-credential-help"><summary>Where to find {meta.name} connection details</summary><div role="region" aria-label={`${meta.name} connection steps`}>{provider==='streamelements'?<ol><li>Open your channels page and choose the account you stream with.</li><li>Copy the Account ID into Channel ID below.</li><li>{tokenType==='jwt'?'Turn on Show Secrets and copy the JWT into Connection token.':'Copy the credential for your selected token type into Connection token.'}</li></ol>:<ol><li>Open the Streamlabs dashboard and sign in.</li><li>Open Settings, then API Settings and API Tokens.</li><li>Copy the Socket API token into the field below.</li></ol>}<a className="button" href={meta.dashboard} target="_blank" rel="noreferrer">Open {meta.name} dashboard <ArrowUpRight size={14}/></a></div></details>}
        <div hidden={active}>{provider==='streamelements'&&<div className="form-grid spaced"><label>Channel ID<input value={channel} autoComplete="off" onChange={e=>setChannel(e.target.value)} placeholder="Your StreamElements channel ID" disabled={!online||active||busy[provider]||awaitingStatus}/></label><label data-advanced>Token type<select value={tokenType} onChange={e=>setTokenType(e.target.value)} disabled={!online||active||busy[provider]||awaitingStatus}><option value="jwt">JWT</option><option value="apikey">API key</option><option value="oauth2">OAuth token</option></select></label></div>}
        {provider==='streamelements'&&tokenType!=='jwt'&&<p data-simple className="interface-simple-summary">Using your selected {tokenType==='apikey'?'API key':'OAuth token'} connection type.</p>}
        <label className="spaced" htmlFor={`${provider}-token`}>{provider==='streamlabs'?'Socket API token':'Connection token'}</label><div className="secret-input"><input id={`${provider}-token`} type={show===provider?'text':'password'} value={tokens[provider]} onChange={e=>{const value=e.target.value;setTokens(current=>({...current,[provider]:value}));}} autoComplete="off" spellCheck={false} disabled={!online||active||busy[provider]||awaitingStatus} placeholder={connection?.token_configured?'Token held in memory':'Paste your token here'}/><button type="button" className="icon-button" disabled={!online} aria-controls={`${provider}-token`} aria-label={show===provider?`Hide ${meta.name} token`:`Show ${meta.name} token`} onClick={()=>setShow(show===provider?null:provider)}>{show===provider?<EyeOff size={15}/>:<Eye size={15}/>}</button></div></div>
        <div className="section-row spaced">{active?<button className="button" disabled={!online||busy[provider]||awaitingStatus} onClick={()=>void changeConnection(provider,'disconnect')}>{busy[provider]?<LoaderCircle size={15} className="spin"/>:<Unplug size={15}/>}Disconnect</button>:<button className="button primary" disabled={!online||busy[provider]||awaitingStatus||!tokens[provider].trim()||(provider==='streamelements'&&!channel.trim())||connection?.dependencies_available===false} onClick={()=>void changeConnection(provider,'connect')}>{busy[provider]?<LoaderCircle size={15} className="spin"/>:<PlugZap size={15}/>}Connect {meta.name}</button>}<a href={meta.url} target="_blank" rel="noreferrer" className="text-button">Provider instructions <ArrowUpRight size={13}/></a></div>
        {issues[provider]&&<div className="notice" role="alert">{issues[provider].message} {awaitingStatus&&<button type="button" className="text-button" disabled={!online||loading} onClick={()=>void refresh()}>Check connection status</button>}</div>}
        {connection&&<dl data-advanced className="settings-list spaced"><div><dt>Alerts accepted</dt><dd>{connection.accepted}</dd></div><div><dt>Blocked by your filters</dt><dd>{connection.blocked}</dd></div><div><dt>Duplicates ignored</dt><dd>{connection.duplicates}</dd></div><div><dt>Last event</dt><dd>{connection.last_event_at?new Date(connection.last_event_at).toLocaleTimeString():'Waiting for an event'}</dd></div></dl>}
      </div></section>;
    })}</div><DonationWebhookConnections online={online} active={active} onReadyCount={setWebhookCount}/><OBSControls active={active}/><details className="connection-token-details"><summary>How Mymio keeps connection details</summary><p>Your token stays in Heart’s memory until you disconnect or close Mymio. It is never returned by the status API or saved in your project. Unsubmitted connection details stay only in this page’s memory when you switch Streamer sections; leaving or refreshing the page clears them. Existing messages pass through the same word filters and voice rules as sandbox alerts.</p></details></div>;
}
