'use client';

import {useEffect,useRef,useState,type FormEvent} from 'react';
import {ArrowUpRight,Mic,Plus} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import './episode-capture-panel.css';

type Mode='live'|'later'|'pickup';
type Invite={id:string;name:string;mode:Mode;expires:number;revoked:boolean;start?:number;end?:number};
type Track={id:string;kind:'audio'|'screen'|'camera';bytes:number};
type Take={id:string;name:string;mode:Mode;invite:string;time:number;complete:boolean;approved:boolean;duration:number|null;
  position:number|null;offset:number|null;accuracy_seconds:number|null;tracks:Track[]};
type Episode={id:string;title:string;start:number|null;stop:number|null;studio:{id:string;stale?:boolean}|null;preparing:boolean;prepare_error?:string;
  takes_count:number;invites?:Invite[];takes?:Take[]};
type GuestRecording={id:string;name:string;mode?:'audio'|'video';at:number};
type Overview={episodes:Episode[];local_address:string;public_address:string|null;cloudflared:boolean;
  cloudflared_installable:boolean;tunnel:'off'|'starting'|'ready'|'error';message?:string};
type Created={url:string;invite:Invite;localOnly?:boolean};
const endpoint='/api/production/episodes';
const errorText=(error:unknown)=>error instanceof Error?error.message:'Mymio could not finish that step.';
const example='e.g. 01:23.5';
const labels={live:'Join live',later:'Record later',pickup:'Pickup'};
const tracks={audio:'Microphone',camera:'Camera',screen:'Screen'};

function api<T>(path='',method='GET',body?:object,signal?:AbortSignal,headers?:Record<string,string>){
  return streamControlApi<T>(endpoint+path,{method,signal,headers:{'X-Mymio-Guest-Room':'1',...headers},cache:'no-store',
    body:body===undefined?undefined:JSON.stringify(body)});
}

function time(value:number|null|undefined){
  if(value===undefined||value===null)return '';
  return Math.floor(value/60)+':'+(value%60).toFixed(2).padStart(5,'0');
}

function parse(value:string){
  if(!/^\d+(?::\d{1,2}){0,2}(?:\.\d+)?$/.test(value.trim()))return NaN;
  return value.split(':').reduce((result,part)=>result*60+Number(part),0);
}

function bytes(value:number){
  return value<1024*1024?Math.floor(value/1024)+' KB':(value/1024/1024).toFixed(1)+' MB';
}

export function EpisodeCapturePanel({guestRecordings=[]}:{guestRecordings?:GuestRecording[]}){
  const [open,setOpen]=useState(false),[library,setLibrary]=useState<Overview|null>(null),[selected,setSelected]=useState(''),
    [episode,setEpisode]=useState<Episode|null>(null),[title,setTitle]=useState(''),[busy,setBusy]=useState(''),[error,setError]=useState(''),
    [notice,setNotice]=useState(''),[creating,setCreating]=useState(false),[invite,setInvite]=useState<Created|null>(null),
    [guest,setGuest]=useState(''),[prompt,setPrompt]=useState(''),[mode,setMode]=useState<Mode>('live'),[hours,setHours]=useState(24),
    [inPoint,setInPoint]=useState(''),[outPoint,setOutPoint]=useState(''),[address,setAddress]=useState(''),
    [listening,setListening]=useState<string|null>(null),[placement,setPlacement]=useState<{id:string;value:string}|null>(null),
    [libraryTake,setLibraryTake]=useState(''),[revoiceUploads,setRevoiceUploads]=useState<Record<string,string>>({});
  const disclosure=useRef<HTMLDetailsElement>(null), pending=useRef(false), urlField=useRef<HTMLInputElement>(null),
    version=useRef(0);

  useEffect(()=>{
    const params=new URLSearchParams(window.location.search);
    const project=params.get('episode')??'';
    if(window.location.hash==='#episode-recordings'||(/^[a-f0-9]{32}$/.test(project)&&params.has('pickupStart'))){
      if(disclosure.current)disclosure.current.open=true;
      setOpen(true);
    }
    if(/^[a-f0-9]{32}$/.test(project))setSelected(project);
    if(params.has('pickupStart')&&params.has('pickupEnd')){
      const start=Number(params.get('pickupStart')),end=Number(params.get('pickupEnd'));
      if(Number.isFinite(start)&&Number.isFinite(end)&&start>=0&&end>start&&end<=14400){
        setMode('pickup');setInPoint(time(start));setOutPoint(time(end));setCreating(true);
      }
    }
  },[]);
  useEffect(()=>{
    if(!open)return;
    const lifetime=new AbortController();
    let fetching=false;
    const stop=pollWhileVisible(()=>{
      if(fetching||pending.current)return;
      fetching=true;
      const rev=version.current;
      void Promise.all([api<Overview>('','GET',undefined,lifetime.signal),
        selected?api<Episode>('/'+selected,'GET',undefined,lifetime.signal):Promise.resolve(null)])
        .then(([rows,current])=>{
          if(lifetime.signal.aborted||version.current!==rev)return;
          setLibrary(rows);
          setEpisode(current);
        }).catch(reason=>{if(!lifetime.signal.aborted&&version.current===rev)setError(errorText(reason));})
        .finally(()=>{fetching=false;});
    },3000);
    return()=>{lifetime.abort();stop();};
  },[open,selected]);

  async function act<T>(label:string,path:string,method='POST',body?:object,headers?:Record<string,string>){
    if(pending.current)return null;
    pending.current=true;version.current++;setBusy(label);setError('');setNotice('');
    try{return await api<T>(path,method,body,undefined,headers);}
    catch(reason){setError(errorText(reason));return null;}
    finally{pending.current=false;setBusy('');}
  }
  function choose(id:string){
    setSelected(id);setEpisode(null);setInvite(null);setListening(null);setPlacement(null);setError('');
  }
  async function refreshCurrent(id=selected){
    try{
      const result=await api<Episode>('/'+id);
      if(id===selected)setEpisode(result);
    }catch(reason){setError(errorText(reason));}
  }
  async function createEpisode(event:FormEvent){
    event.preventDefault();
    const result=await act<Episode>('episode','','POST',{title:title.trim()});
    if(result){
      choose(result.id);setEpisode(result);setTitle('');
      setLibrary(value=>value?{...value,episodes:[result,...value.episodes]}:value);
    }
  }
  async function issue(event?:FormEvent,host=false){
    event?.preventDefault();
    if(!episode)return;
    const start=mode==='pickup'&&!host?parse(inPoint):undefined;
    const end=mode==='pickup'&&!host?parse(outPoint):undefined;
    if(mode==='pickup'&&!host&&(!Number.isFinite(start)||!Number.isFinite(end)||Number(end)-Number(start)<.2)){
      setError('Enter a valid pickup range, for example 01:20 to 01:28.');return;
    }
    const result=await act<Created>('invite','/'+episode.id+'/invites','POST',{
      name:host?'Host':guest.trim(),mode:host?'live':mode,prompt:host?'':prompt.trim(),hours,...(start!==undefined?{start,end}:{})});
    if(result){
      if(host&&library?.local_address){
        const remote=new URL(result.url);
        result.url=new URL(remote.pathname+remote.search+remote.hash,library.local_address).href;
        result.localOnly=true;
      }
      setInvite(result);setGuest('');setCreating(false);await refreshCurrent();
    }
  }
  async function rotate(row:Invite){
    if(!episode)return;
    const result=await act<Created>('rotate','/'+episode.id+'/invites/'+row.id+'/rotate');
    if(result){setInvite(result);await refreshCurrent();}
  }
  async function revoke(row:Invite){
    if(!episode)return;
    if(await act('revoke','/'+episode.id+'/invites/'+row.id+'/revoke')){
      if(invite?.invite.id===row.id)setInvite(null);
      await refreshCurrent();
    }
  }
  async function record(action:'start'|'stop'){
    if(!episode)return;
    const result=await act<Episode>(action,'/'+episode.id+'/clock/'+action);
    if(result)setEpisode(result);
  }
  async function selectTake(take:Take,approved:boolean,positionText?:string){
    if(!episode)return;
    const position=positionText?.trim()?parse(positionText):take.position;
    if(position!==null&&(!Number.isFinite(position)||position>14400)){
      setError('Enter an episode timestamp in seconds or minutes:seconds.');return;
    }
    const result=await act<Episode>('take','/'+episode.id+'/takes/'+take.id,'PUT',{approved,position});
    if(result){setEpisode(result);setPlacement(null);}
  }
  async function prepareRevoice(take:Take,track:Track){
    if(!episode)return;
    const result=await act<{id:string}>('revoice-'+track.id,
      '/'+episode.id+'/takes/'+take.id+'/tracks/'+track.id+'/revoice','POST',undefined,{'X-Mymio-Revoice':'1'});
    if(result)setRevoiceUploads(value=>({...value,[track.id]:result.id}));
  }
  async function makeStudio(){
    if(!episode)return;
    const value=await act<{preparing?:boolean;source?:{id:string}}>('studio','/'+episode.id+'/studio');
    if(value?.preparing)setEpisode({...episode,preparing:true,prepare_error:undefined});
    if(value?.source)await refreshCurrent();
  }
  async function attachGuestTake(){
    if(!episode||!libraryTake)return;
    const result=await act<Episode>('guest-take','/'+episode.id+'/guest-takes/'+libraryTake);
    if(result){setEpisode(result);setLibraryTake('');}
  }
  async function setupReceiver(method:'quick'|'address'){
    const result=await act<Overview>('receiver','/receiver/'+method,method==='quick'?'POST':'PUT',
      method==='address'?{address:address.trim()}:undefined);
    if(result){
      if(invite?.url&&!invite.localOnly&&!invite.url.startsWith(result.public_address??result.local_address))setInvite(null);
      setLibrary(current=>current?{...current,...result}:current);
    }
  }
  async function copy(){
    if(!invite)return;
    try{await navigator.clipboard.writeText(invite.url);setNotice('Recording link copied.');}
    catch{urlField.current?.focus();urlField.current?.select();}
  }

  const running=episode?.start!=null&&episode?.stop==null;
  const canPrepare=Boolean(episode?.takes?.some(take=>take.approved&&take.complete))&&!running;
  return <details ref={disclosure} className="panel producer-tool episode-capture-panel" id="episode-recordings"
    onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Mic size={18}/>Episode recording and pickups</summary>
    {open&&<div className="episode-body">
      <p>Record clean camera, microphone and screen tracks, even when OBS is off. Send a recording link for a guest response or a specific pickup.</p>
      {error&&<p className="workspace-feedback is-error" role="alert">{error}</p>}
      {notice&&<p role="status">{notice}</p>}
      <div className="episode-actions">
        {!!library?.episodes.length&&<label>Episode<select value={selected} onChange={event=>choose(event.target.value)}>
          <option value="">Choose an episode</option>
          {library.episodes.map(row=><option key={row.id} value={row.id}>{row.title}</option>)}
        </select></label>}
        <form className="episode-actions" onSubmit={createEpisode}>
          <label>New episode<input value={title} onChange={event=>setTitle(event.target.value)} maxLength={100} required placeholder="Episode title"/></label>
          <button className="button" disabled={Boolean(busy)||!title.trim()}><Plus size={15}/>Create episode</button>
        </form>
      </div>
      {episode&&<div className="episode-main">
        <header className="episode-actions"><div>
          <h3>{episode.title}</h3><span role="status">{running?'Recording live':episode.stop?'Live session finished':'Episode ready'}</span></div>
          {running?<button className="button" type="button" onClick={()=>void record('stop')} disabled={Boolean(busy)}>Stop episode</button>:
            episode.start===null&&<button className="button primary" type="button" onClick={()=>void record('start')} disabled={Boolean(busy)}>Start episode</button>}
          {episode.stop===null&&<button className="button" type="button" disabled={Boolean(busy)} onClick={()=>void issue(undefined,true)}>Set up host recorder</button>}
          <button className="button" type="button" disabled={Boolean(busy)} onClick={()=>setCreating(value=>!value)}><Plus size={15}/>Recording request</button>
        </header>
        {creating&&<form className="episode-box" onSubmit={issue}>
          <h4>Invite a participant</h4>
          <div className="episode-fields">
            <label>Participant<input required value={guest} maxLength={60} onChange={event=>setGuest(event.target.value)}/></label>
            <label>Request<select value={mode} onChange={event=>setMode(event.target.value as Mode)}>
              <option value="live">Join the live episode clock</option>
              <option value="later">Record later</option>
              <option value="pickup">Replace or rerecord a passage</option>
            </select></label>
            <label>Link expires<select value={hours} onChange={event=>setHours(Number(event.target.value))}>
              <option value={1}>In one hour</option><option value={24}>In one day</option><option value={168}>In one week</option>
            </select></label>
            {mode==='pickup'&&<><label>Source start<input required value={inPoint} onChange={event=>setInPoint(event.target.value)} placeholder={example}/></label>
              <label>Source end<input required value={outPoint} onChange={event=>setOutPoint(event.target.value)} placeholder={example}/></label></>}
          </div>
          <label>Prompt or script <small>Optional</small><textarea value={prompt} maxLength={5000} rows={4} onChange={event=>setPrompt(event.target.value)}/></label>
          {mode==='pickup'&&<p>Approved pickups land at the requested time as separate tracks. Choose where to use them in Studio.</p>}
          <div className="episode-actions"><button className="button primary" disabled={Boolean(busy)||!guest.trim()}>Create recording link</button>
            <button className="button" type="button" onClick={()=>setCreating(false)}>Close request</button></div>
        </form>}
        {invite&&<div className="episode-box">
          <label>Recording link for {invite.invite.name}<input ref={urlField} value={invite.url} readOnly onFocus={event=>event.target.select()}/></label>
          {new URL(invite.url).hostname==='127.0.0.1'&&<p>{invite.localOnly?'Open this link on the host computer to arm your devices.':'This link opens on the host computer. Set up a remote address before sharing with guests.'}</p>}
          <div className="episode-actions"><button className="button" type="button" onClick={()=>void copy()}>Copy recording link</button>
            <a className="button" href={invite.url} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={15}/>Open recorder</a></div>
        </div>}
        <details className="episode-box"><summary>Remote recording links</summary>
          <p>{library?.public_address?'Remote address: '+library.public_address:'Use HTTPS for guests outside this computer.'}
          {' '}Quick Tunnel addresses can change if Mymio closes. A named HTTPS tunnel keeps the same link.</p>
          {library?.message&&<p role="status">{library.message}</p>}
          {(library?.cloudflared_installable||library?.cloudflared)&&
            <button className="button" disabled={Boolean(busy)||library.tunnel==='starting'} type="button" onClick={()=>void setupReceiver('quick')}>
              {library.tunnel==='starting'?'Opening tunnel…':'Set up Cloudflare invite link'}</button>}
          <form className="episode-actions" onSubmit={event=>{event.preventDefault();void setupReceiver('address');}}>
            <label>Named tunnel address<input type="url" value={address} onChange={event=>setAddress(event.target.value)} placeholder="https://record.example.com" required/></label>
            <button className="button" disabled={Boolean(busy)||!address.trim()}>Use address</button>
          </form>
          <small>Forward the tunnel to {library?.local_address}.</small>
        </details>
        {!!episode.invites?.length&&<details className="episode-box"><summary>Issued links ({episode.invites.length})</summary>
          <ul className="episode-rows">{episode.invites.map(row=><li key={row.id}>
            <div><strong>{row.name}</strong><p>{labels[row.mode]}{row.mode==='pickup'?' · '+time(row.start)+'–'+time(row.end):''}
              {' · '}{row.revoked?'Revoked':row.expires*1000<Date.now()?'Expired':'Until '+new Date(row.expires*1000).toLocaleString()}</p></div>
            <div className="episode-actions"><button type="button" className="button small" disabled={Boolean(busy)} onClick={()=>void rotate(row)}>Issue new link</button>
              {!row.revoked&&<button type="button" className="button small" disabled={Boolean(busy)} onClick={()=>void revoke(row)}>Revoke link</button>}</div>
          </li>)}</ul>
        </details>}
        <section className="episode-box" aria-labelledby="episode-review-title">
          <h4 id="episode-review-title">Review takes</h4>
          {guestRecordings.some(row=>row.mode)&&<details><summary>Bring in a Guest Room take</summary>
            <div className="episode-actions"><label>Separate recording<select value={libraryTake} onChange={event=>setLibraryTake(event.target.value)}>
              <option value="">Choose a take</option>{guestRecordings.filter(row=>row.mode).map(row=>
                <option key={row.id} value={row.id}>{row.name} · {new Date(row.at*1000).toLocaleString()}</option>)}</select></label>
              <button className="button" type="button" disabled={Boolean(busy)||!libraryTake} onClick={()=>void attachGuestTake()}>Add to review</button></div>
          </details>}
          {!episode.takes?.length&&<p>Submitted takes and live track transfers will appear here.</p>}
          <ul className="episode-rows">{episode.takes?.map(take=><li key={take.id}>
            <div><strong>{take.name}</strong><p>{labels[take.mode]} · {new Date(take.time*1000).toLocaleString()}
              {' · '}{take.complete?(take.approved?'In Studio selection':'Ready to review'):'Receiving'}
              {take.duration===null?'':' · '+time(take.duration)}</p>
              <p>{take.position!==null?'Starts at '+time(take.position):take.offset!==null?'Starts near '+time(take.offset):'Appends after the live tracks'}
                {take.accuracy_seconds!==null?' · estimated clock offset':''}</p>
              <div className="episode-actions">{take.tracks.map(track=>{
                const source=mediaUrl(endpoint+'/'+episode.id+'/takes/'+take.id+'/tracks/'+track.id);
                return <div key={track.id}>{take.complete?<button className="button small" type="button" onClick={()=>setListening(value=>value===track.id?null:track.id)}>
                  {listening===track.id?'Close preview':'Preview '+tracks[track.kind].toLowerCase()}</button>:<span>{tracks[track.kind]} · {bytes(track.bytes)}</span>}
                  {listening===track.id&&<div>
                    {track.kind==='audio'?<audio src={source} controls preload="metadata"/>:<video src={source} controls preload="metadata" playsInline/>}
                    {revoiceUploads[track.id]?<a className="button small" href={appUrl('live','/revoice/')+'?upload='+encodeURIComponent(revoiceUploads[track.id])}>
                      Open in Revoice <ArrowUpRight size={14}/></a>:track.bytes>1024**3?<small>Choose a track under 1 GB for Revoice.</small>:
                      <button className="button small" type="button" disabled={Boolean(busy)} onClick={()=>void prepareRevoice(take,track)}>
                        {busy==='revoice-'+track.id?'Preparing Revoice copy…':'Prepare in Revoice'}</button>}
                  </div>}</div>;
              })}</div>
            </div>
            {take.complete&&<div className="episode-actions">
              <button className="button" type="button" aria-pressed={take.approved} disabled={Boolean(busy)||episode.preparing}
                onClick={()=>void selectTake(take,!take.approved)}>{take.approved?'Remove from selection':'Use take'}</button>
              <button className="text-button" type="button" disabled={episode.preparing}
                onClick={()=>setPlacement(placement?.id===take.id?null:{id:take.id,value:time(take.position??take.offset)})}>Set start time</button>
              {placement?.id===take.id&&<label>Episode time<input value={placement.value} placeholder={example}
                onChange={event=>setPlacement({id:take.id,value:event.target.value})} onKeyDown={event=>{
                  if(event.key==='Enter'){event.preventDefault();void selectTake(take,take.approved,placement.value);}
                }}/><button type="button" className="button small" onClick={()=>void selectTake(take,take.approved,placement.value)}>Save start</button></label>}
            </div>}
          </li>)}</ul>
          {episode.prepare_error&&<p role="alert">{episode.prepare_error}</p>}
          <div className="episode-actions">
            <button className="button primary" disabled={!canPrepare||Boolean(busy)||episode.preparing} type="button"
              onClick={()=>void makeStudio()}>{episode.preparing?'Preparing Studio tracks…':episode.studio?'Prepare new version':'Prepare Studio edit'}</button>
            {episode.preparing&&<button className="button" type="button" onClick={()=>void act('cancel','/'+episode.id+'/studio/cancel')}>Stop preparation</button>}
            {episode.studio&&<a className="button" href={appUrl('studio','/editor/')+'?tool=video&recording='+encodeURIComponent(episode.studio.id)}>
              <ArrowUpRight size={15}/>Open {episode.preparing||episode.studio.stale?'previous ':''}Studio edit</a>}
          </div>
        </section>
      </div>}
    </div>}
  </details>;
}
