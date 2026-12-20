'use client';

import {useEffect,useRef,useState} from 'react';
import {ExternalLink} from 'lucide-react';
import {activeShowSelection} from '@/lib/show-setup-selection';
import {streamControlApi} from '@/lib/stream-control-api';
import {ChatDialog} from './chat-dialog';

const endpoint='/api/broadcast-outputs';
const restreamDashboard='https://app.restream.io/';
export const restreamHelp='https://developers.restream.io/private-api/channel-update';
export type Orientation='landscape'|'portrait';
type Route={id:number;name:string;orientation:Orientation};
export type OutputPreset={id:string;name:string;routes:Route[]};
export type RelayDestination={id:number;name:string;url:string|null;status:'connecting'|'offline'|'sending'|'unknown';
  bitrate:number|null;platform_live:boolean|null;active?:boolean|null;platform_id?:number|null;event_supported?:boolean};
type EventRoute={id:string;channel_id:number;orientation:Orientation|null;url:string|null};
type RelayEvent={id:string;title:string;status:string;scheduled_at:number|null;destinations:EventRoute[]};
type Check={title:string;state:'ready'|'check';detail:string};
type Rehearsal={rules:Check[];frame:{name:string;mode:'preview'|'program';image:string}|null;has_active_output:boolean;preset:string|null;checked_at:number};

export function broadcastRequest<T>(path='',method='GET',body?:object,signal?:AbortSignal){
  return streamControlApi<T>(endpoint+path,{method,cache:'no-store',signal,
    headers:{'X-Mymio-Broadcast-Outputs':'1'},body:body?JSON.stringify(body):undefined});
}

function message(error:unknown){return error instanceof Error?error.message:'Broadcast outputs are unavailable.';}

export function OutputPresets({presets,destinations,onChange,onClose}:{presets:OutputPreset[];destinations:RelayDestination[];
  onChange:(path:string,method:string,body?:object)=>Promise<false|{plans?:OutputPreset[]}>;onClose:()=>void}){
  const [selected,setSelected]=useState('');
  const [name,setName]=useState('');
  const [routes,setRoutes]=useState<Route[]>([]);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [confirm,setConfirm]=useState(false);
  const available=[...destinations,...routes.filter(route=>!destinations.some(row=>row.id===route.id))];

  function load(id:string){
    const preset=presets.find(row=>row.id===id);
    setSelected(id);setName(preset?.name??'');setRoutes(preset?.routes??[]);setConfirm(false);setNotice('');
  }

  async function save(remove=false){
    setBusy(true);setNotice('');
    const path='/presets'+(selected?'/'+selected:'');
    try{
      const result=await onChange(path,remove?'DELETE':selected?'PUT':'POST',remove?undefined:{name:name.trim(),routes});
      if(result){
        if(remove)load('');
        else if(!selected){
          const created=result.plans?.find(row=>!presets.some(previous=>previous.id===row.id));
          if(created)setSelected(created.id);
        }
        setNotice(remove?'Preset removed.':'Output preset saved.');
      }else setNotice('Mymio could not save this change. Refresh Broadcast outputs and try again.');
    }finally{setBusy(false);}
  }

  return <ChatDialog id="broadcast-output-presets" title="Output presets" closeLabel="Close output presets" onClose={onClose}>
    <form className="broadcast-dialog-content" onSubmit={event=>{event.preventDefault();void save();}}>
      <p>Save the destinations and canvas you want for a show. Choose a preset during a private rehearsal to check each route.</p>
      <label>Preset<select value={selected} onChange={event=>load(event.target.value)} disabled={busy}>
        <option value="">New preset</option>{presets.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>Preset name<input value={name} onChange={event=>setName(event.target.value)} maxLength={80} required/></label>
      <fieldset><legend>Planned Restream destinations</legend>
        {available.map(row=>{
          const chosen=routes.find(route=>route.id===row.id);
          return <div className="broadcast-output-row" key={row.id}>
            <label className="broadcast-choice"><input type="checkbox" checked={Boolean(chosen)}
              onChange={event=>setRoutes(current=>event.target.checked?[...current,{id:row.id,name:row.name,orientation:'landscape'}]:current.filter(route=>route.id!==row.id))}/>{row.name}</label>
            {chosen&&<select aria-label={row.name+' planned canvas'} value={chosen.orientation}
              onChange={event=>setRoutes(current=>current.map(route=>route.id===row.id?{...route,orientation:event.target.value as Orientation}:route))}>
              <option value="landscape">Landscape</option><option value="portrait">Portrait</option></select>}
          </div>;
        })}
        {!available.length&&<p>Connect Restream to add relay destinations. You can save a preset for your primary OBS output now.</p>}
      </fieldset>
      <div className="broadcast-output-actions"><button className="button primary" disabled={busy||!name.trim()}>Save preset</button>
        {selected&&!confirm&&<button type="button" className="button" disabled={busy} onClick={()=>setConfirm(true)}>Remove preset</button>}
        {confirm&&<><button type="button" className="button" disabled={busy} onClick={()=>setConfirm(false)}>Keep preset</button>
          <button type="button" className="button" disabled={busy} onClick={()=>void save(true)}>Confirm removal</button></>}
      </div>
      {notice&&<p role="status">{notice}</p>}
    </form>
  </ChatDialog>;
}

export function BroadcastRehearsal({presets,onClose}:{presets:OutputPreset[];onClose:()=>void}){
  const [preset,setPreset]=useState('');
  const [retry,setRetry]=useState(0);
  const [report,setReport]=useState<Rehearsal|null>(null);
  const [problem,setProblem]=useState('');
  const initialPresets=useRef(presets);
  const chosen=useRef(false);

  useEffect(()=>{
    const scope=new AbortController();
    void activeShowSelection(scope.signal).then(value=>{
      if(!scope.signal.aborted&&!chosen.current&&value.output_plan&&initialPresets.current.some(item=>item.id===value.output_plan)){
        setReport(null);setProblem('');setPreset(value.output_plan);
      }
    }).catch(()=>{});
    return()=>scope.abort();
  },[]);

  useEffect(()=>{
    const scope=new AbortController();
    const query=preset?'?preset='+encodeURIComponent(preset):'';
    void broadcastRequest<Rehearsal>('/rehearsal'+query,'GET',undefined,scope.signal).then(value=>{
      if(!scope.signal.aborted)setReport(value);
    }).catch(error=>{if(!scope.signal.aborted)setProblem(message(error));});
    return()=>scope.abort();
  },[preset,retry]);

  function check(){setReport(null);setProblem('');setRetry(value=>value+1);}

  return <ChatDialog id="broadcast-rehearsal" title="Private output rehearsal" closeLabel="Close rehearsal" onClose={onClose}
    description="Check the local OBS preview, audio and planned destinations before you go live.">
    <div className="broadcast-dialog-content">
      <div className="broadcast-output-actions">
        {presets.length>0&&<label>Output preset<select value={preset} onChange={event=>{chosen.current=true;setReport(null);setProblem('');setPreset(event.target.value);}}>
          <option value="">Current OBS setup</option>{presets.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>}
        <button type="button" className="button" disabled={!report&&!problem} onClick={check}>Run checks again</button>
      </div>
      {problem&&<p role="alert">{problem}</p>}
      {!problem&&!report&&<p role="status">Checking outputs…</p>}
      {report&&<>
        {report.frame&&<figure className="broadcast-rehearsal-frame">
          {/* OBS returns a bounded, local screenshot rather than a remote image URL. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={report.frame.image} alt={report.frame.name+' '+report.frame.mode}/>
          <figcaption>{report.frame.mode==='preview'?'OBS Preview':'OBS Program'} · {report.frame.name}</figcaption></figure>}
        <ul className="broadcast-rehearsal-checks">{report.rules.map((rule,index)=><li key={rule.title+'-'+index}>
          <span className="broadcast-check-result" data-state={rule.state}>{rule.state==='ready'?'Ready':'Check'}</span>
          <div><strong>{rule.title}</strong><p>{rule.detail}</p></div></li>)}</ul>
      </>}
    </div>
  </ChatDialog>;
}

export function RestreamEventDestinations({destinations,mayChange}:{destinations:RelayDestination[];mayChange:boolean}){
  const [events,setEvents]=useState<RelayEvent[]>([]);
  const [selected,setSelected]=useState('');
  const [open,setOpen]=useState(false);
  const [loading,setLoading]=useState(false);
  const [pending,setPending]=useState<'add'|EventRoute|null>(null);
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const [notice,setNotice]=useState('');
  const [channel,setChannel]=useState('');
  const [title,setTitle]=useState('');
  const [privacy,setPrivacy]=useState<'unlisted'|'private'|'public'>('unlisted');
  const [orientation,setOrientation]=useState<Orientation>('landscape');
  const event=events.find(row=>row.id===selected)??events[0];
  const attached=new Set(event?.destinations.map(row=>row.channel_id));
  const available=destinations.filter(row=>row.event_supported&&!attached.has(row.id));
  const candidate=available.find(row=>String(row.id)===channel);

  async function refresh(){
    setLoading(true);setIssue('');
    try{setEvents(await broadcastRequest<RelayEvent[]>('/restream/events'));}
    catch(error){setIssue(message(error));}
    finally{setLoading(false);}
  }

  async function apply(){
    if(!event||!pending)return;
    setIssue('');setNotice('');setBusy(true);
    const path='/restream/events/'+event.id+'/destinations';
    try{
      if(pending==='add'&&candidate){
        const result=await broadcastRequest<{message:string}>(path,'POST',{channel_id:candidate.id,orientation,title:title.trim(),privacy,confirm:true});
        setNotice(result.message);setChannel('');setTitle('');
      }else if(pending!=='add'){
        const result=await broadcastRequest<{message:string}>(path+'/'+pending.id,'DELETE',{confirm:true});
        setNotice(result.message);
      }
      setPending(null);await refresh();
    }catch(error){setIssue(message(error));setPending(null);}
    finally{setBusy(false);}
  }

  return <details onToggle={change=>{setOpen(change.currentTarget.open);if(change.currentTarget.open)void refresh();}}>
    <summary>Scheduled-event destinations</summary>
    {open&&<div className="broadcast-event-panel">
      <p>Choose an upcoming Restream event to review its channels. Verify canvas assignments in Restream before going live.</p>
      <div className="broadcast-output-actions">
        {event&&<label>Restream event<select value={event.id} disabled={Boolean(pending)||busy} onChange={change=>{
          setSelected(change.target.value);setChannel('');setNotice('');setIssue('');
        }}>{events.map(row=><option key={row.id} value={row.id}>{row.title}{row.scheduled_at?' · '+new Date(row.scheduled_at*1000).toLocaleString():''}</option>)}</select></label>}
        <button type="button" className="button small" disabled={loading||busy||Boolean(pending)} onClick={()=>void refresh()}>Refresh events</button>
        <a href={restreamDashboard} target="_blank" rel="noreferrer" className="button small">Open Restream <ExternalLink size={14}/></a>
      </div>
      {loading&&<p role="status">Checking Restream events…</p>}
      {issue&&<p role="alert">{issue}</p>}
      {notice&&<p role="status">{notice}</p>}
      {!loading&&!issue&&!event&&<p>No upcoming events found.</p>}
      {event&&<>
        <ul aria-label="Event destinations">{event.destinations.map(route=>{
          const match=destinations.find(row=>row.id===route.channel_id);
          return <li key={route.id} className="broadcast-output-row"><div><strong>{match?.name??'Destination '+route.channel_id}</strong>
            {route.orientation&&<p>{route.orientation==='portrait'?'Portrait':'Landscape'}</p>}</div>
            <div className="broadcast-output-actions">
              {route.url&&<a href={route.url} className="button small" target="_blank" rel="noreferrer">View event <ExternalLink size={14}/></a>}
              {mayChange&&<button type="button" className="button small" disabled={busy||Boolean(pending)} onClick={()=>setPending(route)}>Remove from event</button>}
            </div></li>;
        })}</ul>
        {!event.destinations.length&&<p>No destinations are attached to this event.</p>}
        {mayChange&&destinations.some(row=>!row.event_supported&&!attached.has(row.id))&&<p>Some platforms require adding their event destinations in Restream.</p>}
        {mayChange&&available.length>0&&<form className="broadcast-output-form" onSubmit={submit=>{submit.preventDefault();setPending('add');}}>
          <label>Add channel<select value={channel} disabled={Boolean(pending)||busy} onChange={change=>{
            setChannel(change.target.value);setTitle(event.title.slice(0,100));
          }}><option value="">Choose a destination</option>{available.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
          {candidate&&<><label>Canvas<select value={orientation} disabled={Boolean(pending)||busy} onChange={change=>setOrientation(change.target.value as Orientation)}>
            <option value="landscape">Landscape</option><option value="portrait">Portrait</option></select></label>
          {[5,83].includes(candidate.platform_id??0)&&<label>Title<input required value={title} maxLength={100} disabled={Boolean(pending)||busy} onChange={change=>setTitle(change.target.value)}/></label>}
          {candidate.platform_id===5&&<label>YouTube visibility<select value={privacy} disabled={Boolean(pending)||busy} onChange={change=>setPrivacy(change.target.value as typeof privacy)}>
            <option value="unlisted">Unlisted</option><option value="private">Private</option><option value="public">Public</option></select></label>}
          <button className="button small" disabled={Boolean(pending)||busy}>Review addition</button></>}
        </form>}
        {pending&&<div className="broadcast-inline-confirm"><strong>{pending==='add'?`Add ${candidate?.name??'the selected channel'} to ${event.title}?`:
          `Remove ${destinations.find(row=>row.id===pending.channel_id)?.name??'the selected channel'} from ${event.title}?`}</strong>
          <div className="broadcast-output-actions"><button className="button small" type="button" disabled={busy} onClick={()=>setPending(null)}>Cancel</button>
            <button className="button small primary" type="button" disabled={busy} onClick={()=>void apply()}>{pending==='add'?'Confirm addition':'Confirm removal'}</button></div></div>}
      </>}
    </div>}
  </details>;
}
