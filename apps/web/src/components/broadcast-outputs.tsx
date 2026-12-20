'use client';

import {useEffect,useRef,useState} from 'react';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {ExternalLink,MonitorCheck,Radio} from 'lucide-react';
import Link from './app-link';
import {pollWhileVisible} from '@/lib/visible-polling';
import {BroadcastRehearsal,OutputPresets,RestreamEventDestinations,broadcastRequest,restreamHelp,type OutputPreset,type RelayDestination} from './broadcast-routing';
import {ChatDialog} from './chat-dialog';
import './broadcast-outputs.css';

const platforms={custom:'Primary OBS output',twitch:'Twitch',youtube:'YouTube',kick:'Kick',relay:'Stream relay'};
type Platform=keyof typeof platforms;
type Main={platform:Platform;watch_url:string;status:'disconnected'|'offline'|'reconnecting'|'sending'|'unknown';duration_ms:number|null;dropped_frames:number|null};
type Snapshot={main:Main;restream:'off'|'connecting'|'connected'|'reconnecting'|'credentials'|'runtime_unavailable';destinations:RelayDestination[];
  relay_controls?:{manage:boolean;channel_controls:boolean;event_controls:boolean};plans?:OutputPreset[]};
const labels={disconnected:'OBS disconnected',offline:'Off air',reconnecting:'Reconnecting',sending:'Sending',unknown:'Unconfirmed',connecting:'Connecting'};
const relayLabels={off:'Disconnected',connecting:'Connecting',connected:'Connected',reconnecting:'Reconnecting',
  credentials:'Restream rejected this token',runtime_unavailable:'Streaming integrations need to be installed'};

const warning=(error:unknown)=>error instanceof Error?error.message:'Could not read broadcast outputs.';

export function BroadcastOutputs({online}:{online:boolean}){
  useProducerAnchor('broadcast-outputs');
  const [data,setData]=useState<Snapshot|null>(null);
  const [open,setOpen]=useState(false);
  const [edit,setEdit]=useState(false);
  const [main,setMain]=useState({platform:'custom' as Platform,watch_url:''});
  const [token,setToken]=useState('');
  const [manage,setManage]=useState(false);
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState('');
  const [notice,setNotice]=useState('');
  const [readError,setReadError]=useState(false);
  const [dialog,setDialog]=useState<'presets'|'rehearsal'|null>(null);
  const [route,setRoute]=useState<{id:number;name:string;active:boolean}|null>(null);
  const panel=useRef<HTMLDetailsElement>(null);
  const mutating=useRef(false);
  const revision=useRef(0);
  useEffect(()=>{setOpen(Boolean(panel.current?.open));},[]);
  useEffect(()=>{
    if(!online)return;
    const lifetime=new AbortController();
    let reading=false;
    const stop=pollWhileVisible(()=>{
      if(reading||mutating.current)return;
      reading=true;
      const current=revision.current;
      void broadcastRequest<Snapshot>('', 'GET', undefined, lifetime.signal).then(value=>{
        if(lifetime.signal.aborted||current!==revision.current)return;
        if(!value?.main||!Array.isArray(value.destinations)){setReadError(true);return;}
        setData(value);setReadError(false);
      }).catch(()=>{
        if(!lifetime.signal.aborted&&current===revision.current)setReadError(true);
      }).finally(()=>{reading=false;});
    },open?5000:12000);
    return()=>{stop();lifetime.abort();};
  },[online,open]);

  async function change(path:string,method:string,body?:object){
    if(mutating.current)return false;
    mutating.current=true;revision.current++;
    setBusy(true);setProblem('');setNotice('');
    try{const value=await broadcastRequest<Snapshot>(path,method,body);setData(value);setReadError(false);return value;}
    catch(error){setProblem(warning(error));return false;}
    finally{setBusy(false);mutating.current=false;}
  }

  const current=data?.main;
  const plans=data?.plans??[];
  const relayValid=online&&!readError&&data?.restream==='connected';
  const live=data?.destinations.filter(destination=>destination.platform_live===true).length??0;
  const summary=!online?'Offline':readError?'Waiting for output status':current?labels[current.status]:'Checking outputs…';
  return <details ref={panel} id="broadcast-outputs" className="panel broadcast-outputs" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><span><Radio size={17}/>Broadcast outputs</span><small>{summary}{online&&!readError&&live>0?' · '+live+' relay destinations live':''}</small></summary>
    <div className="broadcast-output-body">
      {problem&&<p role="alert" className="workspace-feedback is-error">{problem}</p>}
      {notice&&<p role="status">{notice}</p>}
      {readError&&<p role="status">Mymio will check again. The latest saved links are still available.</p>}
      <div className="broadcast-output-actions">
        <button className="button small" type="button" disabled={!online} onClick={()=>setDialog('rehearsal')}><MonitorCheck size={15}/>Rehearse privately</button>
        <button className="button small" type="button" disabled={!online||!data} onClick={()=>setDialog('presets')}>Output presets</button>
      </div>
      <div className="broadcast-output-row"><div><h3>{current?platforms[current.platform]:'Primary OBS output'}</h3>
        <p>{online&&!readError&&current?labels[current.status]:'Unconfirmed'}{online&&!readError&&current?.status==='sending'&&current.dropped_frames!==null?' · '+current.dropped_frames+' skipped frames':''}</p></div>
        <div className="broadcast-output-actions">
          {current?.watch_url&&<a className="button small" href={current.watch_url} target="_blank" rel="noreferrer">Watch <ExternalLink size={14}/></a>}
          <button type="button" className="button small" disabled={!online||busy} onClick={()=>{
            setMain({platform:current?.platform??'custom',watch_url:current?.watch_url??''});setEdit(!edit);
          }}>{edit?'Close settings':'Set destination'}</button>
        </div>
      </div>
      {edit&&<form className="broadcast-output-form" onSubmit={async event=>{event.preventDefault();if(await change('/main','PUT',main))setEdit(false);}}>
        <label>OBS destination<select value={main.platform} onChange={event=>setMain({...main,platform:event.target.value as Platform})}>
          {Object.entries(platforms).map(([id,label])=><option value={id} key={id}>{label}</option>)}
        </select></label>
        <label>Watch link <small>(optional)</small><input type="url" value={main.watch_url} onChange={event=>setMain({...main,watch_url:event.target.value})} placeholder="https://…"/></label>
        <button className="button primary" disabled={busy||!online}>Save</button>
      </form>}
      <section aria-label="Restream status">
        <div className="broadcast-output-row"><div><h3>Restream</h3><p>{data?relayLabels[data.restream]:'Waiting for Mymio'}</p></div>
          {data&&data.restream!=='off'&&<button type="button" className="button small" disabled={busy||!online} onClick={()=>void change('/restream','DELETE')}>Disconnect status</button>}
        </div>
        {(!data||['off','credentials','runtime_unavailable'].includes(data.restream))&&
          <details><summary>Connect Restream status</summary>
            <p>Use a Restream developer access token that can read channels and streaming updates. Mymio holds it until you disconnect or quit. <a href="https://developers.restream.io/guide" target="_blank" rel="noreferrer">Restream API setup</a></p>
            <form className="broadcast-output-form" onSubmit={async event=>{
              event.preventDefault();if(await change('/restream','POST',manage?{token,manage:true}:{token}))setToken('');
            }}>
              <label>Access token<input type="password" autoComplete="off" maxLength={4096} value={token} onChange={event=>setToken(event.target.value)}/></label>
              <button className="button" disabled={busy||!online||token.trim().length<8}>{manage?'Connect controls':'Connect status'}</button>
              <label className="broadcast-choice broadcast-management"><input type="checkbox" checked={manage} onChange={event=>setManage(event.target.checked)}/>Allow destination changes</label>
              {manage&&<small className="broadcast-management">Restream verifies <code>channels.write</code> for account routing and <code>stream.write</code> for event routes when you confirm a change.</small>}
            </form>
          </details>}
        {Boolean(data?.destinations.length)&&<ul>{data!.destinations.map(item=>{
          return <li className="broadcast-output-row" key={item.id}><div><strong>{item.name}</strong>
            <p>{relayValid&&item.platform_live===true?'Live at destination':relayValid?labels[item.status]:'Unconfirmed'}
              {relayValid&&item.bitrate!==null?' · '+(item.bitrate/1000).toFixed(0)+' kbps':''}</p>
            {relayValid&&typeof item.active==='boolean'&&<p>Default routing · {item.active?'Enabled':'Disabled'}</p>}</div>
            <div className="broadcast-output-actions">
              {item.url&&<a className="button small" href={item.url} target="_blank" rel="noreferrer">Watch <ExternalLink size={14}/></a>}
              {relayValid&&data?.relay_controls?.channel_controls&&item.active!==true&&<button type="button" className="button small" disabled={busy}
                onClick={()=>setRoute({id:item.id,name:item.name,active:true})} aria-label={'Enable '+item.name}>Enable</button>}
              {relayValid&&data?.relay_controls?.channel_controls&&item.active!==false&&<button type="button" className="button small" disabled={busy}
                onClick={()=>setRoute({id:item.id,name:item.name,active:false})} aria-label={'Disable '+item.name}>Disable</button>}
            </div>
          </li>;
        })}</ul>}
        {relayValid&&data?.relay_controls?.manage&&!data.relay_controls.channel_controls&&<p>Restream has disabled routing changes for this connection. <a href={restreamHelp} target="_blank" rel="noreferrer">Check channel permissions</a></p>}
        {relayValid&&<RestreamEventDestinations destinations={data!.destinations} mayChange={Boolean(data?.relay_controls?.event_controls)}/>}
      </section>
      <Link href="/streamer/?tab=connections">Open OBS and chat connections</Link>
      {dialog==='rehearsal'&&<BroadcastRehearsal presets={plans} onClose={()=>setDialog(null)}/>}
      {dialog==='presets'&&<OutputPresets presets={plans} destinations={data?.destinations??[]} onChange={change} onClose={()=>setDialog(null)}/>}
      {route&&<ChatDialog id="broadcast-route-change" title={`${route.active?'Enable':'Disable'} ${route.name}?`} onClose={()=>{if(!busy)setRoute(null);}}
        description="This changes the selected channel in Restream’s default routing. If you are already streaming, viewers on that channel may be affected.">
        <div className="broadcast-output-actions"><button type="button" className="button" disabled={busy} onClick={()=>setRoute(null)}>Cancel</button>
          <button type="button" className="button primary" disabled={busy||!relayValid} onClick={async()=>{
            const changed=await change('/restream/channels/'+route.id,'PUT',{active:route.active,confirm:true});
            setRoute(null);
            if(changed)setNotice('Restream accepted the routing change for '+route.name+'.');
          }}>{route.active?'Confirm enable':'Confirm disable'}</button></div>
      </ChatDialog>}
    </div>
  </details>;
}
