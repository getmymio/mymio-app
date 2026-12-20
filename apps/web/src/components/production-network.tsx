'use client';

import {useEffect,useState} from 'react';
import {Network} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {ChatDialog} from './chat-dialog';

const endpoint='/api/production/network-sources';
const headers={'X-Mymio-Production-Tools':'1'};
type Protocol='rtsp'|'rtmp'|'srt'|'ndi';
type Feed={id:string;name:string;scene:string;collection:string;protocol:Protocol;backup:{name:string}|null};
type Options={scenes:string[];collection:string;program:string;ndi:boolean;items:{id:number;name:string}[]};
type Signal={shown:boolean;program:boolean;backup_shown:boolean|null;image:string|null;media_state:string|null;volume_db:number|null;muted:boolean|null;armed:boolean;message:string};
type Action='show'|'hide'|'fallback'|'arm'|'disarm'|'forget';
const reason=(error:unknown)=>error instanceof Error?error.message:'The network source action could not finish.';

export function ProductionNetwork({online}:{online?:boolean}){
  const [open,setOpen]=useState(false);
  return <>
    <button className="button" type="button" disabled={online===false} onClick={()=>setOpen(true)}><Network size={16}/> Network video</button>
    {open&&<ChatDialog id="production-network" title="Network video" description="Add a remote camera or audio and video feed to an OBS scene." onClose={()=>setOpen(false)}><NetworkDesk/></ChatDialog>}
  </>;
}

function NetworkDesk(){
  const [feeds,setFeeds]=useState<Feed[]>([]);
  const [options,setOptions]=useState<Options|null>(null);
  const [selected,setSelected]=useState('');
  const [signal,setSignal]=useState<Signal|null>(null);
  const [edit,setEdit]=useState(false);
  const [scene,setScene]=useState('');
  const [backup,setBackup]=useState('');
  const [name,setName]=useState('');
  const [address,setAddress]=useState('');
  const [protocol,setProtocol]=useState<Protocol>('rtsp');
  const [confirm,setConfirm]=useState<Action|null>(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const active=feeds.find(item=>item.id===selected);
  useEffect(()=>{
    const controller=new AbortController();
    void streamControlApi<Feed[]>(endpoint,{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted){setFeeds(value);setSelected(value[0]?.id??'');}
    }).catch(err=>{if(!controller.signal.aborted)setError(reason(err));});
    return()=>controller.abort();
  },[]);
  useEffect(()=>{
    if(!edit)return;
    const controller=new AbortController();
    setOptions(null);
    void streamControlApi<Options>(`${endpoint}/options${scene?`?scene=${encodeURIComponent(scene)}`:''}`,{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted){setOptions(value);if(!scene)setScene(value.program??value.scenes[0]??'');}
    }).catch(err=>{if(!controller.signal.aborted)setError(reason(err));});
    return()=>controller.abort();
  },[edit,scene]);
  async function save(){
    if(!options||!scene||busy)return;
    setError('');setMessage('');setBusy(true);
    try{
      const value=await streamControlApi<Feed>(endpoint,{method:'POST',headers,body:JSON.stringify({name,collection:options.collection,scene,protocol,address,backup_id:backup?Number(backup):null})});
      setFeeds(previous=>[...previous,value]);setSelected(value.id);setSignal(null);setConfirm(null);setEdit(false);setName('');setAddress('');setBackup('');
      setMessage('Added as a hidden source. Check it in OBS before showing it on program.');
    }catch(err){setError(reason(err));}
    finally{setBusy(false);}
  }
  async function run(action?:Action){
    if(!active||busy)return;
    setError('');setMessage('');setBusy(true);
    try{
      if(action){
        const result=await streamControlApi<{message:string}>(`${endpoint}/${active.id}/${action}`,{method:'POST',headers});
        setMessage(result.message);setConfirm(null);
        if(action==='forget'){
          const remaining=feeds.filter(row=>row.id!==active.id);
          setFeeds(remaining);setSelected(remaining[0]?.id??'');setSignal(null);return;
        }
      }
      setSignal(await streamControlApi<Signal>(`${endpoint}/${active.id}/signal`,{cache:'no-store'}));
    }catch(err){setError(reason(err));if(!action)setSignal(null);}
    finally{setBusy(false);}
  }
  return <div className="obs-production-content">
    <div className="obs-production-bar">
      {feeds.length>0&&<label>Feed<select disabled={busy} value={selected} onChange={event=>{setSelected(event.target.value);setSignal(null);setError('');setMessage('');setConfirm(null);}}>{feeds.map(row=><option key={row.id} value={row.id}>{row.name} · {row.scene}</option>)}</select></label>}
      <button className="button" type="button" onClick={()=>{setEdit(!edit);setConfirm(null);setError('');}} aria-expanded={edit}>{edit?'Close new feed':'Add a feed'}</button>
    </div>
    {edit&&<form className="obs-production-section" onSubmit={event=>{event.preventDefault();void save();}}>
      <div className="obs-production-bar">
        <label>Display name<input required maxLength={100} value={name} onChange={event=>setName(event.target.value)} placeholder="Remote camera"/></label>
        <label>Feed type<select value={protocol} onChange={event=>{setProtocol(event.target.value as Protocol);setAddress('');}}><option value="rtsp">RTSP camera</option><option value="rtmp">RTMP stream</option><option value="srt">SRT stream</option><option value="ndi" disabled={!options?.ndi}>NDI · DistroAV</option></select></label>
        <label>{protocol==='ndi'?'NDI source name':'Feed address'}<input required maxLength={2000} type={protocol==='ndi'?'text':'password'} autoComplete="off" value={address} onChange={event=>setAddress(event.target.value)} placeholder={protocol==='ndi'?'Computer (Camera)':`${protocol}://…`}/></label>
      </div>
      <div className="obs-production-bar">
        <label>OBS scene<select value={scene} onChange={event=>{setScene(event.target.value);setBackup('');}}><option value="">Choose a scene</option>{options?.scenes.map(item=><option key={item}>{item}</option>)}</select></label>
        <label>Backup source<select value={backup} onChange={event=>setBackup(event.target.value)}><option value="">None</option>{options?.items.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
        <button type="submit" className="button primary" disabled={busy||!options||!scene||!address.trim()||!name.trim()}>Add hidden source</button>
      </div>
      {options&&!options.ndi&&<p>NDI is available when DistroAV is installed in OBS.</p>}
      <p>For an RTMP input, your broadcaster or relay must provide a playback URL. OBS stores the feed address.</p>
    </form>}
    {active&&!edit&&<section className="obs-production-section">
      <p><strong>{active.name}</strong> · {active.protocol.toUpperCase()} · {active.scene}{active.backup?` · Backup: ${active.backup.name}`:''}</p>
      <div className="obs-production-bar">
        <button type="button" className="button" disabled={busy} onClick={()=>void run()}>Check picture and audio</button>
        <button type="button" className="button" disabled={busy} onClick={()=>setConfirm(signal?.shown?'hide':'show')}>{signal?.shown?'Hide feed':'Show feed'}</button>
        {active.backup&&<button type="button" className="button" disabled={busy} onClick={()=>setConfirm(signal?.backup_shown?'show':'fallback')}>{signal?.backup_shown?'Return to feed':'Show backup'}</button>}
        {active.backup&&active.protocol!=='ndi'&&<button type="button" className="button" disabled={busy} onClick={()=>void run(signal?.armed?'disarm':'arm')}>{signal?.armed?'Disarm automatic fallback':'Arm automatic fallback'}</button>}
        <button type="button" className="text-button" disabled={busy} onClick={()=>setConfirm('forget')}>Remove from list</button>
      </div>
      {confirm&&<div className="obs-production-bar"><p>{confirm==='forget'?'Remove this feed from Mymio and keep the OBS source?':`Apply the source visibility change to ${active.scene}? Viewers can see changes to the on-air scene.`}</p><button className="button primary" disabled={busy} type="button" onClick={()=>void run(confirm)}>Confirm</button><button type="button" className="button" onClick={()=>setConfirm(null)}>Cancel</button></div>}
      {signal&&<>
        <p>{signal.shown?'Visible in scene':'Hidden in scene'}{signal.program?' · On program':''}{signal.media_state?` · OBS reports ${signal.media_state}`:''}{signal.muted===true?' · Muted':signal.muted===false?` · Audio enabled${signal.volume_db===null?'':` at ${signal.volume_db.toFixed(1)} dB`}`:''}{signal.armed?' · Fallback armed':''}</p>
        {signal.image&&/^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(signal.image)&&<div className="obs-production-frame" style={{maxWidth:420}}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={signal.image} alt={`OBS picture from ${active.name}`}/>
        </div>}
        {active.protocol==='ndi'&&<p>Check the picture for a current signal. OBS does not report NDI signal loss to Mymio.</p>}
        {signal.message&&!message&&<p>{signal.message}</p>}
      </>}
    </section>}
    {message&&<p role="status">{message}</p>}
    {error&&<p role="alert" className="cue-error">{error}</p>}
  </div>;
}
