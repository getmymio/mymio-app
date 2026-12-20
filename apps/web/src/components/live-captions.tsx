'use client';

import {useCallback,useEffect,useState} from 'react';
import {AudioLines,Copy,Mic,MicOff,Plus,Trash2} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {streamControlApi} from '@/lib/stream-control-api';
import {armVoiceCommand,disarmVoiceCommand,useStudioVoiceCommand,voiceCommandPath,type VoiceCommandAvailability} from '@/lib/studio-voice-command';
import Link from './app-link';
import {StudioSpeechSetup} from './studio-speech-setup';
import './producer-tools.css';

const shortActions={mark_highlight:'Mark a highlight',queue_replay:'Queue a private replay',clear_captions:'Clear visible captions'} as const;
type Action=keyof typeof shortActions;
type Shortcut={phrase:string;action:Action;enabled:boolean};
type Settings={microphone:boolean;alerts:boolean;shortcuts_enabled:boolean;language:string;position:'top'|'bottom';shortcuts:Shortcut[]};
type Snapshot={settings:Settings;output:string;alerts_paired:boolean};
const languages={auto:'Detect from speech',en:'English',pl:'Polish',de:'German',fr:'French',it:'Italian',sv:'Swedish',es:'Spanish'};
const endpoint='/api/production/captions';
const headers={'X-Mymio-Production-Tools':'1'};
const issue=(error:unknown)=>error instanceof Error?error.message:'Mymio could not complete this action.';

export function LiveCaptionsPanel(){
  useProducerAnchor('live-captions');
  const voice=useStudioVoiceCommand();
  const [open,setOpen]=useState(false);
  const [saved,setSaved]=useState<Snapshot|null>(null);
  const [draft,setDraft]=useState<Settings|null>(null);
  const [readiness,setReadiness]=useState<VoiceCommandAvailability|null>(null);
  const [devices,setDevices]=useState<MediaDeviceInfo[]>([]);
  const [device,setDevice]=useState('');
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const checkSpeech=useCallback(()=>{
    void streamControlApi<VoiceCommandAvailability>(voiceCommandPath).then(setReadiness).catch(error=>setError(issue(error)));
  },[]);

  useEffect(()=>{
    if(!open)return;
    const lifetime=new AbortController();
    void streamControlApi<Snapshot>(endpoint,{signal:lifetime.signal}).then(value=>{
      if(!lifetime.signal.aborted){setSaved(value);setDraft(value.settings);}
    }).catch(error=>{if(!lifetime.signal.aborted)setError(issue(error));});
    checkSpeech();
    const refreshDevices=()=>void navigator.mediaDevices?.enumerateDevices()
      .then(items=>{if(!lifetime.signal.aborted)setDevices(items.filter(item=>item.kind==='audioinput'&&item.deviceId&&item.deviceId!=='default'));})
      .catch(()=>{});
    refreshDevices();
    navigator.mediaDevices?.addEventListener('devicechange',refreshDevices);
    return()=>{lifetime.abort();navigator.mediaDevices?.removeEventListener('devicechange',refreshDevices);};
  },[open,checkSpeech]);

  const capturing=voice.mode==='captions'&&voice.stage!=='off';
  const needsMic=Boolean(draft?.microphone||draft?.shortcuts_enabled);
  const changed=JSON.stringify(draft)!==JSON.stringify(saved?.settings??null);
  const otherMic=voice.mode!=='captions'&&voice.stage!=='off';
  function edit(change:Partial<Settings>){setDraft(previous=>previous?{...previous,...change}:null);setNotice('');}
  function editShortcut(index:number,change:Partial<Shortcut>){
    setDraft(previous=>previous?{...previous,shortcuts:previous.shortcuts.map((row,i)=>i===index?{...row,...change}:row)}:null);
  }

  async function save(){
    if(!draft||busy)return;
    setError('');setNotice('');setBusy(true);
    try{
      const updated=await streamControlApi<Snapshot>(endpoint,{method:'PUT',headers,body:JSON.stringify(draft)});
      if(capturing&&(!needsMic||updated.settings.language!==saved?.settings.language))disarmVoiceCommand();
      setSaved(updated);setDraft(updated.settings);setNotice('Caption and shortcut settings saved.');
    }catch(error){setError(issue(error));}
    finally{setBusy(false);}
  }

  async function clear(){
    try{await streamControlApi(endpoint+'/clear',{method:'POST',headers});setNotice('Captions cleared.');}
    catch(error){setError(issue(error));}
  }

  async function copy(){
    if(!saved)return;
    try{await navigator.clipboard.writeText(mediaUrl(saved.output));setNotice('Caption Browser Source copied.');}
    catch{setError('Select and copy the caption link from its field.');}
  }

  return <details id="live-captions" className="panel producer-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><AudioLines size={17}/>Live captions and voice shortcuts {capturing&&<small>Microphone on</small>}</summary>
    {open&&<div className="producer-tool-content">
      {error&&<p role="alert" className="workspace-feedback is-error">{error}</p>}
      {notice&&<p role="status">{notice}</p>}
      {!draft&&!error&&<p role="status">Checking caption settings…</p>}
      {draft&&saved&&<>
        <div className="producer-controls">
          <label className="producer-checkbox"><input type="checkbox" checked={draft.microphone} onChange={event=>edit({microphone:event.target.checked})}/>Caption my microphone</label>
          <label className="producer-checkbox"><input type="checkbox" checked={draft.alerts} onChange={event=>edit({alerts:event.target.checked})}/>Caption donation and persona speech</label>
          <label className="producer-checkbox"><input type="checkbox" checked={draft.shortcuts_enabled} onChange={event=>edit({shortcuts_enabled:event.target.checked})}/>Enable spoken shortcuts</label>
        </div>
        {draft.alerts&&!saved.alerts_paired&&<p>Turn on <strong>Confirm voice playback from OBS</strong>, then paste the updated alert URL into OBS. <Link href="/streamer/?tab=overlay#overlay-browser-source-url">Open alert source</Link></p>}
        {(draft.alerts||draft.microphone)&&<div className="producer-controls">
          <label>Caption position<select value={draft.position} onChange={event=>edit({position:event.target.value as Settings['position']})}>
            <option value="bottom">Bottom</option><option value="top">Top</option>
          </select></label>
          <label>OBS caption Browser Source<input readOnly value={mediaUrl(saved.output)} onFocus={event=>event.target.select()}/></label>
          <button type="button" className="button small" onClick={()=>void copy()}><Copy size={15}/>Copy caption link</button>
          <button type="button" className="button small" onClick={()=>void clear()}>Clear captions</button>
        </div>}
        {draft.shortcuts_enabled&&<details><summary>Choose shortcut phrases</summary><div className="producer-tool-content">
          <p>Say the whole phrase on its own. Add a distinctive first word, such as “Mymio”, to avoid triggering it in conversation.</p>
          {draft.shortcuts.map((row,index)=><div className="producer-controls" key={index}>
            <label className="producer-checkbox"><input type="checkbox" checked={row.enabled} onChange={event=>editShortcut(index,{enabled:event.target.checked})}/>Enable</label>
            <label>When I say<input value={row.phrase} maxLength={70} onChange={event=>editShortcut(index,{phrase:event.target.value})}/></label>
            <label>Action<select value={row.action} onChange={event=>editShortcut(index,{action:event.target.value as Action})}>
              {Object.entries(shortActions).map(([action,label])=><option key={action} value={action}>{label}</option>)}
            </select></label>
            <button type="button" className="button small" aria-label={`Remove shortcut ${index+1}`} onClick={()=>edit({shortcuts:draft.shortcuts.filter((_,i)=>i!==index)})}><Trash2 size={15}/></button>
          </div>)}
          <button type="button" className="button small" disabled={draft.shortcuts.length>=12} onClick={()=>{
            const number=draft.shortcuts.length+1;
            edit({shortcuts:[...draft.shortcuts,{phrase:number===1?'Mymio mark highlight':`Mymio shortcut ${number}`,action:'mark_highlight',enabled:true}]});
          }}><Plus size={15}/>Add a shortcut</button>
        </div></details>}
        {(needsMic||capturing)&&<>
          <div className="producer-controls">
            <label>Spoken language<select value={draft.language} onChange={event=>edit({language:event.target.value})}>
              {Object.entries(languages).map(([id,label])=><option key={id} value={id}>{label}</option>)}
            </select></label>
            <label>Microphone<select value={device} disabled={capturing} onChange={event=>setDevice(event.target.value)}>
              <option value="">System default</option>{devices.map((mic,index)=><option key={mic.deviceId} value={mic.deviceId}>{mic.label||`Microphone ${index+1}`}</option>)}
            </select></label>
          </div>
          {!capturing&&needsMic&&readiness?.ready===false&&<StudioSpeechSetup needed onReady={checkSpeech} voiceCommand liveCaptions/>}
          <p>Choose Arm microphone when you want Mymio to listen locally. You can stop it from the top toolbar at any time.</p>
        </>}
        <div className="producer-controls">
          <button className="button primary" type="button" disabled={busy||!changed} onClick={()=>void save()}>{busy?'Saving…':'Save settings'}</button>
          {capturing?<button className="button" type="button" onClick={disarmVoiceCommand}><MicOff size={16}/>Stop listening</button>:
            needsMic&&<button type="button" className="button" disabled={busy||changed||otherMic||!readiness?.ready} onClick={()=>void armVoiceCommand(device,'captions')}><Mic size={16}/>Arm microphone</button>}
        </div>
        {otherMic&&<p>Stop the other voice listener to use this microphone for Live.</p>}
        {voice.mode==='captions'&&voice.problem&&<p role="alert">{voice.problem}</p>}
        {voice.mode==='captions'&&voice.message&&<p role="status">{voice.message}</p>}
      </>}
    </div>}
  </details>;
}
