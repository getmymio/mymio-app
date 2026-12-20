'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {ArrowDown,ArrowUp,CalendarDays,Clapperboard,Download,ExternalLink,Plus,Radio,Trash2} from 'lucide-react';
import {api,saveFile} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {pollWhileVisible} from '@/lib/visible-polling';
import {ChatDialog} from './chat-dialog';
import './broadcast-schedule.css';

const base='/api/broadcast-schedule';
const providers={youtube:'YouTube',twitch:'Twitch',restream:'Restream'} as const;
type Provider=keyof typeof providers;
type Clip={id:string;kind:'recording'|'export'|'vertical'};
type Video=Clip&{title:string;duration:number};
type Template={title:string;description:string;plan_id:string|null;opening_scene:string|null;minutes:number;clips:Clip[]};
type Preset=Template&{id:string;name:string};
type Listing=Template&{id:string;revision:number;scheduled_at:string;ends_at:string;timezone:string;status:string;message:string|null;
  current_item:number|null;external:Partial<Record<Provider,{status:string;id?:string;url?:string;title?:string;destinations?:number[]}>>};
type Status={events:Listing[];presets:Preset[];plans:{id:string;title:string}[];providers:Record<Provider,boolean>;obs:{connected:boolean;program:string|null;scenes:string[]};writable:boolean;server_time:string};
type Review={messages:string[];checklist:string[]};
type Storage={files:{id:string;title:string}[];channels:{id:number;title:string;platform:number}[]};
type Dialog={type:'edit';event?:Listing;draft?:Template}|{type:'review'|'arm'|'publish'|'remove';event:Listing}|{type:'presets'};
const statuses:Record<string,string>={planned:'Planned',armed:'OBS armed',playing:'Playing in OBS',stopping:'Stopping',complete:'Playlist complete',cancelled:'Playback cancelled',failed:'Playback failed',interrupted:'Playback interrupted',missed:'Missed start'};
const platformStatus:Record<string,string>={scheduled:'Scheduled',linked:'Existing event linked',publishing:'Waiting for confirmation',partial:'Some destinations need review',unknown:'Check on platform'};
const playback=(status:string)=>['armed','playing','stopping'].includes(status);
const draft:Template={title:'',description:'',plan_id:null,opening_scene:null,minutes:60,clips:[]};
const jsonHeaders={'x-mymio-broadcast-schedule':'1'};
const clipId=(video:Clip)=>`${video.kind}:${video.id}`;
const details=(row:Template):Template=>({title:row.title,description:row.description,plan_id:row.plan_id,opening_scene:row.opening_scene,minutes:row.minutes,clips:row.clips});
const dateLabel=(value:string)=>new Date(value).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
const errorMessage=(error:unknown)=>error instanceof Error?error.message:'Mymio could not update this show.';

function fetchSchedule<T>(path='',method='GET',body?:object,signal?:AbortSignal){
  return api<T>(base+path,{method,headers:method==='GET'?undefined:jsonHeaders,cache:'no-store',signal,body:body?JSON.stringify(body):undefined});
}

function editableDate(value:Date){
  const local=new Date(value.getTime()-value.getTimezoneOffset()*60000);
  return local.toISOString().slice(0,16);
}

function calendar(row:Listing){
  const escape=(value:string)=>value.replaceAll('\\','\\\\').replace(/\r\n|[\r\n]/g,'\\n').replaceAll(',','\\,').replaceAll(';','\\;');
  const time=(date:string)=>new Date(date).toISOString().replace(/[-:]|\.\d{3}/g,'');
  const encoder=new TextEncoder();
  const folded=(line:string)=>{
    const pieces:string[]=[];let part='';
    for(const char of line){
      if(encoder.encode(part+char).length>74){pieces.push(part);part=' ';}
      part+=char;
    }
    return [...pieces,part].join('\r\n');
  };
  const contents=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Mymio//Broadcast Schedule//EN','BEGIN:VEVENT',
    `UID:${row.id}@mymio.local`,`DTSTAMP:${time(new Date().toISOString())}`,`DTSTART:${time(row.scheduled_at)}`,`DTEND:${time(row.ends_at)}`,
    `SUMMARY:${escape(row.title)}`,`DESCRIPTION:${escape(row.description)}`,'END:VEVENT','END:VCALENDAR',''].map(folded).join('\r\n');
  saveFile('mymio-show.ics',contents,'text/calendar;charset=utf-8');
}

function FieldFeedback({problem}:{problem:string}){return problem?<p className="workspace-feedback is-error" role="alert">{problem}</p>:null;}

function ShowEditor({initial,previous,state,onSave,onPreset,problem,busy}:{initial:Template;previous?:Listing;state:Status;
  onSave:(field:Template&{scheduled_at:string;timezone:string;revision?:number})=>void;onPreset:(field:Template&{name:string})=>void;problem:string;busy:boolean}){
  const [value,setValue]=useState(details(initial));
  const [when,setWhen]=useState(()=>editableDate(previous?new Date(previous.scheduled_at):new Date(Date.now()+3600000)));
  const [name,setName]=useState('');
  const [selected,setSelected]=useState('');
  const [videos,setVideos]=useState<Video[]|null>(null);
  const [videoError,setVideoError]=useState('');
  const [dateError,setDateError]=useState('');
  const timezone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
  const patch=(data:Partial<Template>)=>setValue(current=>({...current,...data}));
  function loadVideos(){
    if(videos)return;
    setVideoError('');
    void fetchSchedule<{videos:Video[]}>('/videos').then(result=>setVideos(result.videos)).catch(error=>setVideoError(errorMessage(error)));
  }
  function move(index:number,amount:number){
    const clips=[...value.clips];
    const [clip]=clips.splice(index,1);
    clips.splice(index+amount,0,clip);
    patch({clips});
  }
  function submit(event:FormEvent){
    event.preventDefault();
    const date=new Date(when);
    if(!Number.isFinite(date.getTime())||date <= new Date()||editableDate(date)!==when){setDateError('Choose a valid future time. If the clock changes that day, choose a time outside the skipped hour.');return;}
    setDateError('');
    onSave({...value,scheduled_at:date.toISOString(),timezone,...(previous?{revision:previous.revision}:{})});
  }
  return <form className="broadcast-calendar-form" onSubmit={submit}>
    <FieldFeedback problem={problem||dateError}/>
    <label>Show title<input required value={value.title} maxLength={140} onChange={event=>patch({title:event.target.value})}/></label>
    <div className="broadcast-calendar-grid"><label>Start date and time<input required type="datetime-local" value={when} onChange={event=>setWhen(event.target.value)}/><small>{timezone.replaceAll('_',' ')}</small></label>
      <label>Planned length (minutes)<input required type="number" min="1" max="240" value={value.minutes} onChange={event=>patch({minutes:Number(event.target.value)})}/></label></div>
    {!previous&&!!state.presets.length&&<label>Start from a preset<select defaultValue="" onChange={event=>{
      const preset=state.presets.find(item=>item.id===event.target.value);if(preset){setValue(details(preset));if(preset.clips.length)loadVideos();}
    }}><option value="">Start with a blank show</option>{state.presets.map(preset=><option key={preset.id} value={preset.id}>{preset.name}</option>)}</select></label>}
    <details className="broadcast-calendar-details"><summary>Show notes and production</summary>
      <label>Description<textarea maxLength={3000} rows={4} value={value.description} onChange={event=>patch({description:event.target.value})}/></label>
      <div className="broadcast-calendar-grid"><label>Cue Cards plan <select value={value.plan_id??''} onChange={event=>patch({plan_id:event.target.value||null})}>
        <option value="">No plan</option>{value.plan_id&&!state.plans.some(item=>item.id===value.plan_id)&&<option value={value.plan_id}>Plan removed</option>}{state.plans.map(plan=><option key={plan.id} value={plan.id}>{plan.title}</option>)}
      </select></label><label>Opening OBS scene<select value={value.opening_scene??''} onChange={event=>patch({opening_scene:event.target.value||null})}>
        <option value="">Choose later</option>{value.opening_scene&&!state.obs.scenes.includes(value.opening_scene)&&<option>{value.opening_scene}</option>}{state.obs.scenes.map(scene=><option key={scene}>{scene}</option>)}
      </select></label></div>
    </details>
    <details className="broadcast-calendar-details" onToggle={event=>{if(event.currentTarget.open)loadVideos();}}><summary>Video playlist <small>{value.clips.length?`${value.clips.length} videos`:'Optional'}</small></summary>
      <p>Choose finished videos or recordings from Studio, then put them in playback order.</p>
      {videoError?<div><FieldFeedback problem={videoError}/><button className="button small" type="button" onClick={loadVideos}>Retry loading videos</button></div>:videos===null?<p role="status">Loading Studio videos…</p>:videos.length?
        <div className="broadcast-calendar-actions"><label>Studio video<select value={selected} onChange={event=>setSelected(event.target.value)}><option value="">Choose a video</option>
          {videos.map(video=><option key={clipId(video)} value={clipId(video)}>{video.title} · {Math.round(video.duration)} s</option>)}</select></label>
          <button className="button small" type="button" disabled={!selected||value.clips.length>=25||busy} onClick={()=>{
            const item=videos.find(video=>clipId(video)===selected);if(item)patch({clips:[...value.clips,{id:item.id,kind:item.kind}]});setSelected('');
          }}><Plus size={15}/>Add video</button></div>:<p>Import a video in Studio or finish an export to add it here.</p>}
      {!!value.clips.length&&<ol className="broadcast-calendar-clips">{value.clips.map((clip,index)=><li key={`${index}-${clipId(clip)}`}>
        <span>{videos?.find(video=>clipId(video)===clipId(clip))?.title??(videos?'Unavailable video':'Studio video')}</span><div className="broadcast-calendar-actions">
          <button type="button" className="icon-button" disabled={index===0||busy} aria-label={`Move video ${index+1} earlier`} onClick={()=>move(index,-1)}><ArrowUp size={15}/></button>
          <button type="button" className="icon-button" disabled={index===value.clips.length-1||busy} aria-label={`Move video ${index+1} later`} onClick={()=>move(index,1)}><ArrowDown size={15}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={`Remove video ${index+1}`} onClick={()=>patch({clips:value.clips.filter((_,position)=>position!==index)})}><Trash2 size={15}/></button>
        </div></li>)}</ol>}
      <small>Arm the playlist after saving the show to play it through an active OBS output.</small>
    </details>
    <details className="broadcast-calendar-details"><summary>Reuse this setup</summary>
      <label>Preset name<input maxLength={140} value={name} onChange={event=>setName(event.target.value)}/></label>
      <button className="button small" type="button" disabled={busy||!name.trim()||!value.title.trim()} onClick={()=>onPreset({...value,name:name.trim()})}>
        {state.presets.some(preset=>preset.name.toLowerCase()===name.trim().toLowerCase())?'Update preset':'Save setup as preset'}</button>
    </details>
    <div className="broadcast-calendar-actions"><button className="button primary" disabled={busy||!value.title.trim()}>{previous?'Save changes':'Save show'}</button></div>
  </form>;
}

function ArmPlaylist({event,status,busy,problem,onConfirm}:{event:Listing;status:Status;busy:boolean;problem:string;onConfirm:(body:object)=>void}){
  const [scene,setScene]=useState('');
  const [program,setProgram]=useState(event.opening_scene??status.obs.program??'');
  const [late,setLate]=useState('skip');
  const [confirmed,setConfirmed]=useState(false);
  return <form className="broadcast-calendar-form" onSubmit={e=>{e.preventDefault();onConfirm({scene,expected_program:program,late,confirm:true});}}>
    <FieldFeedback problem={problem}/>
    <p>At {dateLabel(event.scheduled_at)}, Mymio can take the playlist scene onto an active OBS output and return to the previous scene when the videos finish. Start the output yourself before that time.</p>
    <div className="broadcast-calendar-grid"><label>Playlist scene<select required value={scene} onChange={e=>setScene(e.target.value)}><option value="">Choose a separate scene</option>
      {status.obs.scenes.map(item=><option key={item} disabled={item===program}>{item}</option>)}</select></label>
      <label>Program scene at start<select required value={program} onChange={e=>setProgram(e.target.value)}><option value="">Choose your opening scene</option>
        {status.obs.scenes.map(item=><option key={item} disabled={item===scene}>{item}</option>)}</select></label></div>
    <label>When Mymio misses the start<select value={late} onChange={e=>setLate(e.target.value)}><option value="skip">Skip if over 30 seconds late</option><option value="within_5m">Still play within five minutes</option></select></label>
    {!status.obs.connected&&<p role="status">Connect OBS on this computer to arm playback.</p>}
    <label className="broadcast-calendar-check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>I want this playlist to appear on the live output automatically.</label>
    <button className="button primary" disabled={busy||!status.obs.connected||!confirmed||!scene||!program||scene===program}>Arm OBS playlist</button>
  </form>;
}

function PlatformSchedule({event,status,busy,problem,onPublish}:{event:Listing;status:Status;busy:boolean;problem:string;onPublish:(body:object)=>void}){
  const choices=(Object.keys(providers) as Provider[]).filter(key=>!event.external[key]);
  const [provider,setProvider]=useState<Provider|null>(()=>choices.find(key=>status.providers[key])??choices[0]??null);
  const [storage,setStorage]=useState<Storage|null>(null);
  const [file,setFile]=useState('');
  const [destinations,setDestinations]=useState<number[]>([]);
  const [visibility,setVisibility]=useState('private');
  const [platformTitle,setPlatformTitle]=useState('');
  const [existingYouTube,setExistingYouTube]=useState('');
  const [kids,setKids]=useState(false);
  const [announce,setAnnounce]=useState(false);
  const [confirmed,setConfirmed]=useState(false);
  const [loadError,setLoadError]=useState('');
  const [loading,setLoading]=useState(false);
  async function loadStorage(){
    setLoading(true);setLoadError('');
    try{setStorage(await fetchSchedule<Storage>('/restream'));}
    catch(error){setLoadError(errorMessage(error));}
    finally{setLoading(false);}
  }
  const linking=provider==='youtube'&&Boolean(existingYouTube.trim());
  return <form className="broadcast-calendar-form" onSubmit={e=>{e.preventDefault();if(provider)onPublish({provider,visibility,made_for_kids:kids,announce,
    ...(linking?{existing_youtube:existingYouTube.trim()}:platformTitle.trim()?{platform_title:platformTitle.trim()}:{}),
    restream_file:provider==='restream'?file:null,destinations:provider==='restream'?destinations:[],confirm:true});}}>
    <FieldFeedback problem={problem}/>
    <p><strong>{event.title}</strong> · {dateLabel(event.scheduled_at)}</p>
    {!provider?<p>This show already has a record for every supported platform. Open the platform to review or change its event.</p>:<>
      <label>Platform<select value={provider} onChange={e=>{setProvider(e.target.value as Provider);setPlatformTitle('');setConfirmed(false);}}>{choices.map(item=><option value={item} key={item}>{providers[item]}{item==='restream'?' hosted video':''}</option>)}</select></label>
      {provider==='youtube'&&<p>Create a scheduled live event. Connect or start your encoder from YouTube Studio when you are ready.</p>}
      {provider==='twitch'&&<p>Add this show to your channel schedule. Twitch requires the schedule permission and Affiliate or Partner status for one-time events.</p>}
      {provider==='youtube'&&<label>Existing YouTube event link <small>(optional)</small><input value={existingYouTube} maxLength={512}
        placeholder="https://www.youtube.com/watch?v=…" onChange={event=>{setExistingYouTube(event.currentTarget.value);setConfirmed(false);}}/></label>}
      {!linking&&<label>Platform title <small>(optional)</small><input value={platformTitle} maxLength={provider==='youtube'?100:140}
        placeholder={event.title} onChange={event=>{setPlatformTitle(event.currentTarget.value);setConfirmed(false);}}/></label>}
      {!linking&&(provider==='restream'||provider==='youtube')&&<label>YouTube visibility<select value={visibility} onChange={e=>{setVisibility(e.target.value);setConfirmed(false);}}><option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option></select></label>}
      {provider==='youtube'&&!linking&&<label className="broadcast-calendar-check"><input type="checkbox" checked={kids} onChange={e=>setKids(e.target.checked)}/>This broadcast is made for kids</label>}
      {provider==='restream'&&<>
        <p>Restream hosts a ready video from your Storage and plays it at the scheduled time. For a hosted playlist with multiple videos, schedule it in <a href="https://app.restream.io/" target="_blank" rel="noreferrer">Restream Upload &amp; Stream</a>.</p>
        <button type="button" className="button small" disabled={busy||loading||!status.providers.restream} onClick={()=>void loadStorage()}>{loading?'Loading Restream…':storage?'Refresh videos and destinations':'Load Restream videos and destinations'}</button>
        <FieldFeedback problem={loadError}/>
        {storage&&<><label>Ready video<select value={file} onChange={e=>{setFile(e.target.value);setConfirmed(false);}}><option value="">Choose an uploaded video</option>{storage.files.map(item=><option value={item.id} key={item.id}>{item.title}</option>)}</select></label>
          <fieldset><legend>Hosted destinations</legend>{storage.channels.length?storage.channels.map(item=><label className="broadcast-calendar-check" key={item.id}><input type="checkbox" checked={destinations.includes(item.id)}
            onChange={e=>{setConfirmed(false);setDestinations(list=>e.target.checked?[...list,item.id]:list.filter(id=>id!==item.id));}}/>{item.title}{item.platform===5?' · YouTube':''}</label>):<p>Connect a supported destination in Restream.</p>}</fieldset>
          {storage.channels.some(item=>item.platform===5&&destinations.includes(item.id))&&<label className="broadcast-calendar-check"><input type="checkbox" checked={announce} onChange={e=>{setAnnounce(e.target.checked);setConfirmed(false);}}/>Create a YouTube event post now</label>}
        </>}
      </>}
      {!status.providers[provider]&&<p role="status">Connect {providers[provider]} with scheduling permission in Streamer{provider==='restream'?' → Broadcast outputs':' connections'}.</p>}
      {provider==='restream'&&playback(event.status)&&<p role="status">Cancel scheduled OBS playback before hosting this show in Restream.</p>}
      <label className="broadcast-calendar-check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>{provider==='restream'?'I want Restream to play this video at the scheduled time.':linking?'I want to link this existing YouTube event.':`I want to add this show to ${providers[provider]}.`}</label>
      <button className="button primary" disabled={busy||!confirmed||!status.providers[provider]||provider==='restream'&&(!file||!destinations.length||playback(event.status))}>{linking?'Link YouTube event':`Schedule on ${providers[provider]}`}</button>
    </>}
    <a href="https://studio.youtube.com/" target="_blank" rel="noreferrer">Set up an uploaded-video Premiere in YouTube Studio <ExternalLink size={13}/></a>
  </form>;
}

function ProviderResult({provider,item}:{provider:Provider;item:{status:string;url?:string;title?:string}}){
  const label=`${providers[provider]} · ${platformStatus[item.status]??'Check status'}`;
  return item.url?<a href={item.url} title={item.title} target="_blank" rel="noreferrer">{label} <ExternalLink size={12}/></a>:<span>{label}</span>;
}

export function BroadcastSchedulePanel({active=true}:{active?:boolean}){
  useProducerAnchor('broadcast-schedule');
  const [state,setState]=useState<Status|null>(null);
  const [dialog,setDialog]=useState<Dialog|null>(null);
  const [review,setReview]=useState<Review|null>(null);
  const [problem,setProblem]=useState('');
  const [notice,setNotice]=useState('');
  const [loading,setLoading]=useState(true);
  const [readError,setReadError]=useState('');
  const [busy,setBusy]=useState(false);
  const changing=useRef(false);
  const refreshing=useRef(0);
  const playlistActive=Boolean(state?.events.some(event=>playback(event.status)));
  const refresh=useCallback(async(signal?:AbortSignal)=>{
    const read=++refreshing.current;
    try{const data=await fetchSchedule<Status>('', 'GET', undefined, signal);if(!signal?.aborted&&refreshing.current===read){setState(data);setReadError('');}}
    catch(error){if(!signal?.aborted&&refreshing.current===read)setReadError(errorMessage(error));}
    finally{if(!signal?.aborted&&refreshing.current===read)setLoading(false);}
  },[]);
  useEffect(()=>{
    if(!active)return;
    const controller=new AbortController();
    const stop=pollWhileVisible(()=>{if(!changing.current)void refresh(controller.signal);},playlistActive?5000:12000);
    return()=>{controller.abort();stop();};
  },[active,playlistActive,refresh]);
  useEffect(()=>{
    if(dialog?.type!=='review')return;
    const controller=new AbortController();
    const key=dialog.event.id;
    void fetchSchedule<Review>(`/events/${key}/review`,'GET',undefined,controller.signal).then(setReview)
      .catch(error=>{if(!controller.signal.aborted)setProblem(errorMessage(error));});
    return()=>controller.abort();
  },[dialog]);
  function open(value:Dialog){setProblem('');setReview(null);setDialog(value);}
  async function change(path:string,method:string,body:object|undefined,message:string,close=true){
    if(changing.current)return;
    changing.current=true;refreshing.current++;setBusy(true);setProblem('');setNotice('');
    try{await fetchSchedule(path,method,body);await refresh();if(close)setDialog(null);setNotice(message);}
    catch(error){setProblem(errorMessage(error));await refresh();}
    finally{setBusy(false);changing.current=false;}
  }
  const now=state?Date.parse(state.server_time):Date.now();
  const upcoming=state?.events.filter(event=>Date.parse(event.scheduled_at)>now||playback(event.status))??[];
  const past=state?.events.filter(event=>Date.parse(event.scheduled_at)<=now&&!playback(event.status)).reverse()??[];
  const available=Boolean(state?.writable)&&!busy&&!readError;
  function show(event:Listing){
    const path=`/events/${event.id}`;
    const future=Date.parse(event.scheduled_at)>now;
    const copies=!future||playback(event.status)||Object.keys(event.external).length>0;
    return <article className="broadcast-calendar-row" key={event.id}>
      <div><time dateTime={event.scheduled_at}>{dateLabel(event.scheduled_at)}</time><h3>{event.title}</h3>
        <p>{statuses[event.status]??'Show'}{event.clips.length?` · ${event.clips.length} ${event.clips.length===1?'video':'videos'}`:''}</p>
        {event.message&&<small>{event.message}</small>}
        <div className="broadcast-calendar-links">{(Object.keys(event.external) as Provider[]).map(key=>{const item=event.external[key];return item?<ProviderResult key={key} provider={key} item={item}/>:null;})}</div>
      </div><div className="broadcast-calendar-actions">
        {['playing','armed'].includes(event.status)&&<button type="button" className="button small" disabled={!available} onClick={()=>void change(path+'/stop','POST',undefined,'Playlist stop requested.')}>{event.status==='armed'?'Cancel OBS playback':'Stop playlist'}</button>}
        <button type="button" className="button small" onClick={()=>open({type:'review',event})}>Review show</button>
        <details className="broadcast-calendar-menu"><summary>More</summary><div>
          <button type="button" className="button small" disabled={!available} onClick={()=>open(copies?{type:'edit',draft:details(event)}:{type:'edit',event})}>{copies?'Make a copy':'Edit show'}</button>
          <button type="button" className="button small" onClick={()=>calendar(event)}><Download size={14}/>Add to calendar</button>
          {future&&event.clips.length>0&&!playback(event.status)&&!event.external.restream&&<button type="button" className="button small" disabled={!available} onClick={()=>open({type:'arm',event})}>Arm OBS playlist</button>}
          {future&&Object.keys(event.external).length<3&&<button type="button" className="button small" disabled={!available} onClick={()=>open({type:'publish',event})}>Schedule on a platform</button>}
          {!playback(event.status)&&<button type="button" className="button small" disabled={!available} onClick={()=>open({type:'remove',event})}>Remove local entry</button>}
        </div></details>
      </div>
    </article>;
  }
  let content:ReactNode=null;
  let title='';
  if(dialog&&state){
    if(dialog.type==='edit'){
      title=dialog.event?'Edit show':'Schedule a show';
      content=<ShowEditor initial={dialog.event??dialog.draft??draft} previous={dialog.event} state={state} problem={problem} busy={busy}
        onSave={value=>void change(dialog.event?`/events/${dialog.event.id}`:'/events',dialog.event?'PUT':'POST',value,'Show saved in Mymio.')}
        onPreset={value=>void change('/presets','POST',value,'Show preset saved.',false)}/>;
    }else if(dialog.type==='arm'){
      title='Arm OBS playlist';content=<ArmPlaylist status={state} event={dialog.event} busy={busy} problem={problem}
        onConfirm={body=>void change(`/events/${dialog.event.id}/arm`,'POST',body,'OBS playlist armed.')}/>;
    }else if(dialog.type==='publish'){
      title='Schedule on a platform';content=<PlatformSchedule status={state} event={dialog.event} busy={busy} problem={problem}
        onPublish={body=>void change(`/events/${dialog.event.id}/publish`,'POST',body,'Check the platform status on your show.')}/>;
    }else if(dialog.type==='presets'){
      title='Show presets';content=<div className="broadcast-calendar-form"><FieldFeedback problem={problem}/>{state.presets.length?
        state.presets.map(item=><div className="broadcast-calendar-row" key={item.id}><strong>{item.name}</strong><div className="broadcast-calendar-actions"><button type="button" className="button small" onClick={()=>open({type:'edit',draft:details(item)})}>Use preset</button><button type="button" className="button small" disabled={busy} onClick={()=>void change(`/presets/${item.id}`,'DELETE',undefined,'Preset removed.',false)}>Remove</button></div></div>):<p>Save a reusable setup from a new or existing show.</p>}</div>;
    }else if(dialog.type==='remove'){
      title='Remove local show';content=<div className="broadcast-calendar-form"><FieldFeedback problem={problem}/><p>Remove <strong>{dialog.event.title}</strong> from this calendar.{Object.keys(dialog.event.external).length>0?' Manage any platform events on their original platforms.':''}</p>
        <button type="button" className="button" disabled={busy} onClick={()=>void change(`/events/${dialog.event.id}`,'DELETE',undefined,'Local show removed.')}>Remove local entry</button></div>;
    }else{
      const event=dialog.event;
      title='Review show';content=<div className="broadcast-calendar-form"><FieldFeedback problem={problem}/>
        <div><h3>{event.title}</h3><p>{dateLabel(event.scheduled_at)} · {event.minutes} minutes</p>{event.description&&<p className="broadcast-calendar-description">{event.description}</p>}{event.opening_scene&&<p>Opening scene · {event.opening_scene}</p>}</div>
        {!review&&!problem?<p role="status">Checking show setup…</p>:review&&<>{review.messages.length>0&&<ul>{review.messages.map(item=><li key={item}>{item}</li>)}</ul>}
          {!!review.checklist.length&&<><h4>Show checklist</h4><ul>{review.checklist.map((item,index)=><li key={index}>{item}</li>)}</ul></>}</>}
        {event.plan_id&&<a href={`${appUrl('live','/cue-cards/')}?plan=${encodeURIComponent(event.plan_id)}`}>Open the Cue Cards plan <ExternalLink size={14}/></a>}
        <a href={`${appUrl('live','/streamer/')}#go-live-review`}>Open Go Live review <ExternalLink size={14}/></a>
        {Date.parse(event.scheduled_at)>now&&<div className="broadcast-calendar-actions">
          {event.clips.length>0&&!playback(event.status)&&!event.external.restream&&<button type="button" className="button" disabled={!available} onClick={()=>open({type:'arm',event})}>Arm OBS playlist</button>}
          {Object.keys(event.external).length<3&&<button type="button" className="button" disabled={!available} onClick={()=>open({type:'publish',event})}>Schedule on a platform</button>}
        </div>}
      </div>;
    }
  }
  return <section className="panel broadcast-calendar" id="broadcast-schedule" aria-labelledby="broadcast-calendar-heading">
    <header className="broadcast-calendar-header"><div><h2 id="broadcast-calendar-heading"><CalendarDays size={22}/> Scheduled shows</h2><p>Plan a live show or arrange recorded playback.</p></div>
      <div className="broadcast-calendar-actions"><button type="button" className="button" disabled={!state} onClick={()=>open({type:'presets'})}>Show presets</button>
        <button type="button" className="button primary" disabled={!available} onClick={()=>open({type:'edit'})}><Plus size={17}/>Schedule a show</button></div></header>
    {!dialog&&<FieldFeedback problem={problem}/>} {notice&&<p role="status">{notice}</p>} {readError&&<FieldFeedback problem={readError}/>}
    {!active&&!state?<p role="status">Start Mymio to open your schedule.</p>:loading?<p role="status">Loading your schedule…</p>:state&&<>{!state.writable&&<p role="alert">Mymio could not open your saved schedule for editing.</p>}
      {upcoming.length?<div aria-label="Upcoming shows">{upcoming.map(show)}</div>:<div className="broadcast-calendar-empty"><Radio size={21}/><div><strong>No upcoming shows</strong><p>Save a show to start preparing it.</p></div></div>}
      {!!past.length&&<details className="broadcast-calendar-details"><summary>Past shows · {past.length}</summary>{past.map(show)}</details>}
      <details className="broadcast-calendar-details"><summary><Clapperboard size={15}/> Hosted video and playlist options</summary><p>Host a single ready Restream Storage video from a scheduled show. Set up a multi-video hosted playlist in Restream, or use OBS playlist playback on this computer.</p>
        <div className="broadcast-calendar-links"><a href="https://app.restream.io/" target="_blank" rel="noreferrer">Restream Upload &amp; Stream <ExternalLink size={13}/></a>
          <a href="https://studio.youtube.com/" target="_blank" rel="noreferrer">YouTube Studio Premieres <ExternalLink size={13}/></a></div>
      </details>
    </>}
    {dialog&&<ChatDialog key={dialog.type} id={'broadcast-schedule-'+dialog.type} title={title} onClose={()=>{if(!busy)setDialog(null);}}>{content}</ChatDialog>}
  </section>;
}
