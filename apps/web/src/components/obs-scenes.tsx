'use client';
import {useEffect,useRef,useState} from 'react';
import {Monitor,Settings2} from 'lucide-react';
import {type AppearancePreset} from '@/lib/api';
import {streamControlApi as api} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {ChatDialog} from './chat-dialog';
import Link from './app-link';
import {useHeart} from './workspace';
import './stream-intelligence.css';

type Rules={enabled:boolean;disconnected_behavior:'continue'|'pause';rules:{scene_name:string;pause:boolean;appearance_id:string|null}[]};
type Status={status:string;message:string;scene:string|null;scenes:string[];host:string;port:number;settings:Rules;revision:number;policy:{paused:boolean;message:string|null}};
const errorText=(reason:unknown)=>reason instanceof Error?reason.message:'OBS settings could not be updated. Try again.';

export function OBSControls({rules=false,active=true}:{rules?:boolean;active?:boolean}){
  const {health,notify}=useHeart();
  const [open,setOpen]=useState(false),[status,setStatus]=useState<Status|null>(null),[draft,setDraft]=useState<Rules|null>(null),[revision,setRevision]=useState(0);
  const [styles,setStyles]=useState<AppearancePreset[]>([]),[host,setHost]=useState('127.0.0.1'),[port,setPort]=useState('4455'),[password,setPassword]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[loaded,setLoaded]=useState(false);
  const inFlight=useRef(false),mutating=useRef(false),epoch=useRef(0);
  useEffect(()=>{
    if(!health||!active||rules&&!open)return;
    const controller=new AbortController();
    const refresh=async()=>{
      if(inFlight.current||mutating.current)return;inFlight.current=true;const version=++epoch.current;
      try{const value=await api<Status>('/api/obs/status',{signal:controller.signal});if(!controller.signal.aborted&&version===epoch.current)setStatus(value);}
      catch(reason){if(!controller.signal.aborted)setError(errorText(reason));}
      finally{inFlight.current=false;}
    };
    const stop=pollWhileVisible(()=>void refresh(),3000);return()=>{controller.abort();stop();};
  },[health,active,rules,open]);
  useEffect(()=>{
    if(!open){setPassword('');return;}
    const controller=new AbortController();setLoaded(false);setError('');
    Promise.all([api<Status>('/api/obs/status',{signal:controller.signal}),rules?api<{appearances?:AppearancePreset[]}>('/api/live/settings',{signal:controller.signal}):Promise.resolve({appearances:[]})]).then(([value,settings])=>{
      if(controller.signal.aborted)return;setStatus(value);setDraft(value.settings);setRevision(value.revision);setStyles(settings.appearances??[]);setHost(value.host);setPort(String(value.port));setLoaded(true);
    }).catch(reason=>{if(!controller.signal.aborted)setError(errorText(reason));});
    return()=>controller.abort();
  },[open,rules]);
  async function act(path:string,body?:unknown){
    if(mutating.current)return;mutating.current=true;epoch.current++;setBusy(true);setError('');
    try{const value=await api<Status>(path,{method:path.endsWith('settings')?'PUT':'POST',...(body!==undefined?{body:JSON.stringify(body)}:{})});setStatus(value);if(path.endsWith('settings')){setDraft(value.settings);setRevision(value.revision);notify('OBS scene rules saved.');}setPassword('');}
    catch(reason){setError(errorText(reason));}finally{mutating.current=false;setBusy(false);}
  }
  return <>
{rules?<button className="button" disabled={!health} onClick={()=>setOpen(true)}><Settings2 size={15}/>OBS scene rules</button>:<section id="obs-connection-settings" className="panel stream-context-card" aria-label="OBS scene connection"><div className="panel-header"><h2><Monitor size={17}/>Optional OBS scene controls</h2><span className="tag">{health?status?.status??'Checking…':'Mymio offline'}</span></div><div className="panel-content"><p>To show alerts in OBS, <Link href="/streamer/?tab=overlay#overlay-browser-source-url">get your overlay URL</Link>. Connect scene controls here if you also want to pause alerts or change their style when switching scenes.</p><p role="status">{health?(status?.scene?`Program scene: ${status.scene}`:status?.message):'Start Mymio to check scene controls.'}</p><button className="button" disabled={!health} onClick={()=>setOpen(true)}>Configure OBS connection</button>{error&&!open&&<p className="field-error" role="alert">{error}</p>}</div></section>}
    {open&&<ChatDialog id={rules?'obs-scene-rules':'obs-connection'} title={rules?'OBS scene rules':'Connect to OBS Studio'} description={rules?'Choose what happens to upcoming alerts in each program scene. An alert already on air finishes naturally.':'In OBS, open Tools → WebSocket Server Settings, enable the server and enter its port and password here.'} onClose={()=>{if(!busy)setOpen(false);}}>
      {error&&<p role="alert" className="field-error">{error} {!loaded&&<button className="button" onClick={()=>{setOpen(false);}}>Close and retry</button>}</p>}
      {!loaded&&!error&&<p role="status">Loading OBS settings…</p>}
      {loaded&&status&&<fieldset className="stream-context-form" disabled={busy}><p className="stream-context-status" role="status">{status.message}{status.scene&&<><br/>Program scene: <strong>{status.scene}</strong></>}</p>
      {rules&&draft?<><label className="check-label"><input type="checkbox" checked={draft.enabled} onChange={event=>setDraft({...draft,enabled:event.target.checked})}/>Use OBS scene rules</label><p>Unmatched scenes use your donation amount rules. A scene style overrides the amount style; voice, sound and timing still follow donation rules.</p>
        <label>When OBS is disconnected<select value={draft.disconnected_behavior} onChange={event=>setDraft({...draft,disconnected_behavior:event.target.value as Rules['disconnected_behavior']})}><option value="continue">Continue normal alerts</option><option value="pause">Wait for OBS to reconnect</option></select></label>
        <datalist id="obs-scenes">{status.scenes.map(name=><option key={name} value={name}/>)}</datalist>
        <div className="stream-context-list">{draft.rules.map((rule,index)=><fieldset key={index} className="stream-context-item"><legend>Scene rule {index+1}</legend><label>Scene name<input list="obs-scenes" maxLength={256} value={rule.scene_name} onChange={event=>setDraft({...draft,rules:draft.rules.map((row,i)=>i===index?{...row,scene_name:event.target.value}:row)})}/></label><label className="check-label"><input type="checkbox" checked={rule.pause} onChange={event=>setDraft({...draft,rules:draft.rules.map((row,i)=>i===index?{...row,pause:event.target.checked}:row)})}/>Pause upcoming alerts in this scene</label><label>Overlay style<select value={rule.appearance_id??''} onChange={event=>setDraft({...draft,rules:draft.rules.map((row,i)=>i===index?{...row,appearance_id:event.target.value||null}:row)})}><option value="">Use donation amount rules</option>{styles.map(style=><option key={style.id} value={style.id}>{style.name}</option>)}</select></label>{!status.scenes.includes(rule.scene_name)&&rule.scene_name&&<p className="muted">This scene is not in the current OBS scene collection. Its rule stays saved.</p>}<button className="button" onClick={()=>setDraft({...draft,rules:draft.rules.filter((_,i)=>i!==index)})}>Remove rule {index+1}</button></fieldset>)}</div>
        <div className="stream-context-actions"><button className="button" disabled={busy||draft.rules.length>=100} onClick={()=>setDraft({...draft,rules:[...draft.rules,{scene_name:'',pause:false,appearance_id:null}]})}>Add scene rule</button><button className="button primary" disabled={busy||draft.rules.some(rule=>!rule.scene_name.trim())} onClick={()=>void act('/api/obs/settings',{...draft,expected_revision:revision})}>{busy?'Saving…':'Save scene rules'}</button></div>
        <p className="muted">Create a compact overlay in the editor and save it as a style, then choose it for your gameplay scene. Scene names match exactly. Renaming an OBS scene requires updating its rule.</p>
      </>:<><div className="stream-context-fields"><label>OBS host<input value={host} maxLength={64} onChange={event=>setHost(event.target.value)}/></label><label>WebSocket port<input type="number" min={1} max={65535} value={port} onChange={event=>setPort(event.target.value)}/></label><label>WebSocket password<input type="password" autoComplete="off" maxLength={1024} value={password} onChange={event=>setPassword(event.target.value)}/></label></div><p className="muted">Local OBS only. The password stays in memory until you disconnect or close Mymio. Scene rules watch the program scene. Launchpad buttons can actively control OBS.</p><div className="stream-context-actions"><button className="button primary" disabled={busy||!host.trim()||!Number.isInteger(Number(port))||Number(port)<1||Number(port)>65535} onClick={()=>void act('/api/obs/connect',{host,port:Number(port),password})}>{busy?'Connecting…':'Connect OBS'}</button><button className="button" disabled={busy||status.status==='disconnected'} onClick={()=>void act('/api/obs/disconnect')}>Disconnect OBS</button></div></>}
      {status.policy.paused&&<p role="status">{status.policy.message}</p>}
      </fieldset>}
    </ChatDialog>}
  </>;
}
