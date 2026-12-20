'use client';

import {useCallback,useEffect,useRef,useState} from 'react';
import {AudioLines,Headphones,RefreshCw,Shield,Volume2,VolumeX} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {pollWhileVisible} from '@/lib/visible-polling';
import Link from './app-link';
import {GreenroomRehearsal} from './greenroom-rehearsal';
import './obs-audio-mixer.css';

const endpoint='/api/obs-audio-mixer';
const headers={'X-Mymio-Audio-Mixer':'1'};
type Monitor='off'|'headphones'|'both';
type Input={name:string;gain_db:number|null;muted:boolean;monitor:Monitor|null;tracks:number[]|null};
type Values=Partial<Omit<Input,'name'>>;
type Visual={id:number;name:string;enabled:boolean;uuid:string};
type Presets=Record<string,{automatic:boolean;inputs:Input[];fade_ms?:number}>;
type Duck={source:string|null;db:number};
type Privacy={scene:string;verified:boolean;interrupted:boolean;sources:string[];visuals:string[];issues:string[];changed_in_obs:string[]};
type Status={connected:boolean;scene:string|null;privacy:Privacy|null;message:string;duck_active:boolean;revision?:number};
type Snapshot=Status&{collection:string|null;scenes:string[];inputs:Input[];visuals:Visual[];presets:Presets;duck:Partial<Duck>;
  routing:{stream_track:number|null;recording_tracks:number[]|null;vod_track?:number|null}|null;receipts_paired:boolean;limited:boolean};

function control<T>(path:string,method:string,body?:object){
  return streamControlApi<T>(endpoint+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
}

function errorText(reason:unknown){return reason instanceof Error?reason.message:'OBS did not confirm this action.';}

export function OBSAudioMixerPanel(){
  useProducerAnchor('obs-audio-mixer');
  const [open,setOpen]=useState(false);
  const [data,setData]=useState<Snapshot|null>(null);
  const [status,setStatus]=useState<Status|null>(null);
  const [levels,setLevels]=useState<Record<string,number>>({});
  const [notice,setNotice]=useState('');
  const [problem,setProblem]=useState('');
  const [busy,setBusy]=useState('');
  const queued=useRef(false);
  const reading=useRef(false);
  const scope=useRef({scene:null as string|null,connected:false,revision:0,readAt:0});
  const [selectedPreset,setSelectedPreset]=useState<string[]>([]);
  const [automatic,setAutomatic]=useState(false);
  const [fade,setFade]=useState(0);
  const [sampleOpen,setSampleOpen]=useState(false);
  const [duck,setDuck]=useState<Duck>({source:null,db:9});
  const [protectedAudio,setProtectedAudio]=useState<string[]>([]);
  const [protectedVideo,setProtectedVideo]=useState<number[]>([]);
  const [confirmRestore,setConfirmRestore]=useState(false);

  const refresh=useCallback(async(initial=false,signal?:AbortSignal)=>{
    if(reading.current)return;
    reading.current=true;
    if(initial)setProblem('');
    try{
      const next=await streamControlApi<Snapshot>(endpoint,{signal});
      if(!next||!Array.isArray(next.inputs))throw new Error('Restart Mymio from the tray to load the OBS Audio Mixer.');
      if(signal?.aborted)return;
      scope.current={scene:next.scene,connected:next.connected,revision:next.revision??0,readAt:Date.now()};
      setData(next);setStatus(next);
    }catch(reason){if(!signal?.aborted)setProblem(errorText(reason));}
    finally{reading.current=false;}
  },[]);

  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    void refresh(true,controller.signal);
    let busyMeters=false;
    const stop=pollWhileVisible(()=>{
      if(busyMeters)return;
      busyMeters=true;
      void streamControlApi<Status&{levels:Record<string,number>}>(endpoint+'/meters',{signal:controller.signal})
        .then(current=>{
          if(controller.signal.aborted||!current?.levels)return;
          setLevels(current.levels);setStatus(current);
          const {scene,connected,revision,readAt}=scope.current;
          if(!queued.current&&(scene!==current.scene||connected!==current.connected||
            revision!==(current.revision??0)&&Date.now()-readAt>1500))void refresh(false,controller.signal);
        }).catch(()=>{if(!controller.signal.aborted)setLevels({});}).finally(()=>{busyMeters=false;});
    },300,{immediate:false});
    return()=>{stop();controller.abort();setLevels({});};
  },[open,refresh]);

  useEffect(()=>{
    const preset=data?.scene?data.presets[data.scene]:undefined;
    setSelectedPreset(preset?.inputs.map(row=>row.name)??[]);
    setAutomatic(preset?.automatic??false);
    setFade(preset?.fade_ms??0);
    setProtectedAudio([]);setProtectedVideo([]);
  },[data?.collection,data?.scene]);

  useEffect(()=>{
    setDuck({source:data?.duck.source??null,db:data?.duck.db??9});
  },[data?.collection,data?.duck.source,data?.duck.db]);

  async function perform(label:string,action:()=>Promise<void>){
    if(queued.current)return;
    queued.current=true;
    setBusy(label);setProblem('');setNotice('');
    try{await action();}
    catch(reason){setProblem(errorText(reason));}
    finally{setBusy('');queued.current=false;}
  }

  function updateInput(row:Input,changed:Values){
    const expected=Object.fromEntries(Object.keys(changed).map(prop=>[prop,row[prop as keyof Values]]));
    void perform(row.name,async()=>{
      const saved=await control<Input>('/input','PATCH',{collection:data?.collection,
        desired:{name:row.name,...changed},expected:{name:row.name,...expected}});
      setData(previous=>previous?{...previous,inputs:previous.inputs.map(input=>input.name===saved.name?saved:input)}:previous);
      setNotice('OBS confirmed the change to '+row.name+'.');
    });
  }

  function changePrivacy(action:'shield'|'restore'|'keep'){
    void perform('privacy',async()=>{
      const result=action==='shield'?await control<{privacy:Privacy;message:string}>('/privacy','POST',{
        collection:data?.collection,scene:data?.scene,sources:protectedAudio,visuals:protectedVideo,
      }):await control<{privacy:null;message:string}>('/privacy/'+action,'POST');
      setStatus(previous=>previous?{...previous,privacy:result.privacy,message:result.message}:previous);
      setNotice(result.message);setConfirmRestore(false);
      await refresh();
    });
  }

  const active=status??data;
  const privacy=active?.privacy;
  const scene=data?.scene;
  const preset=scene?data?.presets[scene]:undefined;
  const ready=Boolean(data?.connected&&active?.connected&&scene&&scene===active?.scene);
  const commandDisabled=Boolean(busy)||!ready;
  return <details className="panel obs-audio-mixer" id="obs-audio-mixer" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><AudioLines size={17}/>OBS audio mixer {privacy&&<span className="tag"><Shield size={13}/>Privacy Shield</span>}</summary>
    {open&&<div className="obs-mixer-content">
      <div className="obs-mixer-row obs-mixer-bar">
        <span>{ready?`Program · ${scene}`:data?.connected?'Reading OBS scene…':'Check the audio mix from this computer.'}</span>
        <button type="button" className="button small" disabled={Boolean(busy)} onClick={()=>void perform('refresh',()=>refresh(true))}><RefreshCw size={14}/>Refresh OBS</button>
      </div>
      {problem&&<p role="alert" className="workspace-feedback is-error">{problem}</p>}
      {(notice||active?.message)&&<p role="status">{notice||active?.message}</p>}
      {privacy&&<div className="obs-mixer-privacy" role="region" aria-label="Privacy Shield status">
        <strong><Shield size={16}/>{privacy.verified?'Selected sources shielded':'Check privacy controls in OBS'}</strong>
        <span>{privacy.sources.length>0&&'Muted inputs · '+privacy.sources.join(', ')}{privacy.visuals.length>0&&<><br/>Hidden in {privacy.scene} · {privacy.visuals.join(', ')}</>}</span>
        {privacy.visuals.length>0&&active?.scene!==privacy.scene&&<p>OBS changed scenes. Check what is visible on the current scene.</p>}
        {privacy.interrupted&&<p>OBS reconnected or changed collections. Use OBS to review and restore any source you still want.</p>}
        {privacy.issues.length>0&&<ul>{privacy.issues.map((issue,index)=><li key={index}>{issue}</li>)}</ul>}
        {privacy.changed_in_obs.length>0&&<p>Changed in OBS · {privacy.changed_in_obs.join(', ')}</p>}
        <div className="obs-mixer-row">
          {!confirmRestore?<button type="button" className="button small" disabled={Boolean(busy)||privacy.interrupted||!active?.connected} onClick={()=>setConfirmRestore(true)}>Restore sources…</button>:
            <><button type="button" className="button primary small" disabled={Boolean(busy)||privacy.interrupted||!active?.connected} onClick={()=>changePrivacy('restore')}>Restore confirmed changes</button>
              <button type="button" className="text-button" onClick={()=>setConfirmRestore(false)}>Cancel restore</button></>}
          <button type="button" className="button small" disabled={Boolean(busy)} onClick={()=>changePrivacy('keep')}>Keep current OBS settings</button>
        </div>
      </div>}
      {data&&!data.connected&&<p><Link href="/streamer/?tab=connections#obs-connection-settings">Connect to OBS</Link> to see inputs and configure the mix.</p>}
      {ready&&data&&<>
        {!privacy&&<details className="obs-mixer-section"><summary><Shield size={15}/>Privacy Shield</summary>
          <p>Choose what to mute or hide now. Hidden scene items are scoped to the current scene. Use the <Link href="/cue-cards/#obs-production">holding scene</Link> to replace the full picture.</p>
          <div className="obs-mixer-source-picker">
            <SourceChoices legend="Mute these inputs" options={data.inputs.map(row=>row.name)} selected={protectedAudio} onChange={setProtectedAudio} limit={12}/>
            {data.visuals.length>0&&<fieldset><legend>Hide these scene items</legend>{data.visuals.map(row=><label key={row.id}><input type="checkbox"
              checked={protectedVideo.includes(row.id)} disabled={protectedVideo.length>=12&&!protectedVideo.includes(row.id)}
              onChange={event=>setProtectedVideo(previous=>event.target.checked?[...previous,row.id]:previous.filter(id=>id!==row.id))}/>{row.name}{!row.enabled&&' (already hidden)'}</label>)}</fieldset>}
          </div>
          <button type="button" className="button primary" disabled={commandDisabled||!protectedAudio.length&&!protectedVideo.length} onClick={()=>changePrivacy('shield')}><Shield size={16}/>Mute and hide selected sources</button>
        </details>}
        {data.limited&&<p>Showing the first 48 OBS inputs. Global and on-air inputs appear first.</p>}
        {data.inputs.length===0?<p>Add a microphone, media or other audio source in OBS to start mixing.</p>:
          <div className="obs-mixer-inputs">{data.inputs.map(input=><MixerInput key={`${data.collection}:${input.name}`} input={input} level={levels[input.name]}
            routing={data.routing} locked={commandDisabled||Boolean(privacy?.sources.includes(input.name))} update={updateInput}/>)}</div>}
        <details className="obs-mixer-section"><summary>Mix for this scene</summary>
          <p>Save the current settings for selected inputs. Applying a mix here also recalls monitoring and tracks.</p>
          <SourceChoices legend="Include in the saved scene mix" options={data.inputs.map(row=>row.name)} selected={selectedPreset} onChange={setSelectedPreset} limit={16}/>
          <label className="obs-mixer-check"><input type="checkbox" checked={automatic} onChange={event=>setAutomatic(event.target.checked)}/>Recall levels and mutes when this scene goes on air</label>
          <label>Audio fade <select value={fade} onChange={event=>setFade(Number(event.target.value))}>
            <option value={0}>Instant</option><option value={250}>¼ second</option><option value={500}>½ second</option><option value={1000}>1 second</option><option value={2000}>2 seconds</option>
          </select></label>
          <p>Fades blend level changes on inputs that stay unmuted. Mute changes use the saved switch position.</p>
          <div className="obs-mixer-row">
            <button type="button" className="button small" disabled={commandDisabled||Boolean(privacy)||active?.duck_active||!selectedPreset.length}
              onClick={()=>void perform('save mix',async()=>{
                const presets=await control<Presets>('/preset','PUT',{collection:data.collection,scene,sources:selectedPreset,automatic,fade_ms:fade});
                setData({...data,presets});setNotice('Saved the mix for '+scene+'.');
              })}>Save current mix</button>
            {preset&&<>
              <button type="button" className="button small" disabled={commandDisabled||Boolean(privacy)||active?.duck_active}
                onClick={()=>void perform('apply mix',async()=>{
                  const result=await control<{inputs:Input[];message:string}>('/preset/apply','POST',{collection:data.collection,scene});
                  setNotice(result.message);await refresh();
                })}>Apply saved mix</button>
              <button type="button" className="text-button" disabled={commandDisabled} onClick={()=>void perform('remove mix',async()=>{
                const presets=await control<Presets>('/preset','PUT',{collection:data.collection,scene,sources:[],automatic:false});
                setData({...data,presets});setSelectedPreset([]);setAutomatic(false);setFade(0);setNotice('Removed the saved scene mix.');
              })}>Remove saved mix</button>
            </>}
          </div>
        </details>
        <details className="obs-mixer-section" onToggle={event=>setSampleOpen(event.currentTarget.open)}><summary><Headphones size={15}/>Listen to a private mix sample</summary>
          {sampleOpen&&<>
            {data.routing?.stream_track!=null&&data.routing.recording_tracks?.includes(data.routing.stream_track)?
              <p>OBS is set to include stream track {data.routing.stream_track} in new recordings.</p>:
              <p>This samples your local recording mix. Check OBS track routing before using it to judge your stream audio.</p>}
            <GreenroomRehearsal audioOnly/>
          </>}
        </details>
        <details className="obs-mixer-section"><summary>Lower background audio during spoken alerts {active?.duck_active&&<span className="tag">Reducing audio</span>}</summary>
          {!data.receipts_paired&&<p>Pair the OBS alert source with <Link href="/streamer/?tab=overlay#overlay-browser-source-url">Confirm voice playback from OBS</Link> to react to actual voice playback.</p>}
          <div className="obs-mixer-row">
            <label>Background OBS input<select value={duck.source??''} onChange={event=>setDuck({...duck,source:event.target.value||null})}>
              <option value="">Off</option>{data.inputs.map(input=><option key={input.name}>{input.name}</option>)}</select></label>
            <label>Reduction (dB)<input type="number" min={1} max={24} step={1} value={duck.db} disabled={!duck.source} onChange={event=>setDuck({...duck,db:Number(event.target.value)})}/></label>
            <button type="button" className="button small" disabled={commandDisabled||active?.duck_active||duck.db<1||duck.db>24}
              onClick={()=>void perform('ducking',async()=>{
                const saved=await control<Duck>('/duck','PUT',{collection:data.collection,...duck});
                setData({...data,duck:saved});setNotice(saved.source?'Saved background audio reduction.':'Background audio reduction is off.');
              })}>Save reduction</button>
          </div>
        </details>
      </>}
    </div>}
  </details>;
}

function SourceChoices({legend,options,selected,onChange,limit}:{legend:string;options:string[];selected:string[];onChange:(names:string[])=>void;limit:number}){
  return <fieldset className="obs-mixer-choices"><legend>{legend}</legend>{options.map(name=><label key={name}>
    <input type="checkbox" checked={selected.includes(name)} disabled={selected.length>=limit&&!selected.includes(name)}
      onChange={event=>onChange(event.target.checked?[...selected,name]:selected.filter(value=>value!==name))}/>{name}
  </label>)}</fieldset>;
}

function MixerInput({input,level,routing,locked,update}:{input:Input;level?:number;routing:Snapshot['routing'];locked:boolean;update:(input:Input,values:Values)=>void}){
  const [gain,setGain]=useState(input.gain_db?.toFixed(1)??'');
  const [monitor,setMonitor]=useState(input.monitor);
  const [tracks,setTracks]=useState(input.tracks);
  const trackKey=input.tracks?.join(',')??'';
  useEffect(()=>setGain(input.gain_db?.toFixed(1)??''),[input.gain_db]);
  useEffect(()=>setMonitor(input.monitor),[input.monitor]);
  useEffect(()=>setTracks(input.tracks),[trackKey]);
  const setGainValue=Number(gain);
  const adjustedGain=gain!==''&&input.gain_db!==null&&Math.abs(setGainValue-input.gain_db)>.1;
  const levelMeter=level===undefined?-65:level;
  const routes=input.monitor==='headphones'?['Headphones only']:routing&&input.tracks?[
    routing.stream_track&&input.tracks.includes(routing.stream_track)?'Stream':null,
    routing.recording_tracks?.some(track=>input.tracks?.includes(track))?'Recording':null,
    routing.vod_track&&input.tracks.includes(routing.vod_track)?'VOD':null,
  ].filter(Boolean):[];
  return <article className="obs-mixer-input">
    <div className="obs-mixer-row obs-mixer-input-title"><strong>{input.name}</strong><button type="button" className="button small" disabled={locked}
      aria-label={(input.muted?'Unmute ':'Mute ')+input.name} onClick={()=>update(input,{muted:!input.muted})}>
      {input.muted?<VolumeX size={15}/>:<Volume2 size={15}/>} {input.muted?'Muted':'Mute'}</button></div>
    <div className="obs-mixer-meter-row"><meter min={-65} max={0} low={-42} high={-6} optimum={-18} value={Math.min(0,levelMeter)} aria-label={input.name+' live peak'}/>
      <span>{level===undefined?'No signal':level.toFixed(0)+' dB'}</span></div>
    {input.gain_db!==null&&<div className="obs-mixer-row"><input type="range" min={-65} max={6} step="0.5" value={Math.max(-65,Math.min(6,setGainValue))}
      disabled={locked} aria-label={'Adjust '+input.name+' level'} onChange={event=>setGain(event.target.value)}/>
      <label>{input.name} level (dB)<input type="number" min={-100} max={26} step="0.5" value={gain}
      disabled={locked} onChange={event=>setGain(event.target.value)}/></label>
      <button type="button" className="button small" disabled={locked||!adjustedGain||setGainValue<-100||setGainValue>26}
        onClick={()=>update(input,{gain_db:setGainValue})}>Set level</button></div>}
    <details className="obs-mixer-routing"><summary><Headphones size={14}/>Audio routing {routes.length>0&&' · '+routes.join(', ')}</summary>
      {monitor!==null&&<label>Monitoring<select value={monitor} disabled={locked} onChange={event=>setMonitor(event.target.value as Monitor)}>
        <option value="off">Output only</option><option value="headphones">Monitor only</option><option value="both">Monitor and output</option>
      </select></label>}
      {tracks&&<fieldset><legend>OBS audio tracks</legend>{[1,2,3,4,5,6].map(track=><label key={track}><input type="checkbox" checked={tracks.includes(track)} disabled={locked}
        onChange={event=>setTracks(event.target.checked?[...tracks,track].sort():tracks.filter(value=>value!==track))}/>{track}</label>)}</fieldset>}
      {routing&&<p>{[routing.stream_track?'Stream '+routing.stream_track:null,routing.recording_tracks?.length?'Recording '+routing.recording_tracks.join(', '):null,
        routing.vod_track?'VOD configured on '+routing.vod_track:null].filter(Boolean).join(' · ')}</p>}
      <button type="button" className="button small" disabled={locked||monitor===input.monitor&&tracks?.join()===input.tracks?.join()} onClick={()=>{
        const changed:Values={};
        if(monitor!==input.monitor)changed.monitor=monitor;
        if(tracks?.join()!==input.tracks?.join())changed.tracks=tracks;
        update(input,changed);
      }}>Apply routing</button>
    </details>
  </article>;
}
