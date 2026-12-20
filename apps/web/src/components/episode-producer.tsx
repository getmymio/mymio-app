'use client';

import {useEffect,useState} from 'react';
import {Check,Copy,Eye,Link2,PanelsTopLeft,RadioTower,Trash2} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {pollWhileVisible} from '@/lib/visible-polling';
import type {CuePlan} from './cue-cards-model';
import './producer-tools.css';

export const episodeProducerPath='/api/production/episode-producer';
const headers={'X-Mymio-Production-Tools':'1'};
const errorText=(error:unknown)=>error instanceof Error?error.message:'The backstage desk could not finish that request.';
const mediaActions={play:'Play clip',show:'Show slide or graphic',hide:'Hide slide or graphic'} as const;
type MediaKind=keyof typeof mediaActions;
type LinkRow={id:string;name:string;scope:'read'|'operate';expires:number;connected:boolean;joined:boolean;url:string|null};
type Guest={id:string;name:string;scripts:Record<string,string>;shared:boolean;general_script:boolean};
type Media={id:string;label:string;scene:string;source:string;kind:MediaKind};
type Desk={plan:string;cue:string;active:boolean;running_with_scenes:boolean;guests:Guest[];tunnel:string;public_address:string|null;
  connection_note:string|null;guest_port:number;links:LinkRow[];media:Media[];requests:{id:string;item:string;producer:string}[];
  program:string|null;scenes:string[]};

export function BackstageProducer({plan,locked,running}:{plan:CuePlan;locked:boolean;running:boolean}){
  useProducerAnchor('backstage-producer');
  const id=plan.id??'';
  const path=`${episodeProducerPath}/plan/${encodeURIComponent(id)}`;
  const [open,setOpen]=useState(false),[desk,setDesk]=useState<Desk|null>(null);
  const [busy,setBusy]=useState(''),[failure,setFailure]=useState(''),[notice,setNotice]=useState('');
  const [name,setName]=useState(''),[scope,setScope]=useState<'read'|'operate'>('read'),[hours,setHours]=useState('4');
  const [address,setAddress]=useState('');
  const [guest,setGuest]=useState(''),[script,setScript]=useState(''),[general,setGeneral]=useState(false),[scriptCue,setScriptCue]=useState('');
  const [label,setLabel]=useState(''),[scene,setScene]=useState(''),[source,setSource]=useState('');
  const [kind,setKind]=useState<MediaKind>('play'),[choices,setChoices]=useState<string[]>([]);
  const person=desk?.guests.find(row=>row.id===guest);
  const activeScript=plan.cues.some(cue=>cue.id===scriptCue)?scriptCue:plan.cues[0]?.id??'';
  const savedScript=person?.scripts[activeScript]??'';

  useEffect(()=>{
    if(!id||!open&&!running)return;
    const ctl=new AbortController();
    const stop=pollWhileVisible(()=>void streamControlApi<Desk>(path,{signal:ctl.signal}).then(setDesk)
      .catch(error=>{if(!ctl.signal.aborted)setFailure(errorText(error));}),2300);
    return()=>{ctl.abort();stop();};
  },[id,open,path,running]);
  useEffect(()=>{setScript(savedScript);},[guest,activeScript,savedScript]);
  useEffect(()=>{setGeneral(person?.general_script===true);},[guest,person?.general_script]);
  useEffect(()=>{
    if(!scene){setChoices([]);return;}
    const ctl=new AbortController();
    setChoices([]);
    void streamControlApi<{items:string[];media:string[]}>(`/api/cue-cards/show-options?scene=${encodeURIComponent(scene)}`,{signal:ctl.signal})
      .then(row=>setChoices(kind==='play'?row.media:row.items)).catch(error=>{if(!ctl.signal.aborted)setFailure(errorText(error));});
    return()=>ctl.abort();
  },[scene,kind]);

  async function action(title:string,prefix:string,method='POST',body?:object){
    if(busy||locked)return false;
    setBusy(title);setFailure('');setNotice('');
    try{
      const data=await streamControlApi<Desk|{revoked:boolean}>(episodeProducerPath+prefix,{method,headers,body:body?JSON.stringify(body):undefined});
      if('plan' in data)setDesk(data);
      else setDesk(await streamControlApi<Desk>(path));
      setNotice(title+'.');
      return true;
    }catch(error){setFailure(errorText(error));return false;}
    finally{setBusy('');}
  }
  async function copy(url:string){
    try{await navigator.clipboard.writeText(url);setNotice('Invitation copied.');}
    catch{setNotice('Select the invitation URL and copy it.');}
  }

  return <details id="backstage-producer" className="panel producer-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><RadioTower size={17}/>Backstage producer {desk?.requests.length? <span>{desk.requests.length} media {desk.requests.length===1?'request':'requests'}</span>:null}</summary>
    {open&&<div className="producer-tool-content">
      <p>Invite someone to follow your private rundown, check guests and stage media requests. Live media takes stay on this computer.</p>
      {failure&&<p role="alert" className="workspace-feedback is-error">{failure}</p>}
      {notice&&<p role="status">{notice}</p>}
      {desk&&<>
        <section className="producer-subsection">
          <h3>Producer access</h3>
          <div className="producer-controls">
            {desk.public_address?<span>Remote connection ready</span>:<button type="button" className="button small" disabled={locked||!!busy||desk.tunnel==='starting'}
              onClick={()=>void action('Remote connection requested','/connection')}>{desk.tunnel==='starting'?'Starting remote connection…':'Set up remote connection'}</button>}
            {desk.connection_note&&<span role="status">{desk.connection_note}</span>}
          </div>
          <details><summary>Use your own HTTPS tunnel</summary><p>Forward it to this computer’s Guest Room listener at port {desk.guest_port}.</p>
            <form className="producer-controls" onSubmit={event=>{event.preventDefault();void action('Connection saved','/connection','PUT',{public_address:address.trim()||null});}}>
              <label>Public HTTPS address<input type="url" value={address} placeholder={desk.public_address??'https://'} onChange={event=>setAddress(event.target.value)}/></label>
              <button className="button small" disabled={locked||!!busy}>Apply address</button>
            </form></details>
          <form className="producer-controls" onSubmit={event=>{event.preventDefault();void action('Producer invitation created','/invites','POST',{plan:id,name:name.trim(),scope,hours:Number(hours)})
            .then(ok=>{if(ok)setName('');});}}>
            <label>Producer’s name<input value={name} maxLength={70} required onChange={event=>setName(event.target.value)}/></label>
            <label>Access<select aria-label="Access" value={scope} onChange={event=>setScope(event.target.value as typeof scope)}>
              <option value="read">View only</option><option value="operate">Advance cues and stage media</option></select></label>
            <label>Expires in<select aria-label="Expires in" value={hours} onChange={event=>setHours(event.target.value)}><option value="1">1 hour</option><option value="4">4 hours</option><option value="8">8 hours</option></select></label>
            <button className="button primary" disabled={locked||!!busy||!name.trim()}><Link2 size={16}/>Create invitation</button>
          </form>
          {desk.links.map(link=><div className="producer-subsection" key={link.id}>
            <p><strong>{link.name}</strong> · {link.connected?'Connected':link.joined?'Away':'Waiting'} · {link.scope==='read'?'View only':'Cue controls'} · Expires at {new Date(link.expires*1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</p>
            <div className="producer-controls">
              {link.url&&<><label>Invitation for {link.name}<input readOnly value={link.url} onFocus={event=>event.currentTarget.select()}/></label>
                <button type="button" className="button small" onClick={()=>void copy(link.url!)}><Copy size={15}/>Copy invitation</button></>}
              <button type="button" className="button small" disabled={locked||!!busy} onClick={()=>void action('Invitation revoked',`/invites/${link.id}`,'DELETE')}>Revoke access</button>
            </div>
          </div>)}
          {!desk.public_address&&desk.links.length>0&&<p>Loopback invitation links open on this computer. Set up the remote connection to share them off this computer.</p>}
          {desk.running_with_scenes&&<p>Remote cue movement is paused while automatic OBS scene switching is enabled.</p>}
        </section>
        <details className="producer-subsection"><summary><Eye size={16}/>Share guest scripts</summary>
          <p>Share a script with individual guests. Each guest can open their private teleprompter above the call.</p>
          <label>Guest<select aria-label="Guest" value={person?.id??''} onChange={event=>{setGuest(event.target.value);if(!scriptCue&&desk.cue)setScriptCue(desk.cue);}}><option value="">Choose a guest</option>
            {desk.guests.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
          {!desk.guests.length&&<p>Invite a guest in Greenroom first.</p>}
          {person&&<>
            <label>Cue<select aria-label="Cue" value={activeScript} onChange={event=>setScriptCue(event.target.value)}>
              {plan.cues.filter(cue=>cue.id).map(cue=><option key={cue.id} value={cue.id}>{cue.title}</option>)}</select></label>
            <label>{person.name}’s lines for {plan.cues.find(cue=>cue.id===activeScript)?.title??'this cue'}
              <textarea value={script} rows={4} maxLength={5000} onChange={event=>setScript(event.target.value)}/></label>
            <div className="producer-controls"><button type="button" className="button small" disabled={locked||!!busy||script===savedScript}
              onClick={()=>void action('Guest script saved','/script','PUT',{plan:id,cue:activeScript,guest:person.id,text:script})}><Check size={15}/>Save guest script</button>
              <label className="producer-checkbox"><input type="checkbox" checked={general} onChange={event=>setGeneral(event.target.checked)}/>Share main script where this guest has no lines</label>
              <button type="button" className="button small" disabled={locked||!!busy||person.shared&&person.general_script===general}
                onClick={()=>void action('Guest teleprompter shared','/sharing','PUT',{plan:id,guest:person.id,share:true,general_script:general})}>{person.shared?'Update sharing':'Share teleprompter'}</button>
              {person.shared&&<button type="button" className="button small" disabled={locked||!!busy}
                onClick={()=>void action('Guest teleprompter hidden','/sharing','PUT',{plan:id,guest:person.id,share:false})}>Stop sharing</button>}</div>
          </>}
        </details>
        <details className="producer-subsection" open={desk.requests.length>0?true:undefined}><summary><PanelsTopLeft size={16}/>Media board {desk.requests.length>0&&`· ${desk.requests.length} staged`}</summary>
          <p>Save reusable actions for OBS media, slides and graphics. Cue producers can stage them for you.</p>
          {desk.media.map(item=>{
            const staged=desk.requests.find(row=>row.item===item.id);
            return <div className="producer-controls" key={item.id}>
              <span><strong>{item.label}</strong> · {item.scene}{staged?` · Staged by ${staged.producer}`:''}</span>
              <button type="button" className={staged?'button primary':'button small'} disabled={locked||!!busy||!desk.active||desk.program!==item.scene}
                onClick={()=>void action('OBS cue confirmed',`/plan/${id}/media/${item.id}/take`)}>{mediaActions[item.kind]}</button>
              {staged&&<button type="button" className="button small" disabled={locked||!!busy} onClick={()=>void action('Media request dismissed',`/requests/${staged.id}`,'DELETE')}>Dismiss request</button>}
              <button type="button" className="button small" disabled={locked||!!busy} aria-label={`Remove ${item.label}`} onClick={()=>void action('Media cue removed',`/plan/${id}/media/${item.id}`,'DELETE')}><Trash2 size={15}/></button>
            </div>;
          })}
          {desk.scenes.length>0?<form className="producer-controls" onSubmit={event=>{event.preventDefault();void action('Media cue added','/media','POST',{plan:id,label:label.trim(),scene,source,kind})
            .then(ok=>{if(ok)setLabel('');});}}>
            <label>Label<input value={label} maxLength={70} required onChange={event=>setLabel(event.target.value)}/></label>
            <label>Action<select aria-label="Action" value={kind} onChange={event=>{setKind(event.target.value as MediaKind);setSource('');}}>
              {Object.entries(mediaActions).map(([key,title])=><option value={key} key={key}>{title}</option>)}</select></label>
            <label>Scene<select aria-label="Scene" value={scene} onChange={event=>{setScene(event.target.value);setSource('');}}><option value="">Choose scene</option>
              {desk.scenes.map(row=><option key={row}>{row}</option>)}</select></label>
            <label>Source<select aria-label="Source" value={source} onChange={event=>setSource(event.target.value)} disabled={!choices.length}><option value="">Choose source</option>
              {choices.map(row=><option key={row}>{row}</option>)}</select></label>
            <button className="button small" disabled={locked||!!busy||!label.trim()||!source}>Add media cue</button>
          </form>:<p>Connect OBS to add slides and media cues.</p>}
        </details>
      </>}
    </div>}
  </details>;
}
