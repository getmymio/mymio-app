'use client';

import {useEffect,useState} from 'react';
import {Camera,History} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {streamControlApi} from '@/lib/stream-control-api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {pollWhileVisible} from '@/lib/visible-polling';
import './producer-tools.css';

const src='/api/production/source-records';
const snapshots='/api/production/snapshots';
const headers={'X-Mymio-Production-Tools':'1'};
const studio=(id:string)=>'/studio/editor/?tool=video&recording='+encodeURIComponent(id);
const text=(value:unknown)=>value instanceof Error?value.message:'Mymio could not finish that request.';
const when=(value:string|number)=>new Date(typeof value==='number'?value*1000:value).toLocaleString();
type Take={id:string;name:string;file:string;duration:number;offset_seconds_estimated:number|null};
type Show={id:string;start:number;end:number;program:string|null;imports:Record<string,Take>;takes:{name:string}[];warnings?:string[];independent?:boolean};
type CaptureMode='program'|'manual';
type CaptureProfile={name:string;sources:string[];track:number;mode:CaptureMode};
type Recordings={available:boolean|null;collection:string|null;choices:{id:string;name:string;kind:'scene'|'source'}[];armed:string[];
  recording:boolean;shows:Show[];free_bytes:number;message?:string;track?:number;mode?:CaptureMode;profiles?:CaptureProfile[];
  mixed?:boolean;manual?:{collection:string;phase:string;start:number;names:string[]}|null};

function request<T>(path:string,method:string,data?:object){
  return streamControlApi<T>(path,{method,headers,body:data?JSON.stringify(data):undefined});
}

export function CleanRecordings(){
  useProducerAnchor('clean-source-recordings');
  const [open,setOpen]=useState(false),[state,setState]=useState<Recordings|null>(null);
  const [selected,select]=useState<string[]>([]),[busy,setBusy]=useState(''),[error,setError]=useState('');
  const [track,setTrack]=useState(0),[mode,setMode]=useState<CaptureMode>('program');
  const [profileName,setProfileName]=useState(''),[profileChoice,setProfileChoice]=useState('');
  const [notes,setNotes]=useState<Record<string,string[]>>({});
  const blocked=Boolean(state?.recording||state?.manual||busy);
  const missing=selected.filter(id=>!state?.choices.some(choice=>choice.id===id));
  const changed=Boolean(state?.mixed)||selected.length!==state?.armed.length||selected.some(id=>!state?.armed.includes(id))||
    Boolean(selected.length)&&(track!==(state?.track??0)||mode!==(state?.mode??'program'));
  async function refresh(discover=false){
    try{
      const data=await streamControlApi<Recordings>(src+(discover?'?discover=true':''));
      if(discover){setState(data);select(data.armed);setTrack(data.track??0);setMode(data.mode??'program');setProfileChoice('');}
      else setState(current=>current?{...current,shows:data.shows,recording:data.recording,manual:data.manual,free_bytes:data.free_bytes}:data);
    }catch(reason){setError(text(reason));}
  }
  useEffect(()=>{
    if(!open)return;
    void refresh(true);
    return pollWhileVisible(()=>void refresh(),7000,{immediate:false});
  },[open]);

  async function arm(){
    if(!state?.collection||busy)return;
    setBusy('arm');setError('');
    try{
      const data=await request<Recordings>(src,'PUT',{collection:state.collection,sources:selected,track,mode});
      setState(data);select(data.armed);setTrack(data.track??0);setMode(data.mode??'program');
    }
    catch(reason){setError(text(reason));}
    finally{setBusy('');}
  }
  function chooseProfile(name:string){
    setProfileChoice(name);
    const saved=state?.profiles?.find(profile=>profile.name===name);
    if(saved){
      select(saved.sources);setTrack(saved.track);setMode(saved.mode);setProfileName(saved.name);
    }else setProfileName('');
  }
  async function changeProfile(remove=false){
    if(!state?.collection||busy)return;
    const name=(remove?profileChoice:profileName).trim();
    if(!name)return;
    setBusy('profile');setError('');
    try{
      const profiles=await request<CaptureProfile[]>(src+'/profiles',remove?'DELETE':'PUT',{collection:state.collection,
        name,sources:remove?[]:selected,track,mode});
      setState(previous=>previous?{...previous,profiles}:previous);
      setProfileChoice(remove?'':name);setProfileName(remove?'':name);
    }catch(reason){setError(text(reason));}
    finally{setBusy('');}
  }
  async function independent(stop=false){
    if(!state?.collection||busy)return;
    setBusy(stop?'stop':'start');setError('');
    try{setState(await request<Recordings>(src+'/independent/'+(stop?'stop':'start'),'POST',{collection:state.collection}));}
    catch(reason){setError(text(reason));await refresh();}
    finally{setBusy('');}
  }
  async function prepare(id:string){
    setBusy(id);setError('');
    try{
      const show=await request<Show>(src+'/'+id+'/import','POST');
      setNotes(current=>({...current,[id]:show.warnings??[]}));
      setState(current=>current?{...current,shows:current.shows.map(row=>row.id===id?show:row)}:current);
    }catch(reason){setError(text(reason));}
    finally{setBusy('');}
  }

  return <details id="clean-source-recordings" className="panel producer-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Camera size={17}/>Scene and source recordings</summary>
    {open&&<div className="producer-tool-content">
      <p>Record a clean scene, camera, or gameplay feed as a separate local file. Save favorite capture setups as profiles.</p>
      {error&&<p role="alert" className="workspace-feedback is-error">{error}</p>}
      {state?.message&&<p>{state.message}</p>}
      {state?.available===false&&<p>Install <a href="https://obsproject.com/forum/resources/source-record.1285/" target="_blank" rel="noreferrer">Source Record for OBS</a>, then restart OBS and refresh.</p>}
      {state&&<p role="status">{state.manual?`Separate recording ${state.manual.phase==='unconfirmed'?'needs a check':'requested'} · ${state.manual.names.join(', ')}`:state.recording?'OBS program recording in progress':`${state.armed.length} captures armed`} · {(state.free_bytes/1024**3).toFixed(1)} GB free</p>}
      <div className="producer-controls"><button type="button" className="button small" disabled={Boolean(busy)}
        onClick={()=>{setError('');void refresh(true);}}>Refresh OBS sources</button></div>
      {state?.available&&<section className="producer-subsection">
        <h3>Record separately</h3><p>Choose up to three scenes or sources. Use a short test to check audio, disk space, and encoder load.</p>
        {state.mixed&&<p role="status">The last change only applied to some sources. Apply the selection again to match their settings.</p>}
        {!state.choices.length&&<p>Add a camera, game capture, or display capture in OBS to get started.</p>}
        <div className="producer-controls">{state.choices.map(item=><label className="producer-checkbox" key={item.id}>
          <input type="checkbox" checked={selected.includes(item.id)} disabled={blocked||selected.length>=3&&!selected.includes(item.id)}
            onChange={event=>select(list=>event.target.checked?[...list,item.id]:list.filter(id=>id!==item.id))}/>{item.name}{item.kind==='scene'?' (scene)':''}</label>)}</div>
        {missing.length>0&&<div className="producer-controls"><p role="status">This profile includes a scene or source that OBS no longer lists.</p>
          <button type="button" className="button small" disabled={blocked} onClick={()=>select(selected.filter(id=>!missing.includes(id)))}>Remove missing captures</button></div>}
        <div className="producer-controls">
          <label>When to record<select disabled={blocked} value={mode} onChange={event=>setMode(event.target.value==='manual'?'manual':'program')}>
            <option value="program">With OBS program recording</option><option value="manual">Start and stop separately</option>
          </select></label>
          <label>Audio for separate files<select disabled={blocked} value={track} onChange={event=>setTrack(Number(event.target.value))}>
            <option value={0}>Scene or source audio</option>{[1,2,3,4,5,6].map(number=><option key={number} value={number}>OBS mix track {number}</option>)}
          </select></label>
        </div>
        <button className="button primary" disabled={blocked||!changed||missing.length>0}
          type="button" onClick={()=>void arm()}>{busy==='arm'?'Saving…':'Apply capture selection'}</button>
        {(state.manual||state.mode==='manual'&&state.armed.length>0)&&<div className="producer-controls">
          <p>Independent takes use the Source Record plug-in. Finish the take here when you’re done.</p>
          {state.manual?<button type="button" className="button" disabled={Boolean(busy)||state.manual.collection!==state.collection}
            onClick={()=>void independent(true)}>{busy==='stop'?'Finishing…':'Finish separate recording'}</button>:
            <button type="button" className="button" disabled={Boolean(busy)||changed} onClick={()=>void independent()}>{busy==='start'?'Starting…':'Start separate recording'}</button>}
        </div>}
        <details><summary>Recording profiles</summary>
          <div className="producer-controls">
            <label>Saved profile<select disabled={blocked} value={profileChoice} onChange={event=>chooseProfile(event.target.value)}>
              <option value="">Choose a profile</option>{(state.profiles??[]).map(profile=><option key={profile.name}>{profile.name}</option>)}
            </select></label>
            <label>Profile name<input value={profileName} maxLength={64} disabled={blocked} onChange={event=>setProfileName(event.target.value)}/></label>
            <button type="button" className="button small" disabled={blocked||!profileName.trim()||!selected.length||missing.length>0}
              onClick={()=>void changeProfile()}>Save profile</button>
            {profileChoice&&<button type="button" className="button small" disabled={blocked} onClick={()=>void changeProfile(true)}>Remove profile</button>}
          </div>
        </details>
      </section>}
      {state?.shows.slice().reverse().map(show=><section key={show.id} className="producer-subsection">
        <h3>{show.independent?'Separate recording':'OBS recording'} · {when(show.start)}</h3>
        <p>{show.takes.map(take=>take.name).join(' · ')}</p>
        <div className="producer-controls">
          {show.program?<a className="button small" href={studio(show.program)}>Open program in Studio</a>:
            !show.independent&&<a className="button small" href="/studio/editor/?tool=sources">Find the OBS program in Studio</a>}
          <button className="button small" type="button" disabled={Boolean(busy)} onClick={()=>void prepare(show.id)}>{busy===show.id?'Importing…':'Import finished angles'}</button>
          {!!Object.keys(show.imports).length&&<a className="button small" download="recording-alignment.json" href={mediaUrl(src+'/'+show.id+'/alignment')}>Download alignment</a>}
        </div>
        {Object.values(show.imports).map(take=><p key={take.id}><a href={studio(take.id)}>{take.name} · Open in Studio</a>
          {take.offset_seconds_estimated!==null?` · Starts around ${take.offset_seconds_estimated} s`:' · Align by picture or audio'}</p>)}
        {(notes[show.id]??[]).map(note=><p role="status" key={note}>{note}</p>)}
      </section>)}
    </div>}
  </details>;
}

type Shot={id:string;name:string;time:string;scene:string;scope:string[]};
type Setting={enabled?:boolean;muted?:boolean;volume?:number};
type Comparison={compare_token:string;can_restore:boolean;changes:{kind:'items'|'audio';name:string;state:string;before:Setting|null;after:Setting|null}[]};

function label(item:Setting|null){
  if(!item)return 'Unavailable';
  if(typeof item.enabled==='boolean')return item.enabled?'Visible':'Hidden';
  const gain=item.volume===0?'silent':`${(20*Math.log10(item.volume??1)).toFixed(1)} dB`;
  return item.muted?'Muted · '+gain:gain;
}

export function ShowSnapshots(){
  useProducerAnchor('show-snapshots');
  const [open,setOpen]=useState(false),[items,setItems]=useState<Shot[]>([]),[name,setName]=useState('');
  const [selected,select]=useState(''),[diff,setDiff]=useState<Comparison|null>(null);
  const [busy,setBusy]=useState(''),[feedback,setFeedback]=useState(''),[error,setError]=useState('');
  const [pendingDelete,setPendingDelete]=useState('');
  useEffect(()=>{
    if(!open)return;
    const ctrl=new AbortController();
    void streamControlApi<Shot[]>(snapshots,{signal:ctrl.signal}).then(setItems)
      .catch(reason=>{if(!ctrl.signal.aborted)setError(text(reason));});
    return()=>ctrl.abort();
  },[open]);
  async function change(action:'save'|'compare'|'restore'|'delete',id=selected){
    setBusy(action);setError('');setFeedback('');
    try{
      if(action==='save'){
        const row=await request<Shot>(snapshots,'POST',{name:name.trim()});
        setItems(previous=>[...previous,row]);select(row.id);setName('');setDiff(null);setFeedback('Snapshot saved.');
      }else if(action==='compare'){
        setDiff(await streamControlApi<Comparison>(snapshots+'/'+id+'/compare'));
      }else if(action==='restore'&&diff){
        const result=await request<{results:{name:string;state:string}[]}>(snapshots+'/'+id+'/restore','POST',{compare_token:diff.compare_token});
        const success=result.results.filter(change=>change.state==='restored');
        setFeedback(`${success.length} settings restored.${result.results.length>success.length?' Check the unavailable settings in OBS.':''}`);setDiff(null);
      }else if(action==='delete'){
        await request(snapshots+'/'+id,'DELETE');
        setItems(previous=>previous.filter(row=>row.id!==id));setPendingDelete('');select('');setDiff(null);
      }
    }catch(reason){setError(text(reason));}
    finally{setBusy('');}
  }
  return <details id="show-snapshots" className="panel producer-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><History size={17}/>Show snapshots</summary>
    {open&&<div className="producer-tool-content">
      <p>Save source visibility and audio levels as a checkpoint. Compare changes before restoring while off air.</p>
      {error&&<p role="alert" className="workspace-feedback is-error">{error}</p>}
      {feedback&&<p role="status">{feedback}</p>}
      <form className="producer-controls" onSubmit={event=>{event.preventDefault();void change('save');}}>
        <label>Snapshot name<input value={name} maxLength={80} required onChange={event=>setName(event.target.value)} placeholder="e.g. Ready for the interview"/></label>
        <button className="button" disabled={!name.trim()||Boolean(busy)}>Save current setup</button>
      </form>
      {items.length>0&&<div className="producer-controls"><label>Saved snapshot<select value={selected} onChange={event=>{
        select(event.target.value);setDiff(null);setPendingDelete('');
      }}><option value="">Choose a snapshot</option>{items.slice().reverse().map(row=><option key={row.id} value={row.id}>{row.name} · {row.scene} · {when(row.time)}</option>)}</select></label>
        <button type="button" className="button" disabled={!selected||Boolean(busy)} onClick={()=>void change('compare')}>Compare with OBS</button>
        <button type="button" className="text-button" disabled={!selected||Boolean(busy)} onClick={()=>setPendingDelete(selected)}>Remove snapshot</button></div>}
      {pendingDelete&&<div className="producer-controls"><span>Remove this saved snapshot?</span><button className="button" type="button" onClick={()=>setPendingDelete('')}>Keep</button>
        <button className="button" type="button" disabled={Boolean(busy)} onClick={()=>void change('delete',pendingDelete)}>Remove</button></div>}
      {diff&&<section className="producer-subsection"><h3>Changes to restore</h3>
        {diff.changes.length?<ul>{diff.changes.map((row,index)=><li key={row.name+index}><strong>{row.name}</strong> · {row.state==='missing'?'Source unavailable':label(row.before)+' → '+label(row.after)}</li>)}</ul>:<p>OBS matches this snapshot.</p>}
        {!diff.can_restore&&<p>Restore is available off air, with recording stopped and Privacy Shield off.</p>}
        {diff.changes.some(row=>row.state==='change')&&<button type="button" className="button primary" disabled={!diff.can_restore||Boolean(busy)}
          onClick={()=>void change('restore')}>Restore listed settings</button>}
      </section>}
    </div>}
  </details>;
}
