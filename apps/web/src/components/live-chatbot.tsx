'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent,type KeyboardEvent,type ReactNode} from 'react';
import {Bot,Inbox,Link2,LoaderCircle,RefreshCw,ShieldCheck,SlidersHorizontal} from 'lucide-react';
import {ChatDialog} from './chat-dialog';
import './live-chatbot.css';

const platforms=['twitch','kick','youtube'] as const;
type Platform=typeof platforms[number];
type RewardPlatform=Exclude<Platform,'youtube'>;
const names={twitch:'Twitch',kick:'Kick',youtube:'YouTube'};
const help={
  twitch:'https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/',
  kick:'https://docs.kick.com/getting-started/generating-tokens-oauth2-flow',
  youtube:'https://developers.google.com/youtube/v3/guides/authentication',
};
type Tab='setup'|'moderation'|'review'|'tools';
type Settings={revision:number;enabled:boolean;platforms:Platform[];persona_replies:boolean;command:string;mentions:boolean;review_replies:boolean;
  cooldown_seconds:number;flag_links:boolean;flag_caps:boolean;flag_repeats:boolean;banned_phrases:string[];delete_flagged:boolean;twitch_reward_id:string;kick_reward_id:string};
type Provider={connected:boolean;channel?:{id:string;login?:string}|null;capabilities?:Record<string,boolean>;
  events?:{status?:string;chat?:boolean;redemptions?:boolean;message?:string;transport?:'streaming'|'polling'|null};chat_source?:string;reward_error?:string|null;
  message?:string;video_id?:string|null};
type ReviewAction='approve'|'dismiss'|'delete'|'timeout'|'ban'|'fulfill'|'refund';
type Item={id:string;kind:'moderation'|'reply'|'reward';status:'pending'|'posted'|'working';platform:Platform;user:string;original:string;text:string;reason:string;created_at:string;
  event?:{user_id?:string}};
type RecentMessage=Pick<Item,'id'|'platform'|'user'|'original'|'created_at'>;
type Snapshot={settings:Settings;providers:Record<Platform,Provider>;pending:number;items:Item[];recent?:RecentMessage[];message?:string|null};
type Reward={id:string;title:string;cost:number;can_manage?:boolean;is_enabled?:boolean;is_paused?:boolean;enabled?:boolean;paused?:boolean};
type Flash={text:string;error?:boolean};
type Run=<T>(key:string,task:()=>Promise<T>,success?:(result:T)=>void)=>Promise<void>;
const draftKey='mymio:live-chatbot:draft:v1';

export async function chatBotRequest<T>(path:string,method='GET',data?:unknown,signal?:AbortSignal):Promise<T>{
  const timeout=AbortSignal.timeout(18000);
  const response=await fetch(path,{method,cache:'no-store',credentials:'same-origin',
    headers:{'X-Mymio-Launchpad':'1',...(data===undefined?{}:{'Content-Type':'application/json'})},
    body:data===undefined?undefined:JSON.stringify(data),signal:signal?AbortSignal.any([signal,timeout]):timeout});
  const value=await response.json().catch(()=>null);
  if(!response.ok){
    const detail=value?.detail;
    if(typeof detail==='string')throw new Error(detail);
    if(Array.isArray(detail)&&typeof detail[0]?.msg==='string')throw new Error(detail[0].msg.replace(/^Value error, /,''));
    throw new Error('Mymio could not complete this request. Check the connection and try again.');
  }
  return value as T;
}

function savedDraft(settings:Settings){
  try{
    const draft=JSON.parse(sessionStorage.getItem(draftKey)??'null');
    if(draft&&Number.isInteger(draft.revision)&&Array.isArray(draft.platforms)&&Array.isArray(draft.banned_phrases)&&typeof draft.command==='string'){
      return {...settings,...draft,platforms:draft.platforms.filter((id:Platform)=>platforms.includes(id))} as Settings;
    }
  }catch{/* A new session starts from saved settings. */}
  return settings;
}

function issue(error:unknown){
  if(error instanceof DOMException&&error.name==='TimeoutError')return 'Mymio could not confirm the action. Check the channel before trying again.';
  return error instanceof Error?error.message:'Chat bot could not finish this action.';
}

function canBan(provider?:Provider){
  return Boolean(provider?.capabilities?.chat_ban||provider?.capabilities?.moderation_ban||provider?.capabilities?.ban);
}

function Switch({checked,onChange,children,disabled=false}:{checked:boolean;onChange:(next:boolean)=>void;children:ReactNode;disabled?:boolean}){
  return <label className="chatbot-switch"><input type="checkbox" checked={checked} disabled={disabled} onChange={event=>onChange(event.target.checked)}/><span>{children}</span></label>;
}

function Connection({platform,provider,selected,disabled,change,run,onChanged}:{platform:Platform;provider:Provider;selected:boolean;disabled:boolean;
  change:(use:boolean)=>void;run:Run;onChanged:()=>void}){
  const [token,setToken]=useState(''),[video,setVideo]=useState('');
  const platformName=names[platform];
  const youtubeReceiving=platform==='youtube'&&provider.events?.status==='connected';
  const ready=provider.events?.chat||platform==='kick'&&provider.chat_source==='connected'||youtubeReceiving;
  let receiving='Receiving chat';
  if(youtubeReceiving&&provider.events?.transport==='streaming')receiving='Receiving chat as it arrives.';
  if(youtubeReceiving&&provider.events?.transport==='polling')receiving='Checking periodically for new chat messages.';
  const category=[provider.capabilities?.chat_send&&'Post messages',provider.capabilities?.chat_delete&&'Delete messages',canBan(provider)&&'Timeouts and bans',
    provider.capabilities?.rewards_read&&'Read rewards',provider.capabilities?.rewards_manage&&'Manage rewards'].filter(Boolean);
  const channel=provider.channel?.login||'Connected account';
  function connect(event:FormEvent){
    event.preventDefault();
    void run('connect-'+platform,()=>chatBotRequest<Provider>('/api/launchpad/'+platform,'PUT',{
      token:token.trim(),...(platform==='youtube'&&video.trim()?{video_id:video.trim()}:{})}),()=>{setToken('');onChanged();});
  }
  return <div className="chatbot-connection">
    <div className="chatbot-card-heading"><div><h4>{platformName}</h4><p>{provider.connected?channel:'Disconnected'}</p></div>
      <Switch checked={selected} onChange={change}>Use {platformName}</Switch></div>
    <details open={!provider.connected&&selected}>
      <summary>{provider.connected?'Connection and permissions':'Connect '+platformName}</summary>
      {platform==='kick'&&<p>Connect StreamElements chat in Streamer → Connections for incoming Kick messages. The connected Kick account must match that channel.</p>}
      {provider.connected?<div className="chatbot-stack">
        <p>{ready?receiving:provider.events?.message||provider.message||(platform==='kick'?'Waiting for StreamElements chat':'Chat starts when you turn on the bot for this channel.')}</p>
        {provider.reward_error&&<p className="notice error-text">{provider.reward_error}</p>}
        <p>{category.length?category.join(' · '):'This access token has no chat controls enabled.'}</p>
        <button type="button" className="button" disabled={disabled} onClick={()=>void run('disconnect-'+platform,()=>chatBotRequest<Provider>('/api/launchpad/'+platform,'DELETE'),onChanged)}>Disconnect {platformName}</button>
      </div>:<form className="chatbot-stack" onSubmit={connect}>
        <label>{platformName} user access token<input type="password" value={token} onChange={event=>setToken(event.target.value)} autoComplete="off" maxLength={4096} required/></label>
        {platform==='youtube'&&<label>Live video ID <small>Optional</small><input value={video} onChange={event=>setVideo(event.target.value)} maxLength={25} placeholder="Find my active broadcast automatically"/></label>}
        <p>The token stays in memory while Mymio is running. <a href={help[platform]} target="_blank" rel="noreferrer">Get a {platformName} user token</a></p>
        <button className="button primary" type="submit" disabled={disabled||!token.trim()}>Connect {platformName}</button>
      </form>}
    </details>
  </div>;
}

function RewardPicker({platform,provider,value,update,run,disabled}:{platform:RewardPlatform;provider:Provider;value:string;update:(next:string)=>void;run:Run;disabled:boolean}){
  const [rewards,setRewards]=useState<Reward[]|null>(null);
  const channel=provider.channel?.id;
  useEffect(()=>setRewards(null),[channel]);
  function create(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const form=event.currentTarget,fields=new FormData(form);
    const payload={title:String(fields.get('title')??'').trim(),cost:Number(fields.get('cost')),prompt:String(fields.get('prompt')??'').trim()};
    if(!payload.title)return;
    void run('create-reward-'+platform,()=>chatBotRequest<{reward:Reward}>(`/api/chatbot/live/${platform}/rewards`,'POST',payload),result=>{
      setRewards(current=>[...(current??[]).filter(row=>row.id!==result.reward.id),result.reward]);update(result.reward.id);form.reset();
    });
  }
  return <article className="chatbot-connection">
    <h4>{names[platform]} Channel Points</h4>
    <p>Choose the reward viewers use to ask a question. Replies go to Review before they are posted.</p>
    <div className="chatbot-inline-form"><label>{names[platform]} persona reward<select value={value} onChange={event=>update(event.target.value)}>
      <option value="">Off</option>{value&&!rewards?.some(row=>row.id===value)&&<option value={value}>Saved reward</option>}
      {rewards?.map(row=><option key={row.id} value={row.id} disabled={row.can_manage===false||(row.is_enabled??row.enabled)===false||(row.is_paused??row.paused)===true}>
        {row.title} · {row.cost.toLocaleString()} points{row.can_manage===false?' · From another app':''}
      </option>)}
    </select></label>
    <button type="button" className="button" disabled={disabled||!provider.capabilities?.rewards_read} onClick={()=>void run('load-rewards-'+platform,
      ()=>chatBotRequest<{rewards:Reward[]}>(`/api/chatbot/live/${platform}/rewards`),result=>setRewards(result.rewards))}>Load rewards</button></div>
    {!provider.capabilities?.rewards_read&&<p>Connect {names[platform]} with reward permissions to load its rewards.</p>}
    {rewards?.length===0&&<p>No rewards are available. Create one below.</p>}
    {provider.capabilities?.rewards_manage&&<details><summary>Create a persona reward</summary>
      <form className="chatbot-stack" onSubmit={create}>
        <label>Reward name<input name="title" placeholder="Ask my AI persona" required maxLength={45}/></label>
        <label>Points cost<input name="cost" type="number" min={1} max={1000000} defaultValue={500} required/></label>
        <label>What viewers should enter<input name="prompt" defaultValue="What would you like to ask?" maxLength={200}/></label>
        <button type="submit" className="button" disabled={disabled}>Create reward on {names[platform]}</button>
      </form>
    </details>}
  </article>;
}

const labels:Record<ReviewAction,string>={approve:'Post reply',dismiss:'Dismiss',delete:'Delete message',timeout:'Timeout for 5 minutes',ban:'Ban viewer',fulfill:'Mark fulfilled',refund:'Refund points'};
const kindNames={reply:'Persona reply',reward:'Reward reply',moderation:'Flagged message'};

function ReviewInbox({snapshot,disabled,run,refresh,changed}:{snapshot:Snapshot;disabled:boolean;run:Run;refresh:()=>void;changed:(text:string)=>void}){
  const [filter,setFilter]=useState('all'),[confirm,setConfirm]=useState<{id:string;action:ReviewAction}|null>(null);
  const rows=snapshot.items.filter(row=>filter==='all'||row.kind===filter);
  function decide(item:Item,action:ReviewAction){
    if(['ban','refund'].includes(action)&&!(confirm?.id===item.id&&confirm.action===action)){setConfirm({id:item.id,action});return;}
    void run('review-'+item.id,()=>chatBotRequest<{message:string}>(`/api/chatbot/live/review/${encodeURIComponent(item.id)}`,'POST',{action}),result=>{
      setConfirm(null);changed(result.message);refresh();
    });
  }
  function actions(item:Item,provider:Provider):ReviewAction[]{
    if(item.kind==='moderation')return [...(provider.capabilities?.chat_delete?['delete' as const]:[]),
      ...(item.event?.user_id&&canBan(provider)?['timeout' as const,'ban' as const]:[]),'dismiss'];
    if(item.kind==='reply')return [...(provider.capabilities?.chat_send?['approve' as const]:[]),'dismiss'];
    return [...(item.status!=='posted'&&item.text.trim()&&provider.capabilities?.chat_send?['approve' as const]:[]),
      ...(provider.capabilities?.rewards_manage?['fulfill' as const,'refund' as const]:[]),...(item.status!=='posted'?['dismiss' as const]:[])];
  }
  return <div className="chatbot-stack">
    <div className="chatbot-toolbar"><div><h3>Review inbox</h3><p>Read the original message before posting a reply or moderating a viewer.</p></div>
      <div className="chatbot-actions"><label>Type<select value={filter} onChange={event=>setFilter(event.target.value)}>
        <option value="all">All items</option><option value="reply">Persona replies</option><option value="reward">Rewards</option><option value="moderation">Flagged messages</option>
      </select></label><button type="button" className="button" onClick={refresh} disabled={disabled}><RefreshCw size={15}/>Refresh</button></div></div>
    {rows.length===0?<div className="chatbot-empty"><Inbox size={22}/><p>{snapshot.items.length?'No items match this filter.':'New flagged messages and replies waiting for approval will appear here.'}</p></div>:
      <ul className="chatbot-inbox">{rows.map(item=>{
        const provider=snapshot.providers[item.platform];
        const live=provider.connected&&snapshot.settings.enabled&&snapshot.settings.platforms.includes(item.platform);
        const stamp=new Date(item.created_at);
        const verify=confirm?.id===item.id?confirm.action:null;
        return <li key={item.id}>
          <div className="chatbot-card-heading"><div><h4>{item.user||'Viewer'} · {names[item.platform]}</h4><p>{kindNames[item.kind]}{item.status==='posted'?' · Posted to chat':''}</p></div>
            {!Number.isNaN(stamp.getTime())&&<time dateTime={item.created_at}>{stamp.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</time>}</div>
          {item.original&&<blockquote>{item.original}</blockquote>}
          {item.text&&<div className="chatbot-draft"><strong>AI reply</strong><p>{item.text}</p></div>}
          {item.reason&&<p>{item.reason}</p>}
          {!live&&<p>Reconnect and enable {names[item.platform]} to act on this item.</p>}
          {verify?<div className="chatbot-confirm"><strong>{verify==='ban'?`Ban ${item.user||'this viewer'} from ${names[item.platform]} chat?`:`Refund this reward on ${names[item.platform]}?`}</strong>
            <button type="button" className="button danger" disabled={disabled||!live} onClick={()=>decide(item,verify)}>{verify==='ban'?'Confirm ban':'Confirm refund'}</button>
            <button type="button" className="button" disabled={disabled} onClick={()=>setConfirm(null)}>Cancel</button></div>:
            <div className="chatbot-actions">{actions(item,provider).map(action=><button className={'button'+(action==='approve'?' primary':action==='ban'?' danger':'')} type="button" key={action}
              disabled={disabled||item.status==='working'||action!=='dismiss'&&!live} onClick={()=>decide(item,action)}>{labels[action]}</button>)}</div>}
        </li>;
      })}</ul>}
    <details className="chatbot-card"><summary>Recent chat</summary>
      {!snapshot.recent?.length?<p>New messages will appear here from your enabled channels.</p>:
        <ul className="chatbot-inbox chatbot-recent">{snapshot.recent.slice(0,25).map(item=><li key={item.id}>
          <div className="chatbot-card-heading"><h4>{item.user||'Viewer'} · {names[item.platform]}</h4><button type="button" className="button" disabled={disabled}
            onClick={()=>void run('flag-'+item.id,()=>chatBotRequest<{message?:string}>(`/api/chatbot/live/flag/${encodeURIComponent(item.id)}`,'POST'),result=>{
              setFilter('moderation');changed(result.message??'Message added to Review.');refresh();
            })}>Review message</button></div>
          <p>{item.original}</p>
        </li>)}</ul>}
    </details>
  </div>;
}

function ChannelActions({snapshot,disabled,run,changed,moderation=false}:{snapshot:Snapshot;disabled:boolean;run:Run;changed:(text:string)=>void;moderation?:boolean}){
  const choices=snapshot.settings.enabled?snapshot.settings.platforms.filter(id=>snapshot.providers[id].connected&&
    (moderation?canBan(snapshot.providers[id]):snapshot.providers[id].capabilities?.chat_send)):[];
  const [selected,setSelected]=useState<Platform>('twitch');
  const platform=choices.includes(selected)?selected:choices[0];
  const [text,setText]=useState('');
  function send(event:FormEvent){
    event.preventDefault();
    if(!platform||!text.trim())return;
    const data=moderation?{platform,identifier:text.trim(),action:'unban'}:{platform,message:text.trim()};
    void run(moderation?'manual-unban':'manual-send',()=>chatBotRequest<{message:string}>(`/api/chatbot/live/${moderation?'moderation':'send'}`,'POST',data),result=>{
      setText('');changed(result.message);
    });
  }
  return <details className="chatbot-card"><summary>{moderation?'Undo a timeout or ban':'Post a message as your channel'}</summary>
    {!platform?<p>Save an enabled channel with {moderation?'ban':'chat write'} permission to use this control.</p>:
      <form className="chatbot-inline-form" onSubmit={send}>
        <label>Channel<select value={platform} onChange={event=>setSelected(event.target.value as Platform)}>{choices.map(id=><option key={id} value={id}>{names[id]}</option>)}</select></label>
        <label>{moderation?platform==='youtube'?'Ban ID':'Viewer ID':'Chat message'}<input required value={text} onChange={event=>setText(event.target.value)} maxLength={moderation?512:200}/></label>
        <button className="button" type="submit" disabled={disabled||!text.trim()}>{moderation?'Lift ban':'Post to '+names[platform]}</button>
      </form>}
  </details>;
}

export function LiveChatbot({online,personaReady,cloudbot}:{online:boolean;personaReady?:boolean;cloudbot?:ReactNode}){
  const [open,setOpen]=useState(false),[tab,setTab]=useState<Tab>('setup'),[snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [draft,setDraft]=useState<Settings|null>(null),[pending,setPending]=useState(''),[flash,setFlash]=useState<Flash|null>(null);
  const current=useRef(''),loadId=useRef(0),loadAbort=useRef<AbortController|null>(null),currentSaved=useRef<Settings|null>(null);
  const dirty=Boolean(snapshot&&draft&&JSON.stringify(snapshot.settings)!==JSON.stringify(draft));
  const stale=Boolean(snapshot&&draft&&snapshot.settings.revision!==draft.revision);
  const editable=online&&!pending;
  const complete=useCallback((text:string)=>setFlash({text}),[]);
  const refresh=useCallback(async(silent=false)=>{
    const id=++loadId.current;
    loadAbort.current?.abort();
    const controller=new AbortController();loadAbort.current=controller;
    try{
      const value=await chatBotRequest<Snapshot>('/api/chatbot/live','GET',undefined,controller.signal);
      if(id!==loadId.current)return;
      const previous=currentSaved.current;
      currentSaved.current=value.settings;
      setSnapshot(value);
      if(!previous)setDraft(savedDraft(value.settings));
      else if(previous.revision!==value.settings.revision)setDraft(draft=>JSON.stringify(draft)===JSON.stringify(previous)?value.settings:draft);
    }catch(error){if(id===loadId.current&&!controller.signal.aborted&&!silent)setFlash({text:issue(error),error:true});}
  },[]);
  const run:Run=async(key,task,success)=>{
    if(!online||current.current)return;
    current.current=key;setPending(key);setFlash(null);
    loadAbort.current?.abort();loadId.current++;
    try{success?.(await task());}
    catch(error){setFlash({text:issue(error),error:true});}
    finally{current.current='';setPending('');}
  };
  useEffect(()=>{
    if(!open||!online)return;
    void refresh();
    const timer=setInterval(()=>{if(!document.hidden&&!current.current)void refresh(true);},6000);
    return()=>{clearInterval(timer);loadAbort.current?.abort();};
  },[open,online,refresh]);
  useEffect(()=>{
    if(!draft||!snapshot)return;
    try{if(dirty)sessionStorage.setItem(draftKey,JSON.stringify(draft));else sessionStorage.removeItem(draftKey);}catch{/* Draft remains in this window. */}
  },[draft,snapshot,dirty]);
  const update=(patch:Partial<Settings>)=>setDraft(value=>value?{...value,...patch}:value);
  function save(){
    if(!draft||stale||!dirty)return;
    if(draft.enabled&&!draft.platforms.length){setFlash({text:'Choose at least one channel to turn on the bot.',error:true});return;}
    if(!/^![a-zA-Z0-9_-]{1,24}$/.test(draft.command)){setFlash({text:'Start the question command with ! and use up to 24 letters, numbers, dashes or underscores.',error:true});return;}
    if(!Number.isInteger(draft.cooldown_seconds)||draft.cooldown_seconds<10||draft.cooldown_seconds>900){setFlash({text:'Choose a reply cooldown from 10 to 900 seconds.',error:true});return;}
    if(draft.banned_phrases.length>60||draft.banned_phrases.some(phrase=>phrase.length>80)){
      setFlash({text:'Use up to 60 blocked phrases, with a maximum of 80 characters each.',error:true});return;
    }
    void run('save',()=>chatBotRequest<Snapshot>('/api/chatbot/live','PUT',draft),value=>{
      currentSaved.current=value.settings;setSnapshot(value);setDraft(value.settings);complete('Chat bot settings saved.');
    });
  }
  const tabs:{id:Tab;name:string;icon:typeof Bot}[]=[{id:'setup',name:'Setup',icon:SlidersHorizontal},{id:'moderation',name:'Moderation',icon:ShieldCheck},
    {id:'review',name:'Review',icon:Inbox},...(cloudbot?[{id:'tools' as const,name:'Chat tools',icon:Bot}]:[])];
  const editing=tab==='setup'||tab==='moderation';
  function switchTab(event:KeyboardEvent<HTMLButtonElement>,index:number){
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
    event.preventDefault();
    const i=event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;
    setTab(tabs[i].id);document.getElementById('live-chatbot-tab-'+tabs[i].id)?.focus();
  }
  return <>
    <button type="button" className="button" aria-haspopup="dialog" onClick={()=>{setFlash(null);setOpen(true);}}><Bot size={15}/>Chat bot{Boolean(snapshot?.pending)&&<span className="chatbot-count">{snapshot?.pending}</span>}</button>
    {open&&<ChatDialog id="live-chatbot" title="Chat bot" description="Connect your stream chat, choose when your persona replies, and review activity." closeLabel="Close Chat bot" onClose={()=>{if(!current.current)setOpen(false);}}>
      {!online?<p role="status">Start Mymio Live to connect chat.</p>:!snapshot||!draft?<div className="chatbot-empty">
        {flash?<><p role="alert">{flash.text}</p><button type="button" className="button" onClick={()=>void refresh()}>Retry</button></>:<p role="status"><LoaderCircle size={16} className="spin"/> Loading chat bot…</p>}
      </div>:<div className="chatbot-dialog-body">
        <div className="chatbot-tabs" role="tablist" aria-label="Chat bot settings">{tabs.map(({id,name,icon:Icon},i)=><button className="button" type="button" role="tab" id={'live-chatbot-tab-'+id}
          key={id} aria-selected={id===tab} aria-controls={'live-chatbot-content-'+id} tabIndex={id===tab?0:-1} onClick={()=>setTab(id)} onKeyDown={event=>switchTab(event,i)}>
          <Icon size={15}/>{name}{id==='review'&&snapshot.pending>0&&<span className="chatbot-count">{snapshot.pending}</span>}
        </button>)}</div>
        {flash&&<p className={flash.error?'notice error-text':'live-inline-success'} role={flash.error?'alert':'status'}>{flash.text}</p>}
        {snapshot.message&&<p className="notice" role="status">{snapshot.message}</p>}
        <div className="chatbot-stack" role="tabpanel" aria-labelledby={'live-chatbot-tab-'+tab} id={'live-chatbot-content-'+tab}>
          {tab==='setup'&&<fieldset className="chatbot-edit" disabled={!editable}>
            <section className="chatbot-card chatbot-toolbar"><div><h3>Go live in chat</h3><p>{snapshot.settings.enabled?'The bot is on for '+(snapshot.settings.platforms.map(id=>names[id]).join(', ')||'no channels')+'.':'The bot is off. Connect a channel and save your settings to start.'}</p></div>
              <Switch checked={draft.enabled} onChange={enabled=>update({enabled})}>Enable chat bot</Switch></section>
            <section className="chatbot-card"><h3>Channels</h3><div className="chatbot-connections">{platforms.map(platform=><Connection key={platform} platform={platform} provider={snapshot.providers[platform]}
              selected={draft.platforms.includes(platform)} disabled={!editable} change={use=>update({platforms:use?[...draft.platforms,platform]:draft.platforms.filter(value=>value!==platform)})}
              run={run} onChanged={()=>{complete(names[platform]+' connection updated.');void refresh();}}/>)}</div></section>
            <section className="chatbot-card chatbot-stack"><h3>Persona replies</h3>
              <Switch checked={draft.persona_replies} onChange={persona_replies=>update({persona_replies})}>Reply as your active persona</Switch>
              {draft.persona_replies&&personaReady===false&&<p className="notice">Turn on the AI companion and finish setting up its model to generate persona replies.</p>}
              {draft.persona_replies&&<>
                <label>Question command<input value={draft.command} onChange={event=>update({command:event.target.value})} maxLength={25} placeholder="!ask"/></label>
                <p>For example, <strong>{draft.command||'!ask'} What are we playing next?</strong> AI replies are marked in chat.</p>
                <Switch checked={draft.mentions} onChange={mentions=>update({mentions})}>Reply when someone starts a message with your channel mention</Switch>
                <Switch checked={draft.review_replies} onChange={review_replies=>update({review_replies})}>Approve persona replies before posting</Switch>
                <details><summary>Reply timing and rewards</summary><div className="chatbot-stack">
                  <label>Seconds between replies to the same viewer<input type="number" min={10} max={900} value={draft.cooldown_seconds}
                    onChange={event=>update({cooldown_seconds:Number(event.target.value)})}/></label>
                  <div className="chatbot-connections">{(['twitch','kick'] as const).map(platform=><RewardPicker key={platform} platform={platform} provider={snapshot.providers[platform]} value={draft[`${platform}_reward_id`]}
                    update={value=>update({[`${platform}_reward_id`]:value})} run={run} disabled={!editable}/>)}</div>
                </div></details>
              </>}
            </section>
            <ChannelActions snapshot={snapshot} disabled={!editable} run={run} changed={complete}/>
          </fieldset>}
          {tab==='moderation'&&<fieldset className="chatbot-edit" disabled={!editable}>
            <section className="chatbot-card chatbot-stack"><h3>Flag messages for review</h3>
              <Switch checked={draft.flag_links} onChange={flag_links=>update({flag_links})}>Flag links</Switch>
              <Switch checked={draft.flag_caps} onChange={flag_caps=>update({flag_caps})}>Flag excessive capital letters</Switch>
              <Switch checked={draft.flag_repeats} onChange={flag_repeats=>update({flag_repeats})}>Flag repeated messages</Switch>
              <BlockedPhrases draft={draft} update={update}/>
              <details><summary>Automatic actions</summary>
                <p>Automatic deletion applies to messages that match your filters when the channel can verify chat roles. Messages with unverified roles go to Review.</p>
                <Switch checked={draft.delete_flagged} onChange={delete_flagged=>update({delete_flagged})}>Delete flagged chat messages automatically where supported</Switch>
              </details>
            </section>
            <ChannelActions snapshot={snapshot} disabled={!editable} run={run} changed={complete} moderation/>
          </fieldset>}
          {tab==='review'&&<ReviewInbox snapshot={snapshot} run={run} disabled={!editable} refresh={()=>void refresh()} changed={complete}/>}
          {tab==='tools'&&cloudbot}
        </div>
        {editing&&<div className="chatbot-toolbar chatbot-save">
          {stale?<p role="status">Settings changed in another window. Load the saved copy before editing again.</p>:<p>{dirty?'Changes are ready to save.':'Settings are saved.'}</p>}
          <div className="chatbot-actions">{dirty&&<button type="button" className="button" disabled={!editable} onClick={()=>{setDraft(snapshot.settings);setFlash(null);}}>{stale?'Load saved settings':'Discard draft'}</button>}
            <button className="button primary" type="button" disabled={!editable||!dirty||stale} onClick={save}>{pending==='save'?'Saving…':'Save chat settings'}</button></div>
        </div>}
      </div>}
    </ChatDialog>}
  </>;
}

function BlockedPhrases({draft,update}:{draft:Settings;update:(patch:Partial<Settings>)=>void}){
  const [lines,setLines]=useState(draft.banned_phrases.join('\n'));
  useEffect(()=>setLines(draft.banned_phrases.join('\n')),[draft.revision]);
  useEffect(()=>{
    if(lines.split('\n').map(line=>line.trim()).filter(Boolean).join('\n')!==draft.banned_phrases.join('\n'))setLines(draft.banned_phrases.join('\n'));
  },[draft.banned_phrases,lines]);
  return <label>Blocked phrases <small>One per line</small><textarea value={lines} rows={4} maxLength={4860} onChange={event=>{
    const text=event.target.value;setLines(text);update({banned_phrases:text.split('\n').map(line=>line.trim()).filter(Boolean)});
  }}/></label>;
}
