'use client';

import {useEffect,useRef,useState} from 'react';
import {Copy,Link2,RefreshCw,Wifi} from 'lucide-react';
import {padRequest,type PadNetwork} from './launchpad-connection';
import {padError} from './launchpad-types';

export function LaunchpadPair({onPaired}:{onPaired:()=>void}){
  const [code,setCode]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  return <section className="lp-pair"><h2>Pair with Mymio Live</h2><p>Enter the six-digit code from Launchpad → Devices on the streaming computer.</p>
    <form onSubmit={async e=>{e.preventDefault();if(busy)return;setBusy(true);setError('');try{await padRequest('pair',{code});onPaired();}catch(err){setError(padError(err));}finally{setBusy(false);}}}>
      <label htmlFor="lp-pair-code">Pairing code</label><input id="lp-pair-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={e=>setCode(e.target.value.replace(/\D/g,''))} placeholder="000000"/>
      {error&&<p role="alert" className="lp-error">{error}</p>}<button className="lp-primary" disabled={busy||code.length!==6}><Link2 size={17}/>{busy?'Pairing…':'Pair device'}</button></form>
  </section>;
}

function ShareAddress({url,label,copyLabel,onNotice}:{url:string;label:string;copyLabel:string;onNotice:(text:string)=>void}){
  const field=useRef<HTMLInputElement>(null);
  async function copy(){
    try{await navigator.clipboard.writeText(url);onNotice('Address copied.');}
    catch{field.current?.focus();field.current?.select();onNotice('Address selected. Use Copy on your device.');}
  }
  return <div className="lp-share-url">
    <input ref={field} aria-label={label} readOnly value={url} spellCheck={false} onFocus={e=>e.target.select()}/>
    <button type="button" className="lp-icon" aria-label={copyLabel} title={copyLabel} onClick={()=>void copy()}><Copy size={16}/></button>
  </div>;
}

export function LaunchpadNetwork(){
  const [network,setNetwork]=useState<PadNetwork|null>(null),[address,setAddress]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false),[confirm,setConfirm]=useState(false);
  const epoch=useRef(0),mutating=useRef(false);
  async function load(){if(mutating.current)return;const id=++epoch.current;try{const value=await padRequest<PadNetwork>('network');if(id===epoch.current){setNetwork(value);setError('');}}catch(e){if(id===epoch.current)setError(padError(e));}}
  useEffect(()=>{void load();const timer=setInterval(()=>{if(document.visibilityState==='visible')void load();},7000);return()=>{++epoch.current;clearInterval(timer);};},[]);
  async function change(body:object){
    if(mutating.current)return;mutating.current=true;++epoch.current;setBusy(true);setError('');setNotice('');
    try{setNetwork(await padRequest<PadNetwork>('network',body,'PUT'));setConfirm(false);}catch(e){setError(padError(e));}finally{mutating.current=false;setBusy(false);}
  }
  return <section className="lp-network"><h3>Pair a phone or tablet</h3>
    {network?<><div className="lp-setting-row"><div><strong><Wifi size={17}/> Wi-Fi sharing</strong><p>Control this board from another device on your network.</p></div><button className="lp-switch" role="switch" type="button" aria-label="Wi-Fi sharing" aria-checked={network.enabled} disabled={busy} onClick={()=>void change({enabled:!network.enabled,...(!network.enabled&&address?{address}:{})})}><span/></button></div>
    {network.addresses?.length>1&&<label>Network address<select aria-label="Network address" value={network.enabled?network.address??address:address} disabled={busy} onChange={e=>{setAddress(e.target.value);if(network.enabled)void change({enabled:true,address:e.target.value});}}>{!network.enabled&&<option value="">Choose automatically</option>}{network.addresses.map(a=><option key={a} value={a}>{a}</option>)}</select></label>}
    {network.enabled&&<>
      <div className="lp-phone-address">
        <strong>Open on your phone or tablet</strong>
        <p>Join the same Wi-Fi as the streaming computer, then enter this address in your browser.</p>
        {network.friendly_url?<ShareAddress url={network.friendly_url} label="Launchpad Wi-Fi address" copyLabel="Copy Wi-Fi address" onNotice={setNotice}/>:network.urls.map(url=><ShareAddress key={url} url={url} label="Launchpad Wi-Fi address" copyLabel="Copy Wi-Fi address" onNotice={setNotice}/>)}
        {network.friendly_notice&&<p className="lp-address-note">{network.friendly_notice}</p>}
        {network.friendly_url&&network.urls.length>0&&<details className="lp-address-fallback">
          <summary>Use an IP address instead</summary>
          <p>If the name does not open on this device, enter the numeric address in the same browser.</p>
          {network.urls.map(url=><ShareAddress key={url} url={url} label="Launchpad IP address" copyLabel="Copy IP address" onNotice={setNotice}/>)}
        </details>}
        {!network.friendly_url&&!network.urls.length&&<p>Connect the streaming computer to a local network, then refresh sharing.</p>}
      </div>
      <label>Paired device access<select value={network.pair_role??'operator'} disabled={busy} onChange={e=>void change({enabled:true,role:e.target.value})}>
        <option value="operator">Operator · full Launchpad</option>
        <option value="moderator">Moderator · alerts, polls and predictions</option>
      </select></label>
      <div className="lp-pair-credential"><div><span>Enter this code on the device</span><strong>{network.pair_code||'Request a new code'}</strong>{network.pair_expires_at&&<small>Expires at {new Date(network.pair_expires_at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</small>}</div><button type="button" className="lp-button" disabled={busy} onClick={()=>void change({enabled:true,renew_code:true})}><RefreshCw size={16}/> New code</button></div>
      {network.paired_devices>0&&<div className="lp-setting-row"><p>{network.paired_devices} paired {network.paired_devices===1?'device':'devices'}</p><button type="button" className="lp-button lp-danger" disabled={busy} onClick={()=>confirm?void change({enabled:true,revoke:true}):setConfirm(true)}>{confirm?'Confirm disconnect':'Disconnect paired devices'}</button></div>}
    </>}</>:!error&&<p role="status">Checking Wi-Fi sharing…</p>}
    {(error||network?.error)&&<p role="alert" className="lp-error">{error||network?.error} <button className="lp-link" type="button" onClick={()=>void load()}>Refresh</button></p>}{notice&&<p role="status">{notice}</p>}
  </section>;
}
