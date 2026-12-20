'use client';

import {useEffect,useRef,useState,type ReactNode} from 'react';
import {Activity,ArrowDown,ArrowUp,GripVertical,LayoutDashboard,MessageCircle,Radio,Settings2} from 'lucide-react';
import {donationProviderNames} from '@/lib/streamer-format';
import {LaunchpadDialog} from './launchpad-device';
import {padError,type PadActivity,type PadChatMessage,type PadCommand,type PadState} from './launchpad-types';
import {FeaturedQuestionGraphic} from './featured-question-graphic';
import {ChatInboxButton} from './chat-inbox';
import './launchpad-ground.css';

type PanelId='activity'|'extra'|'chat'|'overview'|'preview';
type Panel={id:PanelId;wide:boolean;visible:boolean};
const panels:Record<PanelId,string>={activity:'Activity feed',extra:'Second activity feed',chat:'Multi-chat',overview:'Overview',preview:'OBS program preview'};
const initial:Panel[]=[
  {id:'activity',wide:false,visible:true},{id:'chat',wide:false,visible:true},
  {id:'overview',wide:true,visible:true},{id:'preview',wide:true,visible:false},{id:'extra',wide:false,visible:false},
];
const preference='mymio:launchpad:ground-layout:v1';
const label=(value:string)=>donationProviderNames[value]??(value==='x'?'X':value==='youtube'?'YouTube':
  value.split(/[_ -]/).map(word=>word.charAt(0).toUpperCase()+word.slice(1)).join(' '));
function stamp(value:string){
  const date=new Date(value);
  return Number.isNaN(date.getTime())?'':date.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
}
function amount(row:PadActivity){
  if(row.amount==null)return '';
  try{return row.currency?new Intl.NumberFormat(undefined,{style:'currency',currency:row.currency}).format(row.amount):String(row.amount);}
  catch{return String(row.amount);}
}

function useSavedText(key:string){
  const [value,setValue]=useState('');
  useEffect(()=>{try{setValue(localStorage.getItem(key)??'');}catch{}},[key]);
  function update(next:string){setValue(next);try{localStorage.setItem(key,next);}catch{}}
  return [value,update] as const;
}

function StreamFeed({state,secondary,operate,replay}:{state:PadState;secondary:boolean;operate:boolean;replay:(id:string)=>void}){
  const id=secondary?'extra':'activity';
  const [platform,setPlatform]=useSavedText(preference+':'+id+':platform');
  const [kind,setKind]=useSavedText(preference+':'+id+':kind');
  const [channel,setChannel]=useSavedText(preference+':'+id+':channel');
  const [read,setRead]=useSavedText(preference+':'+id+':seen');
  const rows=state.feed?.activity??[];
  const platforms=[...new Set(rows.map(row=>row.platform||row.provider))];
  const kinds=[...new Set(rows.map(row=>row.kind))];
  const channels=[...new Set(rows.flatMap(row=>row.channel?[row.channel]:[]))];
  const visible=rows.filter(row=>(!platform||(row.platform||row.provider)===platform)&&(!kind||row.kind===kind)&&(!channel||row.channel===channel));
  const replayable=new Set(state.queue.items.filter(row=>row.status==='delivered'||row.delivery_phase==='skipped').map(row=>row.id));
  const newest=visible[0]?.created_at;
  return <>
    <div className="lp-ground-filters">
      <label>Platform<select value={platform} onChange={event=>setPlatform(event.target.value)}><option value="">All platforms</option>
        {platform&& !platforms.includes(platform)&&<option value={platform}>{label(platform)}</option>}
        {platforms.map(value=><option key={value} value={value}>{label(value)}</option>)}
      </select></label>
      <label>Event<select value={kind} onChange={event=>setKind(event.target.value)}><option value="">All events</option>
        {kind&&!kinds.includes(kind)&&<option value={kind}>{label(kind)}</option>}
        {kinds.map(value=><option key={value} value={value}>{label(value)}</option>)}
      </select></label>
      {(channels.length>1||channel)&&<label>Channel<select value={channel} onChange={event=>setChannel(event.target.value)}>
        <option value="">All channels</option>{channel&&!channels.includes(channel)&&<option value={channel}>{channel}</option>}
        {channels.map(value=><option key={value}>{value}</option>)}
      </select></label>}
    </div>
    {newest&&<button type="button" className="lp-link" disabled={newest<=read} onClick={()=>setRead(newest)}>Mark visible events read</button>}
    {visible.length>0?<ul className="lp-ground-list" aria-label={secondary?'Second activity feed':'Activity feed'}>
      {visible.map(row=><li key={row.id} className="lp-ground-event" data-unread={row.created_at>read}>
        <div><strong>{row.user}</strong><time dateTime={row.created_at}>{stamp(row.created_at)}</time></div>
        <div className="lp-ground-meta">{label(row.kind)} · {label(row.platform||row.provider)}{row.channel?' · '+row.channel:''}{amount(row)?' · '+amount(row):''}</div>
        {row.first_seen&&<span className="lp-ground-first">First recorded {row.kind==='tip'?'tip':'gift'}</span>}
        {row.text&&<p>{row.text}</p>}
        {row.alert_id&&replayable.has(row.alert_id)&&<button type="button" className="lp-link" disabled={!operate}
          aria-label={`Replay alert from ${row.user}`} onClick={()=>replay(row.alert_id!)}>Replay alert</button>}
      </li>)}
    </ul>:<p>{rows.length?'No events match these filters.':'Activity will appear as connected services receive events.'}</p>}
  </>;
}

export function MultiChat({state,composer,feature,privateInbox=false}:{state:PadState;composer?:{operate:boolean;command:PadCommand;collapsed?:boolean};privateInbox?:boolean;
  feature?:{operate:boolean;command:PadCommand;compact?:boolean}}){
  const rows=state.feed?.chat??[];
  const platforms=[...new Set(rows.map(row=>row.platform))];
  const channels=[...new Set(rows.flatMap(row=>row.channel?[row.channel]:[]))];
  const [platform,setPlatform]=useState('');
  const [channel,setChannel]=useState('');
  const [size,setSize]=useSavedText(preference+':chat-size');
  const [text,setText]=useState('');
  const [reply,setReply]=useState<{message:string;error?:boolean}|null>(null);
  const [busy,setBusy]=useState(false);
  const [preview,setPreview]=useState<PadChatMessage|null>(null);
  const [posting,setPosting]=useState(false);
  const [featureError,setFeatureError]=useState('');
  const [featureNote,setFeatureNote]=useState('');
  const filtered=rows.filter(row=>(!platform||row.platform===platform)&&(!channel||row.channel===channel));
  const receiving=state.feed?.providers?.some(provider=>provider.chat_status==='connected')||Object.values(state.chatbot?.chat_inputs??{}).some(Boolean);
  const onScreen=state.featured_question?.card;
  async function publish(message?:PadChatMessage){
    if(!feature?.operate||posting)return;
    setPosting(true);setFeatureError('');setFeatureNote('');
    try{
      await feature.command('featured_question',message?{action:'show',source:'chat',id:message.id}:{action:'clear'});
      setPreview(null);setFeatureNote(message?'Question sent to the OBS source.':'Featured question cleared.');
    }catch(error){setFeatureError(padError(error));}finally{setPosting(false);}
  }
  const compose=composer&&state.twitch?.capabilities?.chat_send&&<form className="lp-ground-compose" onSubmit={async event=>{
    event.preventDefault();
    if(!composer.operate||busy||!text.trim())return;
    setBusy(true);setReply(null);
    try{const result=await composer.command('twitch_send_chat',{message:text});setText('');setReply({message:result.message??'Sent to Twitch.'});}
    catch(error){setReply({message:padError(error),error:true});}finally{setBusy(false);}
  }}>
    <label>Twitch message<input value={text} maxLength={500} onChange={event=>setText(event.target.value)} /></label>
    <button type="submit" className="lp-button" disabled={!composer.operate||busy||!text.trim()}>{busy?'Sending…':'Send'}</button>
  </form>;
  return <>
    {feature&&onScreen&&<div className="lp-ground-featured"><p><strong>On the live source</strong> · {onScreen.user||'Producer'}</p>
      <button type="button" className="lp-link" disabled={!feature.operate||posting} onClick={()=>void publish()}>Clear featured question</button></div>}
    {!preview&&featureError&&<p role="alert" className="lp-error">{featureError}</p>}
    {featureNote&&<p role="status">{featureNote}</p>}
    {privateInbox&&<p><ChatInboxButton/></p>}
    <div className="lp-ground-filters">
      <label>Platform<select value={platform} onChange={event=>setPlatform(event.target.value)}><option value="">All platforms</option>
        {platform&&!platforms.includes(platform)&&<option value={platform}>{label(platform)}</option>}
        {platforms.map(value=><option key={value} value={value}>{label(value)}</option>)}
      </select></label>
      {(channels.length>1||channel)&&<label>Channel<select value={channel} onChange={event=>setChannel(event.target.value)}>
        <option value="">All channels</option>{channel&&!channels.includes(channel)&&<option value={channel}>{channel}</option>}
        {channels.map(value=><option key={value}>{value}</option>)}
      </select></label>}
      <label>Text size<select value={size||'normal'} onChange={event=>setSize(event.target.value)}><option value="normal">Default</option><option value="large">Large</option></select></label>
    </div>
    {filtered.length?<ul className="lp-ground-list lp-ground-chat" data-size={size||'normal'} aria-label="Chat messages" tabIndex={0}>
      {filtered.map(row=><li key={row.id}><div><strong>{row.user}</strong><small>{label(row.platform)}{row.channel?' · '+row.channel:''}</small>
        <time dateTime={row.created_at}>{stamp(row.created_at)}</time></div><p>{row.text}</p>
        {feature&&<button type="button" className="lp-link" disabled={!feature.operate||onScreen?.id===row.id} aria-label={`Preview message from ${row.user} for stream`}
          onClick={()=>{setFeatureError('');setPreview(row);}}>{onScreen?.id===row.id?'On the live source':'Preview for stream'}</button>}</li>)}</ul>:
      <p>{rows.length?'No messages match these filters.':receiving?'Waiting for chat messages.':'Connect your chat sources in Streamer to see messages here.'}</p>}
    {compose&&composer?.collapsed?<details className="lp-popup-compose"><summary>Send to Twitch</summary>{compose}</details>:compose}
    {reply&&<p role={reply.error?'alert':'status'} className={reply.error?'lp-error':undefined}>{reply.message}</p>}
    {preview&&<LaunchpadDialog title="Preview on-stream question" compact={feature?.compact} closeDisabled={posting} onClose={()=>setPreview(null)}>
      <FeaturedQuestionGraphic card={preview} font={18}/>
      {featureError&&<p role="alert" className="lp-error">{featureError}</p>}
      <button type="button" className="lp-button lp-primary" disabled={!feature?.operate||posting} onClick={()=>void publish(preview)}>Show on stream</button>
    </LaunchpadDialog>}
  </>;
}

function ProgramPreview({active,online,scene,command}:{active:boolean;online:boolean;scene:string|null;command:PadCommand}){
  const [playing,setPlaying]=useState(false);
  const [frame,setFrame]=useState<{image:string;scene:string}|null>(null);
  const [error,setError]=useState('');
  useEffect(()=>{
    if(!active||!playing||!online)return;
    let closed=false,working=false;
    const capture=()=>{
      if(document.hidden||working)return;
      working=true;
      command<{image:string;scene:string}>('obs_preview',{}).then(result=>{if(!closed){setFrame(result);setError('');}})
        .catch(reason=>{if(!closed){setError(padError(reason));setPlaying(false);}}).finally(()=>{working=false;});
    };
    capture();
    const timer=setInterval(capture,2500);
    return ()=>{closed=true;clearInterval(timer);};
  },[active,playing,online,command]);
  return <>
    {frame&&playing&&online?<img className="lp-ground-preview" src={frame.image} alt={'OBS program scene '+frame.scene}/>:
      <p>{scene||'Connect OBS in Streamer to show the program scene.'}</p>}
    {error&&<p className="lp-error" role="alert">{error}</p>}
    <button type="button" className="lp-button" disabled={!online} onClick={()=>{setError('');setPlaying(!playing);}}><Radio size={16}/>{playing?'Stop preview':'Start preview'}</button>
  </>;
}

export function GroundDashboard({state,compact,active,operate,moderator,command,replay,overview,separateChat=false,privateInbox=false}:{
  state:PadState;compact:boolean;active:boolean;operate:boolean;moderator:boolean;command:PadCommand;replay:(id:string)=>void;overview:ReactNode;separateChat?:boolean;privateInbox?:boolean;
}){
  const [layout,setLayout]=useState<Panel[]>(initial);
  const [settings,setSettings]=useState(false);
  const dragging=useRef<PanelId|null>(null);
  useEffect(()=>{
    try{
      const raw:unknown=JSON.parse(localStorage.getItem(preference)??'null');
      if(Array.isArray(raw)){
        const items=raw.filter((item):item is Panel=>item&&Object.hasOwn(panels,item.id)&&typeof item.visible==='boolean'&&typeof item.wide==='boolean');
        setLayout([...new Map([...items,...initial.filter(panel=>!items.some(item=>item.id===panel.id))].map(item=>[item.id,item])).values()]);
      }
    }catch{}
  },[]);
  function update(next:Panel[]){
    setLayout(next);
    try{localStorage.setItem(preference,JSON.stringify(next));}catch{}
  }
  function move(from:PanelId,to:PanelId){
    if(from===to)return;
    const rows=layout.slice();
    const source=rows.findIndex(item=>item.id===from),target=rows.findIndex(item=>item.id===to);
    if(source<0||target<0)return;
    rows.splice(target,0,rows.splice(source,1)[0]);update(rows);
  }
  const available=layout.filter(panel=>(!moderator||panel.id!=='preview')&&(!separateChat||panel.id!=='chat'));
  const shown=available.filter(panel=>panel.visible);
  return <section className="lp-ground" aria-label="Stream dashboard">
    <div className="lp-ground-heading">{!compact&&<h2>Stream dashboard</h2>}
      <button type="button" className="lp-button" onClick={()=>setSettings(true)}><Settings2 size={17}/>Layout</button>
    </div>
    <div className="lp-ground-grid">
      {shown.map(panel=><section key={panel.id} className="lp-panel lp-ground-panel" data-width={panel.wide?'full':'half'}
        onDragOver={event=>{if(dragging.current)event.preventDefault();}}
        onDrop={event=>{event.preventDefault();if(dragging.current)move(dragging.current,panel.id);dragging.current=null;}}>
        <header><h3>{panel.id==='chat'?<MessageCircle size={18}/>:panel.id==='overview'?<LayoutDashboard size={18}/>:<Activity size={18}/>} {panels[panel.id]}</h3>
          {!compact&&<button type="button" className="lp-icon lp-ground-grip" draggable title="Drag to reorder" aria-label={'Drag '+panels[panel.id]}
            onClick={()=>setSettings(true)} onDragStart={event=>{dragging.current=panel.id;event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',panel.id);}}
            onDragEnd={()=>{dragging.current=null;}}><GripVertical size={17}/></button>}
        </header>
        {(panel.id==='activity'||panel.id==='extra')&&<StreamFeed state={state} secondary={panel.id==='extra'} operate={operate} replay={replay}/>}
        {panel.id==='chat'&&<MultiChat state={state} composer={moderator?undefined:{operate,command}} privateInbox={privateInbox}
          feature={state.featured_question&&(!moderator||state.featured_question.paired_moderators)?{operate,command,compact}:undefined}/>}
        {panel.id==='overview'&&overview}
        {panel.id==='preview'&&<ProgramPreview active={active} online={state.obs.status==='connected'} scene={state.obs.scene} command={command}/>}
      </section>)}
    </div>
    {!shown.length&&<p>Choose panels in Layout.</p>}
    {state.feed?.providers.length? <details className="lp-ground-providers"><summary>Feed connections</summary>
      {state.feed.providers.map(provider=><p key={provider.provider}><strong>{label(provider.provider)}</strong> {label(provider.status)}
        {provider.activity_status?' · Activity: '+label(provider.activity_status):''}{provider.chat_status?' · Chat: '+label(provider.chat_status):''}</p>)}
    </details>:null}
    {settings&&<LaunchpadDialog title="Dashboard layout" onClose={()=>setSettings(false)} compact={compact}>
      <div className="lp-ground-layout">{available.map((panel,i)=>{
        return <div key={panel.id}>
          <label><input type="checkbox" checked={panel.visible} onChange={event=>update(layout.map(item=>item.id===panel.id?{...item,visible:event.target.checked}:item))}/>{panels[panel.id]}</label>
          <div className="lp-actions">
            <button type="button" className="lp-button" onClick={()=>update(layout.map(item=>item.id===panel.id?{...item,wide:!item.wide}:item))} aria-label={panels[panel.id]+' width'}>{panel.wide?'Full width':'Half width'}</button>
            <button type="button" className="lp-icon" disabled={i===0} aria-label={'Move '+panels[panel.id]+' up'} onClick={()=>move(panel.id,available[i-1].id)}><ArrowUp size={16}/></button>
            <button type="button" className="lp-icon" disabled={i===available.length-1} aria-label={'Move '+panels[panel.id]+' down'} onClick={()=>move(panel.id,available[i+1].id)}><ArrowDown size={16}/></button>
          </div>
        </div>;
      })}</div>
    </LaunchpadDialog>}
  </section>;
}
