'use client';

import {useEffect,useState} from 'react';
import {AudioLines,Columns2,Monitor,UserRound} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {videoTime,type EpisodeEdit,type EpisodeMix,type EpisodeTrack} from '@/lib/studio-video';
import './studio-episode-layout.css';

const defaults:EpisodeEdit={layout:'program',featured:null,switch_pace:'natural',smart_mute:false,mix:{}};
const defaultMix:EpisodeMix={gain_db:0,muted:false,cleanup:'off'};
const modes=[{id:'program',label:'Original view',icon:Monitor},{id:'grid',label:'Conversation grid',icon:Columns2},
  {id:'speaker',label:'Active speaker',icon:UserRound},{id:'presentation',label:'Screen first',icon:Monitor}] as const;
type LayoutPreset=Pick<EpisodeEdit,'layout'|'switch_pace'|'smart_mute'>&{name:string};
const layoutStorage='mymio:studio:episode-layouts:v1';

function LayoutPresets({config,disabled,supported,onChange}:{config:EpisodeEdit;disabled:boolean;supported:(layout:EpisodeEdit['layout'])=>boolean;onChange:(config:EpisodeEdit)=>void}){
  const [saved,setSaved]=useState<LayoutPreset[]>([]);
  const [chosen,setChosen]=useState('');
  const [name,setName]=useState('');
  const [note,setNote]=useState('');
  useEffect(()=>{
    try{
      const stored:unknown=JSON.parse(localStorage.getItem(layoutStorage)??'[]');
      if(Array.isArray(stored))setSaved(stored.filter((item:LayoutPreset)=>item&&typeof item.name==='string'&&item.name.length<=48&&
        modes.some(mode=>mode.id===item.layout)&&['calm','natural','quick'].includes(item.switch_pace)&&typeof item.smart_mute==='boolean').slice(0,20));
    }catch{/* A browser without local storage still supports episode drafts while open. */}
  },[]);
  const preset=saved.find(item=>item.name===chosen);
  function persist(next:LayoutPreset[],message:string){
    try{localStorage.setItem(layoutStorage,JSON.stringify(next));setSaved(next);setNote(message);return true;}
    catch{setNote('Studio could not save layouts in this browser.');return false;}
  }
  function save(){
    const label=name.trim();
    if(!label)return;
    const existing=saved.find(item=>item.name.toLowerCase()===label.toLowerCase());
    if(saved.length>=20&&!existing){setNote('Remove a saved layout before adding another.');return;}
    const updated={name:existing?.name??label,layout:config.layout,switch_pace:config.switch_pace,smart_mute:config.smart_mute};
    if(persist([...saved.filter(item=>item!==existing),updated],existing?'Layout updated.':'Layout saved.')){setChosen(updated.name);setName('');}
  }
  return <details className="sve-episode-presets">
    <summary>Saved layouts</summary>
    <p className="sve-field-help">Reuse the layout and switching settings in another episode. Each episode keeps its own cameras and sound levels.</p>
    {!!saved.length&&<><label>Layout preset<select value={chosen} disabled={disabled} onChange={event=>{setChosen(event.target.value);setNote('');}}>
      <option value="">Choose a layout</option>{saved.map(item=><option key={item.name} value={item.name}>{item.name}</option>)}
    </select></label><div className="sve-actions">
      <button type="button" className="button small" disabled={disabled||!preset||!supported(preset.layout)} onClick={()=>{
        if(preset){const {layout,switch_pace,smart_mute}=preset;onChange({...config,layout,switch_pace,smart_mute,featured:null});setNote('Layout applied to this draft.');}
      }}>Apply layout</button><button type="button" className="sve-text-button" disabled={disabled||!preset} onClick={()=>{
        if(persist(saved.filter(item=>item!==preset),'Saved layout removed.'))setChosen('');
      }}>Remove preset</button>
    </div>{preset&&!supported(preset.layout)&&<p className="sve-field-help">This layout needs a track that is missing from this episode.</p>}</>}
    <label>Layout name<input maxLength={48} value={name} disabled={disabled} onChange={event=>{setName(event.target.value);setNote('');}} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();save();}}}/></label>
    <button type="button" className="button small" disabled={disabled||!name.trim()} onClick={save}>{saved.some(item=>item.name.toLowerCase()===name.trim().toLowerCase())?'Update saved layout':'Save current layout'}</button>
    {note&&<p className="sve-field-help" role="status">{note}</p>}
  </details>;
}

export function StudioEpisodeLayout({tracks,value,disabled,onChange}:{tracks:EpisodeTrack[];value?:EpisodeEdit;disabled:boolean;onChange:(settings:EpisodeEdit|undefined)=>void}){
  const config=value??defaults;
  const [audition,setAudition]=useState<string|null>(null);
  const selected=tracks.find(track=>track.source_id===audition);
  const include=(track:EpisodeTrack)=>track.request_type!=='pickup'||config.mix[track.source_id]?.include_pickup;
  const camera=tracks.filter(t=>t.kind==='camera'&&include(t));
  const screen=tracks.filter(t=>t.kind==='screen'&&include(t));
  const audio=tracks.filter(t=>t.kind==='audio'||t.has_audio!==false);
  const supported=(layout:EpisodeEdit['layout'])=>layout==='presentation'?!!screen.length:layout==='speaker'||layout==='grid'?!!camera.length:true;
  const mixTrack=(track:EpisodeTrack,patch:Partial<EpisodeMix>)=>onChange({...config,mix:{...config.mix,[track.source_id]:{...defaultMix,...config.mix[track.source_id],...patch}}});
  return <details className="sve-disclosure sve-episode-layout" onToggle={event=>{if(!event.currentTarget.open)setAudition(null);}}>
    <summary><AudioLines size={16}/>Episode layout and sound <span>{tracks.length} tracks</span></summary>
    <p className="sve-field-help">The source monitor plays the original episode. Export a draft to check camera changes and the cleaned mix.</p>
    <div className="sve-episode-options" role="group" aria-label="Episode layout">
      {modes.map(({id,label,icon:Icon})=><button type="button" className="button small" key={id} aria-pressed={config.layout===id}
        disabled={disabled||!supported(id)}
        onClick={()=>onChange({...config,layout:id,featured:null})}><Icon size={16}/>{label}</button>)}
    </div>
    {config.layout!=='program'&&<div className="sve-episode-grid">
      <label>{config.layout==='presentation'?'Screen to feature':'Camera to feature'}<select value={config.featured??''} onChange={event=>onChange({...config,featured:event.target.value||null})} disabled={disabled}>
        <option value="">Choose automatically</option>{(config.layout==='presentation'?screen:camera).map(track=><option key={track.source_id} value={track.source_id}>{track.name}</option>)}
      </select></label>
      {config.layout==='speaker'&&!config.featured&&<label>Camera switching<select value={config.switch_pace} disabled={disabled} onChange={event=>onChange({...config,switch_pace:event.target.value as EpisodeEdit['switch_pace']})}><option value="calm">Hold longer</option><option value="natural">Natural</option><option value="quick">Switch sooner</option></select></label>}
    </div>}
    {audio.length>1&&<label className="sve-check"><input type="checkbox" checked={config.smart_mute} disabled={disabled} onChange={event=>onChange({...config,smart_mute:event.target.checked})}/>Reduce room noise from speakers who are quiet</label>}
    <LayoutPresets config={config} disabled={disabled} supported={supported} onChange={onChange}/>
    <ul className="sve-episode-tracks" aria-label="Independent episode tracks">
      {tracks.map(track=>{
        const channel=config.mix[track.source_id]??defaultMix;
        const rowAudio=audio.includes(track);
        return <li key={track.source_id}>
          <div className="sve-episode-track-head"><div><strong>{track.name}</strong><small>{track.request_type==='pickup'?'Pickup take':track.kind==='camera'?'Camera':track.kind==='screen'?'Screen':'Audio'} · Starts at {videoTime(track.offset_seconds,true)} · {videoTime(track.duration,true)}</small></div>
            <button type="button" className="button small" aria-expanded={audition===track.source_id} onClick={()=>setAudition(audition===track.source_id?null:track.source_id)}>{audition===track.source_id?'Close preview':'Preview original track'}</button>
          </div>
          {selected===track&&<div className="sve-episode-preview">{track.kind==='audio'?<audio key={track.source_id} controls preload="metadata" src={mediaUrl(`/api/studio/video/sources/${track.source_id}/media`)} aria-label={track.name+' original audio'}/>:<video key={track.source_id} controls preload="metadata" src={mediaUrl(`/api/studio/video/sources/${track.source_id}/media`)} aria-label={track.name+' original video'}/>}</div>}
          {track.request_type==='pickup'&&<label className="sve-check"><input type="checkbox" checked={channel.include_pickup===true} disabled={disabled} onChange={event=>mixTrack(track,{include_pickup:event.target.checked})}/>Include this pickup in the episode edit</label>}
          {rowAudio&&include(track)&&<div className="sve-episode-grid">
            <label>Level <output>{channel.gain_db>0?'+':''}{channel.gain_db} dB</output><input aria-label={track.name+' level'} type="range" min="-48" max="12" step="1" disabled={disabled||channel.muted} value={channel.gain_db} onChange={event=>mixTrack(track,{gain_db:Number(event.target.value)})}/></label>
            <label>Cleanup<select aria-label={track.name+' cleanup'} disabled={disabled||channel.muted} value={channel.cleanup} onChange={event=>mixTrack(track,{cleanup:event.target.value as EpisodeMix['cleanup']})}><option value="off">Original</option><option value="light">Gentle voice cleanup</option><option value="room">Noisy room</option></select></label>
            <label className="sve-check"><input type="checkbox" aria-label={'Mute '+track.name} disabled={disabled} checked={channel.muted} onChange={event=>mixTrack(track,{muted:event.target.checked})}/>Mute in export</label>
          </div>}
        </li>;
      })}
    </ul>
    {value&&<button type="button" className="sve-text-button" onClick={()=>onChange(undefined)} disabled={disabled}>Restore original episode view and sound</button>}
  </details>;
}
