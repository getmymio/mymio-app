'use client';
import {useEffect,useRef,useState} from 'react';
import {Brain} from 'lucide-react';
import {streamControlApi as api} from '@/lib/stream-control-api';
import {donationProviderNames} from '@/lib/streamer-format';
import {ChannelKnowledge} from './channel-knowledge';
import {ChatDialog} from './chat-dialog';
import {useHeart} from './workspace';
import './stream-intelligence.css';

type Context={settings:{enabled:boolean;game:string;topic:string;notes:string;include_recent:boolean;recent_limit:number};revision:number;recent_messages:{id:string;speaker:string;text:string}[]};
type Viewer={id:string;provider:string;match:'name'|'account';identity:string;display_name:string;nickname:string;notes:string;language:string|null;enabled:boolean;revision:number;visits:number;last_seen:string|null};
type Memory={settings:{enabled:boolean;auto_remember:boolean};revision:number;viewers:Viewer[];limit:number;forgotten_count:number};
type Edit=Pick<Viewer,'nickname'|'notes'|'language'|'enabled'>;
type Background={stream?:{game?:string;topic?:string;notes?:string};viewer?:{display_name?:string;nickname?:string;notes?:string;recognition?:string};recent_messages?:{id:string;speaker:string;text:string}[]};
const languages=[['en','English'],['pl','Polski'],['sv','Svenska'],['fr','Français'],['it','Italiano'],['es','Español'],['de','Deutsch']];
const base='/api/streamer/intelligence';
const message=(reason:unknown)=>reason instanceof Error?reason.message:'Your changes could not be saved. Your draft is kept.';
const tabs=[['context','Stream context'],['viewers','Viewer memory'],['knowledge','Channel knowledge']] as const;
type BackgroundTab=(typeof tabs)[number][0];

export function StreamIntelligence({replyLanguage}:{replyLanguage?:string}){
  const {health,notify}=useHeart();
  const [open,setOpen]=useState(false),[tab,setTab]=useState<BackgroundTab>('context'),[context,setContext]=useState<Context|null>(null),[memory,setMemory]=useState<Memory|null>(null);
  const [reload,setReload]=useState(0);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[preview,setPreview]=useState<Background|null>(null),[selected,setSelected]=useState(''),[edit,setEdit]=useState<Edit|null>(null),[query,setQuery]=useState('');
  const [editRevision,setEditRevision]=useState(0);
  const [newName,setNewName]=useState(''),[provider,setProvider]=useState('streamelements'),[confirm,setConfirm]=useState('');
  const pending=useRef(false),alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  useEffect(()=>{
    if(!open||tab==='knowledge'||context&&memory)return;const controller=new AbortController();setError('');
    Promise.all([api<Context>(`${base}/context`,{signal:controller.signal}),api<Memory>(`${base}/viewers`,{signal:controller.signal})]).then(([c,m])=>{if(!controller.signal.aborted){setContext(c);setMemory(m);setSelected('');setEdit(null);setPreview(null);}}).catch(reason=>{if(!controller.signal.aborted)setError(message(reason));});
    return()=>controller.abort();
  },[open,reload,tab]);
  async function run(operation:()=>Promise<void>){
    if(pending.current)return;pending.current=true;setBusy(true);setError('');
    try{await operation();}catch(reason){if(alive.current)setError(message(reason));}finally{pending.current=false;if(alive.current)setBusy(false);}
  }
  const viewer=memory?.viewers.find(row=>row.id===selected);
  function selectTab(next:BackgroundTab){setTab(next);setConfirm('');}
  function select(row:Viewer){setEditRevision(row.revision);setQuery('');setSelected(row.id);setEdit({nickname:row.nickname,notes:row.notes,language:row.language,enabled:row.enabled});setPreview(null);setConfirm('');}
  const filtered=memory?.viewers.filter(row=>`${row.display_name} ${row.nickname} ${row.provider}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))??[];
  return <>
    <button className="button" disabled={!health} onClick={()=>setOpen(true)}><Brain size={15}/>Stream context & viewer memory</button>
    <ChatDialog id="stream-intelligence" open={open} title="Stream context & viewer memory" description="Give replies local background about your stream, your viewers or your channel." onClose={()=>{if(!busy){setOpen(false);setConfirm('');}}}>
      <div className="stream-context-actions" role="tablist" aria-label="Reply background" onKeyDown={event=>{
        if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
        event.preventDefault();
        const current=tabs.findIndex(([id])=>id===tab);
        const index=event.key==='Home'?0:event.key==='End'?tabs.length-1:(current+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;
        const next=tabs[index][0];
        selectTab(next);
        event.currentTarget.querySelector<HTMLButtonElement>(`#background-tab-${next}`)?.focus();
      }}>
        {tabs.map(([id,label])=><button key={id} type="button" role="tab" id={`background-tab-${id}`} aria-controls={`background-panel-${id}`} tabIndex={tab===id?0:-1} aria-selected={tab===id} className="button" onClick={()=>selectTab(id)}>{label}</button>)}
      </div>
      {open&&tab!=='knowledge'&&<>
      {error&&<p role="alert" className="field-error">{error}</p>}{busy&&<p role="status">Updating this dialog...</p>}
      {(!context||!memory)&&!error&&<p role="status">Loading saved background…</p>}
      {context&&memory&&<fieldset className="stream-context-form" disabled={busy} aria-busy={busy}><div hidden={tab!=='context'} role="tabpanel" id="background-panel-context" aria-labelledby="background-tab-context" className="stream-context-editor">
        <label className="check-label"><input type="checkbox" checked={context.settings.enabled} onChange={event=>setContext({...context,settings:{...context.settings,enabled:event.target.checked}})}/>Use stream context in AI replies</label>
        <label>Current game<input maxLength={120} value={context.settings.game} onChange={event=>setContext({...context,settings:{...context.settings,game:event.target.value}})} placeholder="e.g. World of Warcraft"/></label>
        <label>Current topic<input maxLength={200} value={context.settings.topic} onChange={event=>setContext({...context,settings:{...context.settings,topic:event.target.value}})} placeholder="e.g. First raid with our new guild"/></label>
        <label>Useful background<textarea maxLength={1000} value={context.settings.notes} onChange={event=>setContext({...context,settings:{...context.settings,notes:event.target.value}})} placeholder="Current challenge, house jokes or stream plans"/></label><p className="muted">The first 480 characters of background notes are used in each reply. Keep key facts first.</p>
        <label className="check-label"><input type="checkbox" checked={context.settings.include_recent} onChange={event=>setContext({...context,settings:{...context.settings,include_recent:event.target.checked}})}/>Include recent messages that reached the stream</label>
        {context.settings.include_recent&&<label>Recent messages<select value={context.settings.recent_limit} onChange={event=>setContext({...context,settings:{...context.settings,recent_limit:Number(event.target.value)}})}>{[1,2,3,4,6,8].map(count=><option key={count} value={count}>{count}</option>)}</select></label>}
        <p className="muted">Uses delivered donations and AI replies only. Tests, held messages and queued alerts are excluded. A small context budget may include fewer messages.</p>
        <div className="stream-context-actions"><button className="button primary" disabled={busy} onClick={()=>void run(async()=>{setContext(await api<Context>(`${base}/context`,{method:'PUT',body:JSON.stringify({...context.settings,expected_revision:context.revision})}));setPreview(null);notify('Stream context saved. Future replies use this background when enabled.');})}>Save stream context</button><button className="button" disabled={busy} onClick={()=>setConfirm('reset')}>Start fresh conversation</button></div>
        {confirm==='reset'&&<div role="group" aria-label="Reset conversation"><p>Forget recent conversation for future replies? Your game, topic, notes and donation history stay saved. Save any edited fields first.</p><button className="button" disabled={busy} onClick={()=>void run(async()=>{const value=await api<Context>(`${base}/context/reset`,{method:'POST'});setContext({...context,revision:value.revision,recent_messages:[]});setConfirm('');setPreview(null);notify('Recent conversation reset.');})}>Reset recent conversation</button><button className="button" onClick={()=>setConfirm('')}>Cancel reset</button></div>}
      </div>
      <div hidden={tab!=='viewers'} role="tabpanel" id="background-panel-viewers" aria-labelledby="background-tab-viewers" className="stream-context-editor">
        <label className="check-label"><input type="checkbox" checked={memory.settings.enabled} onChange={event=>setMemory({...memory,settings:{...memory.settings,enabled:event.target.checked}})}/>Use saved viewer memory in replies</label>
        <label className="check-label"><input type="checkbox" checked={memory.settings.auto_remember} onChange={event=>setMemory({...memory,settings:{...memory.settings,auto_remember:event.target.checked}})}/>Remember viewers after their real donation finishes playing</label>
        <p className="muted">Stores names and visit counts locally, up to {memory.limit} viewers. You write nicknames and notes; AI never creates or edits them. Name matches are not verified identities. Avoid storing sensitive information.</p>
        <button className="button primary" disabled={busy} onClick={()=>void run(async()=>{setMemory(await api<Memory>(`${base}/viewers/settings`,{method:'PUT',body:JSON.stringify({...memory.settings,expected_revision:memory.revision})}));setPreview(null);notify('Viewer memory settings saved.');})}>Save memory settings</button>
        <label>Find a viewer<input type="search" value={query} onChange={event=>setQuery(event.target.value)} placeholder="Name, nickname or provider"/></label>
        <label>Saved viewer<select aria-label="Saved viewer" value={selected} onChange={event=>{const row=memory.viewers.find(value=>value.id===event.target.value);if(row)select(row);else{setSelected('');setEdit(null);setPreview(null);setConfirm('');}}}><option value="">Choose a viewer ({filtered.length})</option>{filtered.map(row=><option key={row.id} value={row.id}>{row.nickname||row.display_name} · {row.provider}</option>)}</select></label>
        {!memory.viewers.length&&<p>No viewers remembered yet. Add one below, or enable automatic remembering for completed live donations.</p>}
        {viewer&&edit&&<fieldset className="stream-context-item"><legend>{viewer.display_name}</legend><p>{donationProviderNames[viewer.provider]??viewer.provider} · {viewer.match==='account'?'Provider account match':'Exact provider/name match — identity not verified'} · {viewer.visits} completed donations</p><label>Nickname<input maxLength={80} value={edit.nickname} onChange={event=>setEdit({...edit,nickname:event.target.value})}/></label><label>Jokes, preferences & reply context<textarea maxLength={1000} value={edit.notes} onChange={event=>setEdit({...edit,notes:event.target.value})}/></label><p className="muted">The first 480 characters of notes are supplied to replies. Selected reply language takes priority over this preference.</p><label>Language preference<select value={edit.language??''} onChange={event=>setEdit({...edit,language:event.target.value||null})}><option value="">No preference</option>{languages.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label><label className="check-label"><input type="checkbox" checked={edit.enabled} onChange={event=>setEdit({...edit,enabled:event.target.checked})}/>Use this viewer’s memory</label><div className="stream-context-actions"><button className="button primary" disabled={busy} onClick={()=>void run(async()=>{const value=await api<Viewer>(`${base}/viewers/${viewer.id}`,{method:'PATCH',body:JSON.stringify({...edit,expected_revision:editRevision})});setMemory({...memory,viewers:memory.viewers.map(row=>row.id===value.id?value:row)});select(value);notify('Viewer notes saved.');})}>Save viewer notes</button><button className="button" disabled={busy} onClick={()=>setConfirm('forget')}>Forget this viewer</button></div>
        {confirm==='forget'&&<div role="group" aria-label="Forget viewer"><p>Delete {viewer.display_name}’s notes and stop automatically remembering this identity? You can add it manually again later.</p><button className="button" disabled={busy} onClick={()=>void run(async()=>{await api(`${base}/viewers/${viewer.id}`,{method:'DELETE'});setMemory({...memory,viewers:memory.viewers.filter(row=>row.id!==viewer.id)});setSelected('');setEdit(null);setConfirm('');setPreview(null);notify('Viewer forgotten.');})}>Confirm forget viewer</button><button className="button" onClick={()=>setConfirm('')}>Keep viewer</button></div>}</fieldset>}
        <details><summary>Add a viewer manually</summary><div className="stream-context-fields"><label>Donation provider<select value={provider} onChange={event=>setProvider(event.target.value)}>{Object.entries(donationProviderNames).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label><label>Exact viewer name<input maxLength={80} value={newName} onChange={event=>setNewName(event.target.value)}/></label><button className="button" disabled={busy||!newName.trim()} onClick={()=>void run(async()=>{const value=await api<Viewer>(`${base}/viewers`,{method:'POST',body:JSON.stringify({provider,match:'name',identity:newName,display_name:newName.trim()})});setMemory({...memory,viewers:[...memory.viewers,value]});select(value);setNewName('');notify('Viewer added. Add notes, then save.');})}>Add viewer</button></div></details>
        <details><summary>Delete all viewer memory</summary><p>This deletes every nickname and note and turns viewer memory off. Donation history stays saved.</p><button className="button" disabled={busy} onClick={()=>setConfirm('clear')}>Delete all viewer memory…</button>{confirm==='clear'&&<div role="group" aria-label="Delete all memory"><p>Delete all {memory.viewers.length} saved viewers? This cannot be undone.</p><button className="button" disabled={busy} onClick={()=>void run(async()=>{setMemory(await api<Memory>(`${base}/viewers/clear`,{method:'POST',body:JSON.stringify({turn_off:true})}));setSelected('');setEdit(null);setConfirm('');setPreview(null);notify('All viewer memory deleted and turned off.');})}>Confirm delete all memory</button><button className="button" onClick={()=>setConfirm('')}>Keep memory</button></div>}</details>
      </div>
      <hr/><div className="stream-context-actions"><button className="button" disabled={busy} onClick={()=>setConfirm('reload')}>Reload saved background</button></div>{confirm==='reload'&&<div role="group" aria-label="Reload background"><p>Replace your unsaved background and viewer note edits with the saved version?</p><button className="button" disabled={busy} onClick={()=>{setContext(null);setMemory(null);setReload(value=>value+1);setConfirm('');}}>Reload saved version</button><button className="button" onClick={()=>setConfirm('')}>Keep my edits</button></div>}<p className="muted">Closing keeps edits in this dialog until you leave Chat persona. Save before switching sections.</p><button className="button" disabled={busy} onClick={()=>void run(async()=>{const value=await api<{background:Background}>(`${base}/preview${selected?`?viewer_id=${encodeURIComponent(selected)}`:''}`);setPreview(value.background);})}>Preview saved reply background</button><p className="muted">Uses saved settings, with your selected viewer if any. This preview runs no AI and sends nothing to your stream.</p>{preview&&<section className="stream-context-preview" aria-label="Saved reply background">{Object.keys(preview).length===0?<p>No background is enabled. Save your settings to use it.</p>:<>{preview.stream&&<div><h3>This stream</h3>{preview.stream.game&&<p><strong>Game:</strong> {preview.stream.game}</p>}{preview.stream.topic&&<p><strong>Topic:</strong> {preview.stream.topic}</p>}{preview.stream.notes&&<p>{preview.stream.notes}</p>}</div>}{preview.viewer&&<div><h3>Viewer context</h3><p><strong>{preview.viewer.nickname||preview.viewer.display_name}</strong></p><p>{preview.viewer.notes||'No notes saved.'}</p>{preview.viewer.recognition&&<p className="muted">{preview.viewer.recognition}</p>}</div>}{preview.recent_messages&&<div><h3>Recent conversation</h3>{preview.recent_messages.map(row=><p key={row.id}><strong>{row.speaker}:</strong> {row.text}</p>)}</div>}</>}</section>}
      </fieldset>}
      </>}
      <ChannelKnowledge active={open&&tab==='knowledge'} selected={tab==='knowledge'} replyLanguage={replyLanguage}/>
    </ChatDialog>
  </>;
}

/** Viewer choice is an administrator-only private rehearsal, never live routing. */
export function ViewerMemoryTestPicker({active,value,onChange}:{active:boolean;value:string;onChange:(value:string)=>void}){
  const [memory,setMemory]=useState<Memory|null>(null),[error,setError]=useState('');
  useEffect(()=>{
    if(!active)return;const controller=new AbortController();
    api<Memory>(`${base}/viewers`,{signal:controller.signal}).then(result=>{if(!controller.signal.aborted){setMemory(result);setError('');if(!result.settings.enabled||!result.viewers.some(row=>row.id===value&&row.enabled))onChange('');}}).catch(reason=>{if(!controller.signal.aborted){setError(message(reason));onChange('');}});
    return()=>controller.abort();
    // Choice changes stay local; only reopening refreshes the saved list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[active,onChange]);
  if(!active)return null;
  if(error)return <p role="status">Viewer memory unavailable. This test will use no saved viewer.</p>;
  if(!memory?.settings.enabled||!memory.viewers.some(row=>row.enabled))return null;
  return <label>Rehearse as a saved viewer<select value={value} onChange={event=>onChange(event.target.value)}><option value="">No viewer memory</option>{memory.viewers.filter(row=>row.enabled).map(row=><option key={row.id} value={row.id}>{row.nickname||row.display_name} · {row.provider}</option>)}</select><small>Private test only. Live replies match their donation sender automatically.</small></label>;
}
