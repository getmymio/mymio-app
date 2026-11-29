'use client';

import {useState,type FormEvent} from 'react';
import {Radio} from 'lucide-react';
import {padRequest} from './launchpad-connection';
import {padError,type PadCommand,type PadTwitchStatus} from './launchpad-types';

type TwitchChannel={title:string;category_id:string;category_name:string;display_name:string;login:string};
type TwitchStream={live:boolean;viewer_count:number;title:string;thumbnail_url:string|null;started_at:string|null};
type Choice={id:string;title:string;votes?:number;users?:number};
type Poll={id:string;title:string;status:string;choices:Choice[]};
type Prediction={id:string;title:string;status:string;outcomes:Choice[]};
type Ads={snooze_count:number;snooze_refresh_at:number;next_ad_at:number};
type Reply={message?:string;channel?:TwitchChannel|null;categories?:{id:string;name:string}[];stream?:TwitchStream;polls?:Poll[];predictions?:Prediction[];ads?:Ads};
const toolTabs=[['channel','Channel'],['polls','Polls'],['predictions','Predictions'],['ads','Ads'],['commands','StreamElements']] as const;
const overlayActions=[['pause','Pause'],['unpause','Resume'],['mute','Mute'],['unmute','Unmute'],['skip','Skip']] as const;
type Tab=typeof toolTabs[number][0];
const when=(value:number)=>value?new Date(value*1000).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'—';

export function GroundTwitch({status,desktop,operate,moderator,command}:{status:PadTwitchStatus;desktop:boolean;operate:boolean;moderator:boolean;command:PadCommand}){
  const [access,setAccess]=useState('');
  const [tab,setTab]=useState<Tab>('channel');
  const [busy,setBusy]=useState(false);
  const [reply,setReply]=useState<{message:string;error?:boolean}|null>(null);
  const [data,setData]=useState<Reply>({});
  const [categoryQuery,setCategoryQuery]=useState('');
  const [category,setCategory]=useState('');
  const [verb,setVerb]=useState<'add'|'edit'|'remove'>('add');
  const capabilities=status.capabilities??{};
  const channel=typeof status.channel?.login==='string'&&/^[a-z0-9_]{1,32}$/i.test(status.channel.login)?status.channel.login:'';
  const selected=moderator&&(tab==='ads'||tab==='commands')?'channel':tab;
  const updateData=(response:Reply)=>setData(previous=>({...previous,...response}));

  async function changeConnection(connect:boolean){
    if(!operate||busy)return;
    setBusy(true);setReply(null);
    try{
      const result=await padRequest<PadTwitchStatus>('twitch',connect?{token:access}:{},connect?'PUT':'DELETE');
      setAccess('');setData({});setCategory('');
      setReply({message:result.connected?'Twitch connected.':'Twitch disconnected.'});
    }catch(error){setReply({message:padError(error),error:true});}finally{setBusy(false);}
  }
  async function invoke(operation:string,parameters:Record<string,unknown>={},write=false){
    if(busy||!status.connected||write&&!operate)return;
    setBusy(true);setReply(null);
    try{
      const result=await command<Reply>(operation,parameters);
      updateData(result);
      if(result.message)setReply({message:result.message});
      if(operation==='twitch_channel')setCategory(result.channel?.category_id??'');
      if(operation==='twitch_update_channel'){
        const current=await command<Reply>('twitch_channel',{});
        updateData(current);setCategory(current.channel?.category_id??'');
      }
    }catch(error){setReply({message:padError(error),error:true});}finally{setBusy(false);}
  }
  function engage(event:FormEvent<HTMLFormElement>,poll:boolean){
    event.preventDefault();
    const fields=new FormData(event.currentTarget);
    const choiceKey=poll?'choices':'outcomes';
    const choices=String(fields.get('choices')??'').split('\n').map(value=>value.trim()).filter(Boolean);
    const points=Number(fields.get('points'));
    void invoke(poll?'twitch_create_poll':'twitch_create_prediction',{
      title:String(fields.get('title')??''),[choiceKey]:choices,duration:Number(fields.get('duration')),
      ...(poll&&points?{points_per_vote:points}:{}),
    },true);
  }

  return <section className="lp-panel lp-twitch" aria-label="Twitch tools">
    <header><h3><Radio size={19}/> Twitch tools</h3><span>{status.connected?(channel?'@'+channel:'Connected'):'Disconnected'}</span></header>
    {!status.connected&&<>
      {desktop?<form className="lp-ground-compose" onSubmit={event=>{event.preventDefault();void changeConnection(true);}}>
        <label>Twitch user access token<input value={access} onChange={event=>setAccess(event.target.value)} type="password" autoComplete="off" maxLength={1024} required/></label>
        <button type="submit" className="lp-primary" disabled={!operate||busy||!access.trim()}>{busy?'Connecting…':'Connect Twitch'}</button>
      </form>:<p>Connect the Twitch channel from Launchpad on the streaming computer.</p>}
      {desktop&&<p>Use the channel owner’s user token. Its scopes decide which tools are enabled. The token stays in memory.
        {' '}<a className="lp-link" href="https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/" target="_blank" rel="noreferrer">Twitch token setup</a></p>}
    </>}
    {status.connected&&<>
      <div className="lp-segments" aria-label="Twitch tool">
        {toolTabs.filter(([id])=>!moderator||id!=='ads'&&id!=='commands').map(([id,name])=><button type="button" key={id} aria-pressed={selected===id} onClick={()=>{setTab(id);setReply(null);}}>{name}</button>)}
      </div>
      {selected==='channel'&&<div className="lp-ground-stack">
        <div className="lp-actions">
          <button type="button" className="lp-button" disabled={busy} onClick={()=>void invoke('twitch_channel')}>Load channel settings</button>
          <button type="button" className="lp-button" disabled={busy||!capabilities.stream_preview} onClick={()=>void invoke('twitch_stream')}>Refresh stream status</button>
          {channel&&<a className="lp-link" href={`https://www.twitch.tv/${channel}`} target="_blank" rel="noreferrer">Watch on Twitch</a>}
        </div>
        {data.stream&&<div>{data.stream.live?<><strong>{data.stream.title}</strong><p>{data.stream.viewer_count} watching · Twitch snapshot</p>
          {data.stream.thumbnail_url&&<img className="lp-ground-preview" src={data.stream.thumbnail_url} alt="Recent Twitch broadcast thumbnail" referrerPolicy="no-referrer"/>}</>:<p>Channel is offline.</p>}</div>}
        {data.channel&&<form className="lp-ground-stack" key={data.channel.title+data.channel.category_id} onSubmit={event=>{
          event.preventDefault();const title=String(new FormData(event.currentTarget).get('title')??'').trim();
          const category_id=category!==data.channel?.category_id&&category?category:undefined;
          if(title===data.channel?.title&&!category_id)return;
          void invoke('twitch_update_channel',{...(title?{title}:{}),...(category_id?{category_id}:{})},true);
        }}>
          <label>Stream title<input name="title" defaultValue={data.channel.title} maxLength={140} required disabled={moderator||!capabilities.channel_settings}/></label>
          <label>Category<select value={category} disabled={moderator||!capabilities.channel_settings} onChange={event=>setCategory(event.target.value)}>
            {!(data.categories??[]).some(item=>item.id===data.channel?.category_id)&&<option value={data.channel.category_id}>{data.channel.category_name||'Current category'}</option>}
            {(data.categories??[]).map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          {!moderator&&capabilities.channel_settings&&<>
            <div className="lp-ground-compose"><label>Find a category<input value={categoryQuery} onChange={event=>setCategoryQuery(event.target.value)} maxLength={100}/></label>
              <button type="button" className="lp-button" disabled={busy||!categoryQuery.trim()} onClick={()=>void invoke('twitch_search_categories',{query:categoryQuery})}>Search</button></div>
            <button type="submit" className="lp-primary" disabled={!operate||busy}>Save channel settings</button>
          </>}
          {!capabilities.channel_settings&&!moderator&&<p>The token needs permission to manage broadcast settings.</p>}
        </form>}
      </div>}
      {(selected==='polls'||selected==='predictions')&&(()=>{
        const poll=selected==='polls';
        const canRead=poll?capabilities.polls_read:capabilities.predictions_read;
        const canManage=poll?capabilities.polls_manage:capabilities.predictions_manage;
        const loaded=poll?data.polls:data.predictions;
        return <div className="lp-ground-stack" key={selected}>
          <button type="button" className="lp-button" disabled={busy||!canRead} onClick={()=>void invoke(poll?'twitch_polls':'twitch_predictions')}>Refresh {selected}</button>
          {!canRead&&!canManage&&<p>The token needs Twitch {selected} permissions. The channel must be eligible to use Twitch {selected}.</p>}
          {loaded?.length===0&&<p>No {selected} found.</p>}
          {poll?(data.polls??[]).map(row=><article className="lp-ground-engagement" key={row.id}>
            <strong>{row.title}</strong><p>{row.status.toLowerCase()} · {row.choices.map(choice=>choice.title+' '+(choice.votes??0)).join(' · ')}</p>
            {row.status==='ACTIVE'&&canManage&&<button type="button" className="lp-button" disabled={!operate||busy}
              onClick={()=>void invoke('twitch_end_poll',{id:row.id,status:'TERMINATED'},true)}>End poll</button>}
          </article>):(data.predictions??[]).map(row=><article className="lp-ground-engagement" key={row.id}>
            <strong>{row.title}</strong><p>{row.status.toLowerCase()} · {row.outcomes.map(outcome=>outcome.title+' '+(outcome.users??0)).join(' · ')}</p>
            {canManage&&(row.status==='ACTIVE'||row.status==='LOCKED')&&<div className="lp-ground-stack">
              <div className="lp-actions">
                {row.status==='ACTIVE'&&<button type="button" className="lp-button" disabled={!operate||busy}
                  onClick={()=>void invoke('twitch_end_prediction',{id:row.id,status:'LOCKED'},true)}>Lock entries</button>}
                <button type="button" className="lp-button lp-danger" disabled={!operate||busy}
                  onClick={()=>void invoke('twitch_end_prediction',{id:row.id,status:'CANCELED'},true)}>Cancel prediction</button>
              </div>
              {row.status==='LOCKED'&&<form className="lp-ground-compose" onSubmit={event=>{
                event.preventDefault();const winner=new FormData(event.currentTarget).get('winner');
                if(winner)void invoke('twitch_end_prediction',{id:row.id,status:'RESOLVED',winning_outcome_id:winner},true);
              }}>
                <label>Winning outcome<select name="winner" defaultValue="" required><option value="">Choose winner</option>
                  {row.outcomes.map(option=><option key={option.id} value={option.id}>{option.title}</option>)}</select></label>
                <button type="submit" className="lp-primary" disabled={!operate||busy}>Resolve</button>
              </form>}
            </div>}
          </article>)}
          {canManage&&<details><summary>{poll?'New poll':'New prediction'}</summary><form className="lp-ground-stack" onSubmit={event=>engage(event,poll)}>
            <label>Question<input name="title" maxLength={poll?60:45} required/></label>
            <label>{poll?'Choices':'Outcomes'} <small>One per line</small><textarea name="choices" rows={3} maxLength={260} required/></label>
            <label>Duration in seconds<input name="duration" type="number" min={poll?15:1} max={1800} defaultValue={60} required/></label>
            {poll&&<label>Optional channel points per extra vote<input name="points" type="number" min={1} max={1000000}/></label>}
            <button type="submit" className="lp-primary" disabled={!operate||busy}>{poll?'Start poll':'Start prediction'}</button>
          </form></details>}
        </div>;
      })()}
      {selected==='ads'&&<div className="lp-ground-stack">
        <div className="lp-actions">
          <button type="button" className="lp-button" disabled={busy||!capabilities.ads_read} onClick={()=>void invoke('twitch_ads')}>Refresh ad schedule</button>
          <button type="button" className="lp-primary" disabled={!operate||busy||!capabilities.ads_manage||data.ads?.snooze_count===0}
            onClick={()=>void invoke('twitch_snooze_ad',{},true)}>Snooze next ad</button>
        </div>
        {data.ads&&<p>Next ad {when(data.ads.next_ad_at)} · {data.ads.snooze_count} snoozes remaining</p>}
        {!capabilities.ads_manage&&<p>The Twitch token needs permission to manage ads to snooze.</p>}
      </div>}
      {selected==='commands'&&<div className="lp-ground-stack">
        <details open><summary>StreamElements overlay alerts</summary>
          <p>Enable the <code>!alerts</code> default command in StreamElements Chatbot to control your hosted overlays from here. The bot confirms each action in Twitch chat.</p>
          <div className="lp-actions">{overlayActions.map(([action,label])=><button key={action} type="button" className="lp-button"
            disabled={!operate||busy||!capabilities.chat_send} onClick={()=>void invoke('se_alert',{verb:action},true)}>{label}</button>)}</div>
        </details>
        <details><summary>Manage bot commands</summary><form className="lp-ground-stack" onSubmit={event=>{
        event.preventDefault();const fields=new FormData(event.currentTarget);
        void invoke('se_command',{verb,name:String(fields.get('name')??''),...(verb!=='remove'?{response:String(fields.get('response')??'')}: {})},true);
      }}>
        <p>Use the connected Twitch channel to manage StreamElements custom commands. Check the bot’s reply in chat to confirm the change.</p>
        <label>Action<select value={verb} onChange={event=>setVerb(event.target.value as typeof verb)}>
          <option value="add">Add command</option><option value="edit">Edit response</option><option value="remove">Remove command</option>
        </select></label>
        <label>Command name<input name="name" placeholder="!schedule" maxLength={33} pattern="!?[A-Za-z0-9_\-]{1,32}" required/></label>
        {verb!=='remove'&&<label>Response<input name="response" maxLength={420} required/></label>}
        <button type="submit" className="lp-primary" disabled={!operate||busy||!capabilities.chat_send}>Send command change</button>
      </form></details>
      {!capabilities.chat_send&&<p>The Twitch token needs permission to send chat messages.</p>}
      </div>}
      {desktop&&<button type="button" className="lp-link lp-twitch-disconnect" disabled={!operate||busy} onClick={()=>void changeConnection(false)}>Disconnect Twitch</button>}
    </>}
    {reply&&<p role={reply.error?'alert':'status'} className={reply.error?'lp-error':undefined}>{reply.message}</p>}
  </section>;
}
