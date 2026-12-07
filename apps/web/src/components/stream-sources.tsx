'use client';
import {useRef,useState} from 'react';
import {Copy,ExternalLink} from 'lucide-react';
import type {StreamerDashboard} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {StreamStatGraphic,type StreamStat} from './stream-stat-overlay';
import {useStreamWidget} from '@/lib/stream-widget';
import {useHeartOrigin} from '@/lib/use-heart-origin';

export function StreamSources({snapshot}:{snapshot:StreamerDashboard|null}){
  const currencies=Array.from(new Set(['GBP','EUR','PLN','SEK','USD',...(snapshot?.totals??[]).map(row=>row.currency)]));
  return <section className="panel" aria-label="OBS stream widgets"><div className="panel-header"><h2>More OBS widgets</h2></div><div className="panel-content">
    <p>Add a separate Browser Source for a supporter or contribution total.</p>
    <StatSource kind="recent" currencies={currencies}/><StatSource kind="total" currencies={currencies}/>
  </div></section>;
}

function StatSource({kind,currencies}:{kind:StreamStat;currencies:string[]}){
  const [currency,setCurrency]=useState('GBP'),[message,setMessage]=useState(''),[open,setOpen]=useState(false);
  const field=useRef<HTMLInputElement>(null);
  const value=useStreamWidget(kind==='recent'?{kind:'recent'}:{kind:'total',currency},open);
  const origin=useHeartOrigin();
  const url=`${origin.replace(/\/$/,'')}${appUrl('live','/overlay/')}?widget=${kind}${kind==='total'?`&currency=${encodeURIComponent(currency)}`:''}`;
  const label=kind==='recent'?'Latest supporter':'Contribution total';
  async function copy(){
    try{await navigator.clipboard.writeText(url);setMessage(label+' URL copied.');}
    catch{field.current?.focus();field.current?.select();setMessage('Copy the selected URL manually.');}
  }
  return <details className="goal-source" data-guide-destination={kind==='recent'?'dashboard-recent-supporter':'dashboard-contribution-total'} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{label}</summary>
    {kind==='total'&&<label>Currency<select aria-label="Contribution total currency" value={currency} onChange={event=>{setCurrency(event.target.value);setMessage('');}}>{currencies.map(code=><option key={code}>{code}</option>)}</select></label>}
    {open&&<div className="goal-source-preview"><StreamStatGraphic kind={kind} currency={currency} value={value}/></div>}
    <label>Browser source URL<input ref={field} aria-label={label+' browser source'} readOnly value={url} onFocus={event=>event.target.select()}/></label>
    <div><button type="button" className="button small" onClick={()=>void copy()}><Copy size={14}/>Copy URL</button><a className="button small" href={url} target="_blank" rel="noreferrer"><ExternalLink size={14}/>Open preview</a></div>
    {message&&<p role="status">{message}</p>}
  </details>;
}
