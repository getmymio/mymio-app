'use client';

import {useEffect, useRef, useState, type FormEvent} from 'react';
import {ArrowUpRight, Copy, Plus, Radio, Video, X} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {GuestISOControls,type GuestISOState} from './guest-iso-controls';
import {ProducerDrawPanel} from './producer-draw';
import {EpisodeCapturePanel} from './episode-capture-panel';
import {PhoneCameraPanel} from './phone-camera-panel';
import './guest-room.css';

type Recording = {id:string;name:string;extension:string;size:number;at:number;mode?:'audio'|'video';offset_seconds:number|null;offset_basis?:'obs'|'stage'|null;studio_source_id:string|null};
type Details = {name:string;title:string;volume:number;muted:boolean};
type Room = {id:string;name:string;title?:string;slot?:number;status:'waiting'|'backstage'|'ready'|'on_air'|'disconnected';invite_url:string;obs_path:string;camera_path?:string;screen_path?:string;screen_ready?:boolean;screen_on_air?:boolean;screen_preview_url?:string|null;volume?:number;muted?:boolean;call_url:string;invite_taken:boolean;messages:{sender:'host'|'guest';text:string}[];costream?:{id:string;event:string;status:'shared'|'connected'|'declined'}|null};
type Snapshot = {room:Room|null;guests?:Room[];guest_limit?:number;iso?:GuestISOState;layout?:'grid'|'solo'|'screen';layout_guest?:string|null;port:number;local_address:string;public_address:string|null;cloudflared:boolean;cloudflared_installable:boolean;tunnel:'off'|'starting'|'ready'|'error';message:string|null;recordings:Recording[]};
const labels={waiting:'Waiting for guest',backstage:'Backstage',ready:'Ready to go on air',on_air:'On the OBS source',disconnected:'Guest disconnected'};
const endpoint='/api/guest-room';
const message=(error:unknown)=>error instanceof Error?error.message:'Guest Room could not finish that step.';

function request<T>(path='', method='GET', body?:object, signal?:AbortSignal){
  return streamControlApi<T>(endpoint+path,{method,signal,cache:'no-store',
    headers:{'X-Mymio-Guest-Room':'1'},body:body?JSON.stringify(body):undefined});
}

export function GuestRoom(){
  const [data,setData]=useState<Snapshot|null>(null);
  const [name,setName]=useState('');
  const [title,setTitle]=useState('');
  const [address,setAddress]=useState('');
  const [chat,setChat]=useState('');
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [preview,setPreview]=useState(false);
  const [screenPreview,setScreenPreview]=useState(false);
  const [selected,setSelected]=useState('');
  const [adding,setAdding]=useState(false);
  const [details,setDetails]=useState<Details|null>(null);
  const [confirmRemove,setConfirmRemove]=useState(false);
  const [confirmClose,setConfirmClose]=useState(false);
  const [readyRecording,setReadyRecording]=useState<Record<string,string>>({});
  const [revoiceUploads,setRevoiceUploads]=useState<Record<string,string>>({});
  const ongoing=useRef('');
  const version=useRef(0);
  const guests=data?.guests??(data?.room?[data.room]:[]);
  const room=guests.find(guest=>guest.id===selected)??guests[0];
  const roomPath=room?.slot?'/guests/'+encodeURIComponent(room.id):'';
  const roomDetails=room?{name:room.name,title:room.title??'',volume:room.volume??100,muted:room.muted??false}:null;

  useEffect(()=>{
    const lifetime=new AbortController();
    let loading=false;
    const stop=pollWhileVisible(()=>{
      if(loading||ongoing.current)return;
      loading=true;
      const readVersion=version.current;
      void request<Snapshot>('', 'GET', undefined, lifetime.signal)
        .then(value=>{if(!lifetime.signal.aborted&&readVersion===version.current)setData(value);})
        .catch(error=>{if(!lifetime.signal.aborted&&readVersion===version.current)setError(message(error));})
        .finally(()=>{loading=false;});
    },2500);
    return ()=>{stop();lifetime.abort();};
  },[]);

  async function change(path:string,body?:object,method='POST'){
    if(ongoing.current)return null;
    version.current++;
    ongoing.current=path;
    setBusy(path);setError('');setNotice('');
    try{
      const value=await request<Snapshot>(path,method,body);
      setData(value);
      return value;
    }catch(error){setError(message(error));return null;}
    finally{ongoing.current='';setBusy('');}
  }

  async function copy(text:string,label:string){
    try{await navigator.clipboard.writeText(text);setNotice(label+' copied.');}
    catch{setError('Select and copy the link from its field.');}
  }

  async function sendChat(event:FormEvent){
    event.preventDefault();
    if(chat.trim()&&await change(roomPath+'/messages',{text:chat}))setChat('');
  }

  async function prepareRecording(id:string){
    if(ongoing.current)return;
    const path='/recordings/'+id+'/studio';
    version.current++;
    ongoing.current=path;
    setBusy(path);setError('');setNotice('');
    try{
      const result=await request<{source:{id:string}}>(path,'POST');
      setReadyRecording(previous=>({...previous,[id]:result.source.id}));
    }catch(error){setError(message(error));}
    finally{ongoing.current='';setBusy('');}
  }

  async function prepareRevoice(id:string){
    if(ongoing.current)return;
    const path='/api/revoice/uploads/from-guest/'+id;
    ongoing.current=path;
    setBusy(path);setError('');setNotice('');
    try{
      const result=await streamControlApi<{id:string}>(path,{method:'POST',headers:{'X-Mymio-Revoice':'1'}});
      setRevoiceUploads(previous=>({...previous,[id]:result.id}));
    }catch(error){setError(message(error));}
    finally{ongoing.current='';setBusy('');}
  }

  async function addSource(output?:string){
    if(ongoing.current)return;
    const path='/obs-source'+(output?'/'+encodeURIComponent(output):'');
    ongoing.current=path;
    setBusy(path);setError('');setNotice('');
    try{
      const result=await request<{scene:string}>(path,'POST');
      setNotice('Guest Browser Source added to '+result.scene+'.');
    }catch(error){setError(message(error));}
    finally{ongoing.current='';setBusy('');}
  }

  function selectGuest(id:string){
    setSelected(id);setChat('');setDetails(null);setConfirmRemove(false);setScreenPreview(false);
  }

  async function createGuest(event:FormEvent){
    event.preventDefault();
    const initial=!room;
    const payload={name:name.trim(),public_address:null,...(title.trim()?{title:title.trim()}:{})};
    const next=await change(initial?'/open':'/guests',payload);
    if(next){
      const guest=next.guests?.find(item=>!guests.some(previous=>previous.id===item.id));
      if(guest)selectGuest(guest.id);
      setName('');setTitle('');setAdding(false);
    }
  }

  return <div className="guest-room">
    <section className="panel guest-room-panel" aria-labelledby="guest-room-heading">
      <header className="guest-room-header"><div><h2 id="guest-room-heading"><Video size={20}/>Guest Room</h2>
        <p>Invite up to four people, check their feeds backstage, and bring them into OBS when ready.</p></div>
        {room&&<span className={'guest-room-status status-'+room.status} role="status">{labels[room.status]}</span>}</header>
      {error&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
      {notice&&<p role="status">{notice}</p>}
      {data?.message&&<p role="status">{data.message}</p>}
      {!data&&!error&&<p role="status">Checking Guest Room…</p>}
      {data&&(!room||adding)&&<form className="guest-room-form" onSubmit={createGuest}>
        <label>Guest’s display name<input required value={name} maxLength={60} onChange={event=>setName(event.target.value)} placeholder="e.g. Alex"/></label>
        <label>Title or role <small>(optional)</small><input value={title} maxLength={80} onChange={event=>setTitle(event.target.value)} placeholder="e.g. Co-host"/></label>
        <button className="button primary" disabled={Boolean(busy)||!name.trim()}>{room?'Create invite':'Open room'}</button>
        {room&&<button type="button" className="button" onClick={()=>{setAdding(false);setName('');setTitle('');}}>Cancel</button>}
      </form>}
      {data&&room&&<>
        <div className="guest-room-roster" role="group" aria-label="Guests">
          {guests.map(guest=><button type="button" key={guest.id} className="button guest-room-guest" aria-pressed={guest.id===room.id}
            disabled={Boolean(busy)} onClick={()=>selectGuest(guest.id)}><strong>{guest.name}</strong><small>{labels[guest.status]}{guest.muted?' · Audio muted':''}</small></button>)}
          {guests.length<(data.guest_limit??4)&&!adding&&<button type="button" className="button" onClick={()=>setAdding(true)}><Plus size={16}/>Invite guest</button>}
        </div>
        <div className="guest-room-steps">
          <section><h3>Invite {room.name}</h3>
            {!data.public_address&&<p>Use a public HTTPS link for someone on another network.</p>}
            {!data.public_address&&(data.cloudflared||data.cloudflared_installable)&&<button type="button" className="button primary" disabled={Boolean(busy)||data.tunnel==='starting'} onClick={()=>void change('/cloudflare')}>
              {data.tunnel==='starting'?'Opening Cloudflare link…':data.cloudflared?'Create Cloudflare invite link':'Set up Cloudflare invite link'}</button>}
            <label>{data.public_address?'Guest invite link':'Local test link'}<span className="guest-room-copy">
              <input readOnly value={room.invite_url} onFocus={event=>event.target.select()}/>
              <button className="button" disabled={room.invite_taken} type="button" onClick={()=>void copy(room.invite_url,'Invite link')} aria-label="Copy guest invite link"><Copy size={16}/></button>
            </span></label>
            {room.invite_taken&&<small>This invitation has been used. The guest can reconnect from their original browser tab.</small>}
            <details><summary>Remote connection options</summary>
              {!data.cloudflared&&!data.cloudflared_installable&&<p>Install <a href="https://developers.cloudflare.com/tunnel/downloads/" target="_blank" rel="noreferrer">cloudflared</a> to create a temporary link here. Restart Mymio if the launcher hasn’t picked up the installation.</p>}
              <p>For a named Cloudflare Tunnel or ngrok, forward to <code>{data.local_address}</code> and enter its public address below.</p>
              <form className="guest-room-form" onSubmit={event=>{event.preventDefault();void change('/address',{name:room.name,public_address:address.trim()},'PUT');}}>
                <label>Public HTTPS address<input type="url" placeholder={data.public_address??'https://guest.example.com'} value={address} onChange={event=>setAddress(event.target.value)} required/></label>
                <button className="button" disabled={Boolean(busy)||!address.trim()}>Use address</button>
              </form>
            </details>
          </section>
          <section><h3>Connect OBS</h3>
            <p>Add this URL as a Browser Source in the scene your guest will appear in. It stays transparent while the guest is backstage.</p>
            <label>Guest Browser Source<span className="guest-room-copy">
              <input readOnly value={mediaUrl(room.obs_path)} onFocus={event=>event.target.select()}/>
              <button type="button" className="button" aria-label="Copy guest Browser Source" onClick={()=>void copy(mediaUrl(room.obs_path),'Browser Source')}><Copy size={16}/></button>
            </span></label>
            <div className="guest-room-actions">
              <button type="button" className="button" disabled={Boolean(busy)} onClick={()=>void addSource()}>Add to current OBS scene</button>
              <button type="button" className="button" onClick={()=>setPreview(!preview)} aria-expanded={preview}>{preview?'Close private call':'Open private call'}</button>
              <button type="button" className={'button'+(room.status==='ready'?' primary':'')} disabled={Boolean(busy)||!['ready','on_air'].includes(room.status)}
                onClick={()=>void change(roomPath+'/stage/'+(room.status==='on_air'?'hide':'show'))}><Radio size={16}/>{room.status==='on_air'?'Take off screen':'Bring on screen'}</button>
            </div>
            {room.status!=='ready'&&room.status!=='on_air'&&<small>The guest needs to mark their mic and camera ready first.</small>}
            {room.slot&&<details><summary>Separate OBS sources</summary>
              <p>Use the combined source or add camera and screen sources separately in a custom OBS scene.</p>
              {(['camera','screen'] as const).map(kind=>{
                const path=kind==='camera'?room.camera_path:room.screen_path;
                if(!path)return null;
                const output=path.split('/').at(-1);
                return <div key={kind} className="guest-room-actions">
                  <button type="button" className="button small" onClick={()=>void copy(mediaUrl(path),kind==='camera'?'Camera link':'Screen link')}>Copy {kind} link</button>
                  <button type="button" className="button small" disabled={Boolean(busy)} onClick={()=>void addSource(output)}>Add {kind} source to OBS</button>
                </div>;
              })}
            </details>}
          </section>
        </div>
        {room.slot&&<section aria-label="Guest program layout" className="guest-room-layout">
          <h3>Combined OBS layout</h3>
          <div className="guest-room-actions">
            <button type="button" className="button" disabled={Boolean(busy)} aria-pressed={data.layout==='grid'} onClick={()=>void change('/layout',{layout:'grid'},'PUT')}>Guest grid</button>
            <button type="button" className="button" disabled={Boolean(busy)||room.status!=='on_air'}
              aria-pressed={data.layout==='solo'&&data.layout_guest===room.id} onClick={()=>void change('/layout',{layout:'solo',guest_id:room.id},'PUT')}>Spotlight {room.name}</button>
            {room.screen_ready&&<button type="button" className="button" disabled={Boolean(busy)||room.status!=='on_air'}
              onClick={()=>void change(roomPath+'/screen/'+(room.screen_on_air?'hide':'show'))}>{room.screen_on_air?'Hide screen share':'Enable screen share'}</button>}
            {room.screen_on_air&&<button type="button" className="button" disabled={Boolean(busy)}
              aria-pressed={data.layout==='screen'&&data.layout_guest===room.id} onClick={()=>void change('/layout',{layout:'screen',guest_id:room.id},'PUT')}>Guest + screen</button>}
            {room.screen_preview_url&&<button type="button" className="button" aria-expanded={screenPreview} onClick={()=>setScreenPreview(!screenPreview)}>
              {screenPreview?'Close screen preview':'Preview guest’s screen'}</button>}
          </div>
          {screenPreview&&room.screen_preview_url&&<div className="guest-room-private"><iframe title={'Private screen preview for '+room.name} src={room.screen_preview_url} allow="autoplay https://vdo.ninja" referrerPolicy="no-referrer"/></div>}
        </section>}
        {preview&&<div className="guest-room-private">
          <div className="guest-room-actions">
            <p>Use headphones and keep this browser’s audio out of OBS. The OBS source handles the audience mix.</p>
            <a className="button small" href={room.call_url} target="_blank" rel="noreferrer" onClick={()=>setPreview(false)}>
              Open call in a new tab <ArrowUpRight size={14}/>
            </a>
          </div>
          <iframe title="Private backstage call" src={room.call_url} allow="camera https://vdo.ninja; microphone https://vdo.ninja; autoplay https://vdo.ninja" referrerPolicy="no-referrer"/>
        </div>}
        {room.slot&&roomDetails&&<section aria-label="Guest identity and audio">
          <div className="guest-room-actions">
            <button type="button" className="button" disabled={Boolean(busy)} onClick={()=>setDetails(details?null:roomDetails)} aria-expanded={Boolean(details)}>Guest details and level</button>
            <button type="button" className="button" disabled={Boolean(busy)} aria-pressed={roomDetails.muted}
              onClick={()=>void change(roomPath,{...roomDetails,muted:!roomDetails.muted},'PUT')}>{roomDetails.muted?'Unmute guest in OBS':'Mute guest in OBS'}</button>
          </div>
          {details&&<form className="guest-room-form" onSubmit={async event=>{
            event.preventDefault();if(await change(roomPath,details,'PUT'))setDetails(null);
          }}>
            <label>On-screen name<input required maxLength={60} value={details.name} onChange={event=>setDetails({...details,name:event.target.value})}/></label>
            <label>On-screen title<input maxLength={80} value={details.title} onChange={event=>setDetails({...details,title:event.target.value})}/></label>
            <label>Guest level in OBS <output>{details.volume}%</output><input type="range" min={0} max={100} value={details.volume} onChange={event=>setDetails({...details,volume:Number(event.target.value)})}/></label>
            <button className="button primary" disabled={Boolean(busy)||!details.name.trim()}>Save guest details</button>
          </form>}
        </section>}
        <details className="guest-room-chat"><summary>Backstage messages{room.messages.length>0?' ('+room.messages.length+')':''}</summary>
          {room.invite_taken&&<div className="guest-room-actions" role="group" aria-label="Private guest cues">
            {['Ready in 30 seconds','Check your microphone','Wrap up when ready'].map(text=><button type="button" key={text}
              className="button small" disabled={Boolean(busy)} onClick={()=>void change(roomPath+'/messages',{text})}>{text}</button>)}
          </div>}
          {room.messages.length>0&&<ol aria-label="Backstage messages">{room.messages.map((item,index)=><li key={index}><strong>{item.sender==='host'?'You':room.name}</strong> {item.text}</li>)}</ol>}
          <form className="guest-room-form" onSubmit={sendChat}><label>Message for the guest<input maxLength={300} value={chat} onChange={event=>setChat(event.target.value)}/></label><button className="button" disabled={Boolean(busy)||!chat.trim()}>Send</button></form>
        </details>
        <div className="guest-room-actions">
          {room.slot&&guests.length>1&&(confirmRemove?<><span>Remove {room.name} and expire their invite?</span>
            <button type="button" className="button" onClick={()=>setConfirmRemove(false)}>Keep guest</button>
            <button type="button" className="button" disabled={Boolean(busy)} onClick={async()=>{if(await change(roomPath,undefined,'DELETE'))selectGuest('');}}>Remove guest</button></>:
            <button type="button" className="button" onClick={()=>setConfirmRemove(true)}>Remove {room.name}</button>)}
          {confirmClose?<><span>End the calls and expire their invitations? Let guests finish sending recordings first.</span><button type="button" className="button" onClick={()=>setConfirmClose(false)}>Keep room open</button>
            <button type="button" className="button primary" disabled={Boolean(busy)} onClick={async()=>{if(await change('/close')){setConfirmClose(false);setPreview(false);}}}>End room</button></>:
            <button type="button" className="button" onClick={()=>setConfirmClose(true)}><X size={15}/>Close room</button>}
        </div>
      </>}
    </section>
    <PhoneCameraPanel/>
    <EpisodeCapturePanel guestRecordings={data?.recordings}/>
    <ProducerDrawPanel/>
    <GuestISOControls iso={data?.iso} guests={guests} onSnapshot={value=>{version.current++;setData(value as Snapshot);}}/>
    {Boolean(data?.recordings.length)&&<section className="panel guest-room-panel" aria-label="Guest recordings">
      <h2>Guest recordings</h2><p>Download the clean track, open its video in Studio, or prepare it for dubbing in Revoice. Timing estimates help line it up with the broadcast recording.</p>
      <ul className="guest-room-recordings">{data!.recordings.map(recording=>{
        const video=recording.mode!=='audio'&&['.mp4','.webm','.mkv'].includes(recording.extension);
        const source=readyRecording[recording.id]??recording.studio_source_id;
        const upload=revoiceUploads[recording.id];
        return <li key={recording.id}><div><strong>{recording.name}</strong>
          <small>{new Date(recording.at*1000).toLocaleString()} · {(recording.size/1024/1024).toFixed(1)} MB {recording.offset_seconds!==null&&
            (recording.offset_basis==='obs'?'· OBS recording: ':'· Relative to going on screen: ')+recording.offset_seconds.toFixed(1)+' s'}</small>
        </div><div className="guest-room-actions">
          <a className="button small" href={mediaUrl(endpoint+'/recordings/'+recording.id)} download>Download</a>
          {source?<a className="button small primary" href={'/studio/editor/?tool=video&recording='+encodeURIComponent(source)}>Open in Studio <ArrowUpRight size={14}/></a>:
            video&&<button type="button" className="button small" disabled={Boolean(busy)} onClick={()=>void prepareRecording(recording.id)}>
              {busy.endsWith(recording.id+'/studio')?'Preparing…':'Prepare in Studio'}</button>}
          {upload?<a className="button small" href={'/live/revoice/?upload='+encodeURIComponent(upload)}>Open in Revoice <ArrowUpRight size={14}/></a>:
            <button type="button" className="button small" disabled={Boolean(busy)||recording.size>1024**3} onClick={()=>void prepareRevoice(recording.id)}>
              {busy==='/api/revoice/uploads/from-guest/'+recording.id?'Preparing…':'Prepare in Revoice'}</button>}
        </div></li>;
      })}</ul>
    </section>}
  </div>;
}
