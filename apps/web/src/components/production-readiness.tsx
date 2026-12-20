'use client';

import {useEffect,useState} from 'react';
import {AudioLines,MonitorCheck} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {useProducerAnchor} from '@/lib/producer-anchor';
import Link from './app-link';
import {ChatDialog} from './chat-dialog';
import './producer-tools.css';

const base='/api/production/readiness';
const headers={'X-Mymio-Production-Tools':'1'};
type Destination={name?:string;platform?:string;status:string;bitrate?:number|null;watch_url?:string};
type Review={scene:string|null;recording:boolean|null;cpu:number|null;fps:number|null;render_lag:number|null;encode_lag:number|null;
  live_track:number|null;vod_track:number|null;recording_tracks:number[]|null;diagnostic:string|null;
  broadcast:{main:Destination;destinations:Destination[]};
  inputs:{name:string;active:boolean|null;muted:boolean|null;monitor:string|null;tracks:number[]|null}[]};
type Channel={platform:'twitch'|'youtube'|'kick';connected:boolean;write:boolean;message:string|null;
  targets:{id:string;title:string;label:string;category:string|null}[]};

const statusNames:Record<string,string>={unknown:'Unconfirmed',disconnected:'Disconnected',offline:'Off air',
  reconnecting:'Reconnecting',connecting:'Connecting',sending:'Sending',live:'Live',confirmed:'Confirmed live'};
const problem=(reason:unknown)=>reason instanceof Error?reason.message:'Mymio could not complete the production check.';
const platformNames={twitch:'Twitch',youtube:'YouTube',kick:'Kick'};

export function ProductionReadiness(){
  useProducerAnchor('go-live-review');
  const [open,setOpen]=useState(false),[details,setDetails]=useState(false);
  const [result,setResult]=useState<Review|null>(null),[channels,setChannels]=useState<Channel[]|null>(null);
  const [busy,setBusy]=useState(false),[problemText,setProblem]=useState('');
  const [confirm,setConfirm]=useState<{scene:string;active:boolean}|null>(null);
  useEffect(()=>{
    if(!open)return;
    let running=false;
    const ctl=new AbortController();
    const stop=pollWhileVisible(()=>{
      if(running)return;
      running=true;
      void streamControlApi<Review>(base,{signal:ctl.signal}).then(setResult)
        .catch(reason=>{if(!ctl.signal.aborted)setProblem(problem(reason));}).finally(()=>{running=false;});
    },8000);
    return()=>{ctl.abort();stop();};
  },[open]);

  async function readChannels(){
    setBusy(true);setProblem('');
    try{setChannels(await streamControlApi<Channel[]>(base+'/channels'));}
    catch(reason){setProblem(problem(reason));}
    finally{setBusy(false);}
  }

  async function changeOutput(){
    if(!confirm||busy)return;
    const choice=confirm;
    setConfirm(null);setBusy(true);setProblem('');
    try{setResult(await streamControlApi<Review>(base+'/output',{method:'POST',headers,body:JSON.stringify({program:choice.scene,active:choice.active})}));}
    catch(reason){setProblem(problem(reason));}
    finally{setBusy(false);}
  }
  const stream=result?.broadcast?.main.status;
  return <details id="go-live-review" className="panel producer-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><MonitorCheck size={17}/>Go Live review</summary>
    {open&&<div className="producer-tool-content">
      {problemText&&<p role="alert" className="workspace-feedback is-error">{problemText}</p>}
      {!result&&!problemText&&<p role="status">Reading the current OBS setup…</p>}
      {result&&<>
        <dl className="production-facts">
          <div><dt>Program scene</dt><dd>{result.scene??'Unavailable'}</dd></div>
          <div><dt>Main OBS output</dt><dd>{statusNames[stream??'unknown']??stream}</dd></div>
          <div><dt>Recording</dt><dd>{result.recording===null?'Unconfirmed':result.recording?'Active':'Off'}</dd></div>
          <div><dt>OBS performance</dt><dd>{result.fps===null?'Unavailable':`${result.fps.toFixed(1)} FPS`}{result.cpu!==null?` · ${Math.round(result.cpu)}% CPU`:''}</dd></div>
        </dl>
        {(Boolean(result.render_lag)||Boolean(result.encode_lag))&&<p role="status">OBS totals · {result.render_lag??'—'} missed rendering frames, {result.encode_lag??'—'} skipped encoding frames.</p>}
        {result.broadcast.destinations.length>0&&<ul aria-label="Relay destinations">{result.broadcast.destinations.map((item,index)=><li key={index}>
          <strong>{item.name??item.platform??'Relay destination'}</strong> · {statusNames[item.status]??item.status}{item.bitrate?` · ${Math.round(item.bitrate/1000).toLocaleString()} kb/s`:''}</li>)}</ul>}
        {result.inputs.length>0&&<details><summary><AudioLines size={15}/>Audio routes</summary>
          <p>OBS input → selected tracks → stream and recordings. Unknown routes need to be checked in OBS.</p>
          <div className="production-table"><table>
            <thead><tr><th>Input</th><th>Live {result.live_track??''}</th><th>VOD {result.vod_track??''}</th><th>Recording tracks</th></tr></thead>
            <tbody>{result.inputs.map(input=>{
              const heard=(track:number|null)=>track===null||input.tracks===null?'Unknown':
                input.muted||input.monitor==='monitor_only'?'Muted':input.active===false?'Inactive':input.tracks.includes(track)?'Included':'Excluded';
              return <tr key={input.name}><th scope="row">{input.name}</th><td>{heard(result.live_track)}</td><td>{heard(result.vod_track)}</td>
                <td>{result.recording_tracks&&input.tracks?result.recording_tracks.filter(track=>input.tracks?.includes(track)).join(', ')||'None':'Unknown'}</td></tr>;
            })}</tbody>
          </table></div>
        </details>}
        {result.diagnostic&&<p>{result.diagnostic}</p>}
        <div className="producer-controls">
          {result.scene&&(stream==='off air'||stream==='offline'||stream==='sending')&&<button type="button" className="button primary" disabled={busy}
            onClick={()=>setConfirm({scene:result.scene!,active:stream!=='sending'})}>{stream==='sending'?'Stop main OBS stream':'Review and go live'}</button>}
          {!result.scene&&<Link className="button" href="/streamer/?tab=connections#obs-connection-settings">Connect OBS</Link>}
        </div>
      </>}
      <details onToggle={event=>{
        setDetails(event.currentTarget.open);
        if(event.currentTarget.open&&!channels&&!busy)void readChannels();
      }}><summary>Stream titles and categories</summary>
        {details&&<div className="producer-tool-content">
          <p>Apply changes per channel. The main output starts separately.</p>
          <button type="button" className="button small" onClick={()=>void readChannels()} disabled={busy}>{busy?'Checking channels…':'Refresh channel details'}</button>
          {channels?.map(row=><ChannelDetails key={row.platform} channel={row}/>)}
        </div>}
      </details>
      {confirm&&<ChatDialog id="confirm-obs-output" title={confirm.active?'Go live with OBS':'Stop main OBS stream'}
        closeLabel="Cancel output change" onClose={()=>setConfirm(null)}>
        <div className="producer-tool-content"><p>Program scene · <strong>{confirm.scene}</strong></p>
          <p>OBS will {confirm.active?'start the main output configured in its Stream settings.':'stop its main stream. Verify separate portrait or relay outputs on the dashboard.'}</p>
          <div className="producer-controls"><button type="button" className="button" onClick={()=>setConfirm(null)}>Cancel</button>
            <button className="button primary" type="button" onClick={()=>void changeOutput()}>{confirm.active?'Start OBS stream':'Stop OBS stream'}</button></div>
        </div>
      </ChatDialog>}
    </div>}
  </details>;
}

function ChannelDetails({channel}:{channel:Channel}){
  const [selected,select]=useState('');
  const target=channel.targets.find(row=>row.id===selected)??channel.targets[0];
  const [title,setTitle]=useState(''),[category,setCategory]=useState(''),[tags,setTags]=useState('');
  const [busy,setBusy]=useState(false),[feedback,setFeedback]=useState<{error:boolean;text:string}|null>(null);
  const [query,setQuery]=useState(''),[found,setFound]=useState<{id:string;name:string}[]|null>(null),[searching,setSearching]=useState(false);
  useEffect(()=>{setTitle(target?.title??'');setCategory('');setTags('');setFeedback(null);},[target?.id,target?.title]);
  async function save(){
    if(!target||!title.trim())return;
    setFeedback(null);setBusy(true);
    try{
      const response=await streamControlApi<{message:string}>(base+'/channels',{method:'PUT',headers,body:JSON.stringify({
        platform:channel.platform,target:target.id,title:title.trim(),category:category.trim()||undefined,
        tags:channel.platform!=='youtube'&&tags.trim()?tags.split(',').map(tag=>tag.trim()).filter(Boolean):undefined})});
      setFeedback({error:false,text:response.message});
    }catch(reason){setFeedback({error:true,text:problem(reason)});}
    finally{setBusy(false);}
  }
  async function lookup(){
    setSearching(true);setFeedback(null);
    try{const result=await streamControlApi<{categories:{id:string;name:string}[]}>(base+'/categories/'+channel.platform+'?query='+encodeURIComponent(query.trim()));
      setFound(result.categories);}
    catch(reason){setFeedback({error:true,text:problem(reason)});}
    finally{setSearching(false);}
  }
  return <section className="producer-subsection" aria-label={platformNames[channel.platform]}><h3>{platformNames[channel.platform]}</h3>
    {channel.message&&<p>{channel.message}</p>}
    {channel.connected&&!channel.write&&target&&<p>Reconnect with permission to edit this channel.</p>}
    {target&&<form className="producer-tool-content" onSubmit={event=>{event.preventDefault();void save();}}>
      {channel.targets.length>1?<label>Broadcast<select value={target.id} onChange={event=>select(event.target.value)}>
        {channel.targets.map(row=><option key={row.id} value={row.id}>{row.label}</option>)}</select></label>:<p>{target.label}</p>}
      <div className="producer-controls"><label>Title<input value={title} required disabled={!channel.write||busy}
        maxLength={channel.platform==='youtube'?100:140} onChange={event=>setTitle(event.target.value)}/></label>
        {channel.platform!=='youtube'&&<label>Tags <small>(comma separated)</small><input value={tags} maxLength={260}
          placeholder="Keep current tags" disabled={!channel.write||busy} onChange={event=>setTags(event.target.value)}/></label>}
        <button className="button" disabled={!channel.write||busy||!title.trim()}>{busy?'Applying…':'Apply to '+platformNames[channel.platform]}</button>
      </div>
      <details><summary>Change category</summary><div className="producer-controls">
        <label>Category name<input value={query} maxLength={100} onChange={event=>setQuery(event.target.value)} placeholder="e.g. Gaming"/></label>
        <button className="button small" type="button" disabled={!channel.write||searching||query.trim().length<3} onClick={()=>void lookup()}>{searching?'Searching…':'Find categories'}</button>
        {!!found?.length&&<label>Category<select value={category} disabled={!channel.write||busy} onChange={event=>setCategory(event.target.value)}>
          <option value="">Keep current category</option>{found.map(row=><option value={row.id} key={row.id}>{row.name}</option>)}</select></label>}
        {found?.length===0&&<p>No matching categories. Try a different name.</p>}
        <label>Category ID <small>(manual)</small><input value={category} placeholder={target.category??'Keep current'}
          inputMode="numeric" pattern="[0-9]{1,12}" disabled={!channel.write||busy} onChange={event=>setCategory(event.target.value)}/></label>
      </div></details>
      {feedback&&<p role={feedback.error?'alert':'status'}>{feedback.text}</p>}
    </form>}
  </section>;
}
