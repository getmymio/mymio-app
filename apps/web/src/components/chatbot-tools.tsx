'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {BarChart3,ChevronDown,Clock3,Gift,ListOrdered,MessageSquare,Quote,RefreshCw,type LucideIcon} from 'lucide-react';
import {pollWhileVisible} from '../lib/visible-polling';
import {chatBotRequest} from './live-chatbot';
import {ChatLoyalty} from './chat-loyalty';
import './chatbot-tools.css';

const endpoint='/api/chatbot/tools';
const platforms={twitch:'Twitch',kick:'Kick',youtube:'YouTube'} as const;
type Platform=keyof typeof platforms;
type Permission='everyone'|'moderator'|'broadcaster';
type Command={name:string;response:string;permission:Permission;cooldown_seconds:number;enabled:boolean};
type Reminder={id:string;name:string;message:string;platform:Platform;interval_minutes:number;min_lines:number;enabled:boolean};
type Settings={revision:number;enabled:boolean;quotes_enabled:boolean;commands:Command[];timers:Reminder[]};
type State={
  settings:Settings;
  quotes:{id:number;text:string;created_at:string}[];
  poll:{id:string;platform:Platform;title:string;choices:{name:string;votes:number}[];open:boolean;ends_at:string;total_votes:number}|null;
  queue:{open:boolean;title:string;capacity:number;platform:Platform|null;entries:{id:string;user:string;note:string;joined_at:string}[]};
  giveaway:{id:string;platform:Platform;title:string;status:'open'|'closed'|'drawn'|'cancelled';entry_count:number;winner:string|null}|null;
  error?:string;
};
type Scope='overview'|'commands'|'timers'|'quotes'|'poll'|'queue'|'giveaway';
type Notice={scope:Scope;message:string;error:boolean};
type Operation='quote_add'|'quote_remove'|'poll_start'|'poll_end'|'queue_open'|'queue_close'|'queue_next'|
  'giveaway_open'|'giveaway_close'|'giveaway_draw'|'giveaway_cancel';
const value=(fields:FormData,key:string)=>String(fields.get(key)??'').trim();
const number=(fields:FormData,key:string)=>Number(fields.get(key));

function Panel({title,count,icon:Icon,children}:{title:string;count?:number;icon:LucideIcon;children:ReactNode}){
  return <details className="chatbot-panel" name="mymio-chatbot-tools">
    <summary><Icon size={17} aria-hidden="true"/><span>{title}</span>{count!==undefined&&<small>{count}</small>}<ChevronDown size={15} aria-hidden="true"/></summary>
    <div className="chatbot-panel-body">{children}</div>
  </details>;
}

function PlatformInput({initial='twitch'}:{initial?:Platform}){
  return <label>Chat platform<select name="platform" defaultValue={initial}>
    {Object.entries(platforms).map(([id,name])=><option key={id} value={id}>{name}</option>)}
  </select></label>;
}

function Submit({children,onSubmit,disabled,reset=false}:{children:ReactNode;onSubmit:(data:FormData)=>Promise<boolean>;disabled:boolean;reset?:boolean}){
  function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const form=event.currentTarget;
    void onSubmit(new FormData(form)).then(saved=>{if(saved&&reset)form.reset();});
  }
  return <form className="chatbot-form" onSubmit={submit}><fieldset disabled={disabled}>{children}</fieldset></form>;
}

function CommandFields({command}:{command?:Command}){
  return <>
    <label>Command name<input name="name" required maxLength={33} defaultValue={command?'!'+command.name:''} placeholder="!schedule" autoComplete="off"/></label>
    <label>Chat reply<input name="response" required maxLength={450} defaultValue={command?.response} placeholder="Next stream is Friday."/></label>
    <div className="chatbot-fields">
      <label>Who can use it<select name="permission" defaultValue={command?.permission??'everyone'}>
        <option value="everyone">Everyone</option><option value="moderator">Moderators and streamer</option><option value="broadcaster">Streamer only</option>
      </select></label>
      <label>Cooldown in seconds<input name="cooldown" type="number" min={0} max={3600} required defaultValue={command?.cooldown_seconds??15}/></label>
    </div>
    <label className="chatbot-check"><input name="enabled" type="checkbox" defaultChecked={command?.enabled??true}/> <span>Command enabled</span></label>
  </>;
}

function TimerFields({timer}:{timer?:Reminder}){
  return <>
    <div className="chatbot-fields"><label>Timer name<input name="name" required maxLength={60} defaultValue={timer?.name} placeholder="Stream schedule"/></label><PlatformInput initial={timer?.platform}/></div>
    <label>Chat reminder<input name="message" required maxLength={450} defaultValue={timer?.message} placeholder="Find the schedule in my channel links."/></label>
    <div className="chatbot-fields">
      <label>Minutes between reminders<input name="interval" type="number" min={1} max={360} required defaultValue={timer?.interval_minutes??10}/></label>
      <label>Minimum chat lines in 5 minutes<input name="min" type="number" min={0} max={100} required defaultValue={timer?.min_lines??5}/></label>
    </div>
    <label className="chatbot-check"><input name="enabled" type="checkbox" defaultChecked={timer?.enabled??true}/> <span>Timer enabled</span></label>
  </>;
}

export function ChatBotTools(){
  const [state,setState]=useState<State|null>(null);
  const [notice,setNotice]=useState<Notice|null>(null);
  const [busy,setBusy]=useState(false);
  const saving=useRef(false);
  const generation=useRef(0);

  const refresh=useCallback(async(signal?:AbortSignal,quiet=false)=>{
    if(saving.current)return;
    const before=generation.current;
    try{
      const result=await chatBotRequest<State>(endpoint,'GET',undefined,signal);
      if(signal?.aborted||before!==generation.current||saving.current)return;
      setState(result);
      if(!quiet)setNotice(null);
    }catch(error){
      if(!quiet&&!signal?.aborted)setNotice({scope:'overview',message:error instanceof Error?error.message:'Could not open chat tools.',error:true});
    }
  },[]);
  useEffect(()=>{
    const controller=new AbortController();void refresh(controller.signal);
    return()=>controller.abort();
  },[refresh]);
  const hasActivity=!!(state?.poll?.open||state?.queue.open||state?.giveaway?.status==='open');
  useEffect(()=>{
    if(!hasActivity)return;
    const controller=new AbortController();
    const stop=pollWhileVisible(()=>void refresh(controller.signal,true),5000,{immediate:false});
    return()=>{controller.abort();stop();};
  },[hasActivity,refresh]);

  async function change(scope:Scope,path:string,data:object,method:'POST'|'PUT',success:string){
    if(saving.current)return false;
    saving.current=true;generation.current+=1;setBusy(true);setNotice(null);
    try{
      const result=await chatBotRequest<State&{message?:string;announcement_sent?:boolean|null}>(endpoint+path,method,data);
      setState(result);setNotice({scope,message:result.message??success,error:result.announcement_sent===false});
      return true;
    }catch(error){
      setNotice({scope,message:error instanceof Error?error.message:'Could not complete this chat action.',error:true});
      return false;
    }finally{saving.current=false;setBusy(false);}
  }

  function outcome(scope:Scope){
    if(notice?.scope!==scope)return null;
    return <p className={notice.error?'error-text':'success-text'} role={notice.error?'alert':'status'}>{notice.message}</p>;
  }
  const refreshButton=<button className="button" type="button" disabled={busy} onClick={()=>void refresh()}><RefreshCw size={15}/> Refresh</button>;
  if(!state)return <section className="chatbot-tools" aria-label="Chat tools">
    {notice?<>{outcome('overview')}{refreshButton}</>:<p role="status">Loading chat tools…</p>}
  </section>;

  const {settings,quotes,poll,queue,giveaway}=state;
  const sessionBusy=busy||!settings.enabled;
  const save=(scope:Scope,patch:Partial<Settings>,message:string)=>change(scope,'',{...settings,...patch},'PUT',message);
  const run=(scope:Scope,operation:Operation,data:object={})=>change(scope,'/'+operation,data,'POST','Chat tool updated.');
  function saveCommand(fields:FormData,original?:string){
    const command={name:value(fields,'name'),response:value(fields,'response'),permission:value(fields,'permission') as Permission,
      cooldown_seconds:number(fields,'cooldown'),enabled:fields.has('enabled')};
    const commands=original?settings.commands.map(item=>item.name===original?command:item):[...settings.commands,command];
    return save('commands',{commands},'Chat command saved.');
  }
  function saveTimer(fields:FormData,original?:string){
    const timer={id:original??crypto.randomUUID(),name:value(fields,'name'),message:value(fields,'message'),platform:value(fields,'platform') as Platform,
      interval_minutes:number(fields,'interval'),min_lines:number(fields,'min'),enabled:fields.has('enabled')};
    const timers=original?settings.timers.map(item=>item.id===original?timer:item):[...settings.timers,timer];
    return save('timers',{timers},'Chat timer saved.');
  }

  return <section className="chatbot-tools" aria-label="Chat tools">
    <header className="chatbot-heading">
      <div><h3>Chat tools</h3><p>Use these tools in live chat after connecting a channel and turning on the chat bot.</p></div>
      <div className="chatbot-actions">
        {refreshButton}
        <button type="button" role="switch" aria-label="Chat tools" aria-checked={settings.enabled} className={'button'+(settings.enabled?'':' primary')}
          disabled={busy||!!state.error} onClick={()=>void save('overview',{enabled:!settings.enabled},settings.enabled?'Chat tools turned off.':'Chat tools turned on.')}>{settings.enabled?'Turn off':'Turn on'}</button>
      </div>
    </header>
    {state.error&&<p className="error-text" role="alert">{state.error}</p>}
    {outcome('overview')}

    <Panel title="Chat commands" count={settings.commands.length} icon={MessageSquare}>
      <p>Give a chat command a saved reply. Use <code>{'{user}'}</code> for the viewer’s name or <code>{'{channel}'}</code> for the channel.</p>
      <div className="chatbot-mini-stack">{settings.commands.map(command=><details key={command.name} className="chatbot-record">
        <summary><code>!{command.name}</code>{!command.enabled&&<small>Off</small>}</summary>
        <Submit key={settings.revision} disabled={busy} onSubmit={fields=>saveCommand(fields,command.name)}>
          <CommandFields command={command}/>
          <div className="chatbot-actions">
            <button type="submit" className="button primary">Save command</button>
            <button type="button" className="button" onClick={()=>void save('commands',{commands:settings.commands.filter(item=>item.name!==command.name)},'Chat command removed.')}>Remove command</button>
          </div>
        </Submit>
      </details>)}</div>
      <details className="chatbot-record"><summary>Add command</summary>
        <Submit disabled={busy} reset onSubmit={fields=>saveCommand(fields)}><CommandFields/><button className="button primary" type="submit">Add command</button></Submit>
      </details>
      {outcome('commands')}
    </Panel>

    <Panel title="Timed reminders" count={settings.timers.length} icon={Clock3}>
      <p>Send reminders when the interval passes and the channel has recent chat activity.</p>
      <div className="chatbot-mini-stack">{settings.timers.map(timer=><details key={timer.id} className="chatbot-record">
        <summary>{timer.name}<small>{timer.enabled?platforms[timer.platform]+' · '+timer.interval_minutes+' min':'Off'}</small></summary>
        <Submit key={settings.revision} disabled={busy} onSubmit={fields=>saveTimer(fields,timer.id)}>
          <TimerFields timer={timer}/>
          <div className="chatbot-actions">
            <button type="submit" className="button primary">Save timer</button>
            <button type="button" className="button" onClick={()=>void save('timers',{timers:settings.timers.filter(item=>item.id!==timer.id)},'Chat timer removed.')}>Remove timer</button>
          </div>
        </Submit>
      </details>)}</div>
      <details className="chatbot-record"><summary>Add timer</summary>
        <Submit disabled={busy} reset onSubmit={fields=>saveTimer(fields)}><TimerFields/><button type="submit" className="button primary">Add timer</button></Submit>
      </details>
      {outcome('timers')}
    </Panel>

    <Panel title="Quotes" count={quotes.length} icon={Quote}>
      <div className="chatbot-inline">
        <p>Viewers can use <code>!quote</code> or <code>!quote 12</code>. Moderators can save one with <code>!addquote</code>.</p>
        <button type="button" className="button" role="switch" aria-label="Quotes in chat" aria-checked={settings.quotes_enabled}
          disabled={busy} onClick={()=>void save('quotes',{quotes_enabled:!settings.quotes_enabled},settings.quotes_enabled?'Quotes turned off in chat.':'Quotes turned on in chat.')}>{settings.quotes_enabled?'Turn off in chat':'Turn on in chat'}</button>
      </div>
      <Submit disabled={busy} reset onSubmit={fields=>run('quotes','quote_add',{text:value(fields,'text')})}>
        <label>New quote<input name="text" required maxLength={380}/></label><button type="submit" className="button primary">Save quote</button>
      </Submit>
      {quotes.length>0&&<ul className="chatbot-list" aria-label="Saved quotes">
        {[...quotes].reverse().map(quote=><li key={quote.id} className="chatbot-inline">
          <p><strong>#{quote.id}</strong> {quote.text}</p>
          <button className="button" type="button" disabled={busy} aria-label={`Remove quote ${quote.id}`} onClick={()=>void run('quotes','quote_remove',{id:quote.id})}>Remove</button>
        </li>)}
      </ul>}
      {outcome('quotes')}
    </Panel>

    <Panel title="Chat polls" icon={BarChart3}>
      <p>People vote in chat with <code>!vote</code> followed by the choice number. Each viewer gets one vote.</p>
      {poll&&<div className="chatbot-result">
        <div className="chatbot-inline"><strong>{poll.title}</strong><small>{platforms[poll.platform]} · {poll.open?'Open':'Ended'} · {poll.total_votes} votes</small></div>
        <ul className="chatbot-poll" aria-label="Poll results">{poll.choices.map((choice,index)=><li key={choice.name}>
          <div className="chatbot-inline"><span>{index+1}. {choice.name}</span><strong>{choice.votes}</strong></div>
          <progress aria-label={choice.name+' votes'} value={choice.votes} max={Math.max(1,poll.total_votes)}/>
        </li>)}</ul>
        {poll.open&&<button type="button" className="button" disabled={busy} onClick={()=>void run('poll','poll_end')}>End poll</button>}
      </div>}
      {!poll?.open&&<Submit disabled={sessionBusy} reset onSubmit={fields=>run('poll','poll_start',{
        title:value(fields,'title'),platform:value(fields,'platform'),duration:number(fields,'duration'),
        choices:value(fields,'choices').split('\n').map(choice=>choice.trim()).filter(Boolean),
      })}>
        <label>Poll question<input name="title" required maxLength={80} placeholder="What should we play next?"/></label>
        <label>Choices <small>2 to 6, one per line</small><textarea name="choices" required rows={3} maxLength={250}/></label>
        <div className="chatbot-fields"><PlatformInput initial={poll?.platform}/><label>Duration in seconds<input name="duration" type="number" min={15} max={1800} defaultValue={60} required/></label></div>
        <button className="button primary" type="submit">Start chat poll</button>
      </Submit>}
      {!settings.enabled&&<p>Turn on chat tools to start a poll.</p>}
      {outcome('poll')}
    </Panel>

    <Panel title="Viewer queue" count={queue.entries.length} icon={ListOrdered}>
      <p>Viewers use <code>!join</code> with an optional note and <code>!leave</code> to give up their spot.</p>
      {queue.title&&<div className="chatbot-inline"><strong>{queue.title}</strong><small>{queue.platform&&platforms[queue.platform]} · {queue.open?'Open':'Closed'}</small></div>}
      {queue.entries.length>0&&<ol className="chatbot-list" aria-label="Viewer queue entries">{queue.entries.map(entry=><li key={entry.id}>
        <strong>{entry.user}</strong>{entry.note&&<p>{entry.note}</p>}
      </li>)}</ol>}
      {(queue.open||queue.entries.length>0)&&<div className="chatbot-actions">
        {queue.entries.length>0&&<>
          <button className="button primary" type="button" disabled={sessionBusy} onClick={()=>void run('queue','queue_next')}>Pick next</button>
          <button className="button" type="button" disabled={sessionBusy} onClick={()=>void run('queue','queue_next',{random:true})}>Pick at random</button>
        </>}
        {queue.open&&<button className="button" type="button" disabled={busy} onClick={()=>void run('queue','queue_close')}>Close entries</button>}
      </div>}
      {!queue.open&&<Submit disabled={sessionBusy} reset onSubmit={fields=>run('queue','queue_open',{
        title:value(fields,'title'),capacity:number(fields,'capacity'),platform:value(fields,'platform'),
      })}>
        <label>Queue title<input name="title" maxLength={80} required placeholder="Join the next match"/></label>
        <div className="chatbot-fields"><PlatformInput initial={queue.platform??undefined}/><label>Maximum viewers<input name="capacity" type="number" min={1} max={100} defaultValue={25} required/></label></div>
        {queue.entries.length>0&&<p className="chatbot-help">Opening a new queue clears the remaining entries.</p>}
        <button className="button primary" type="submit">Open viewer queue</button>
      </Submit>}
      {!settings.enabled&&<p>Turn on chat tools to open the queue.</p>}
      {outcome('queue')}
    </Panel>

    <Panel title="Giveaways" icon={Gift}>
      <p>Run a free giveaway. Each viewer enters once with <code>!raffle</code>. Close entries before drawing a winner.</p>
      {giveaway&&<div className="chatbot-result">
        <div className="chatbot-inline"><strong>{giveaway.title}</strong><small>{platforms[giveaway.platform]} · {giveaway.entry_count} entries</small></div>
        {giveaway.winner&&<p>Winner <strong>{giveaway.winner}</strong></p>}
        {giveaway.status==='cancelled'&&<p>Giveaway cancelled.</p>}
        {(giveaway.status==='open'||giveaway.status==='closed')&&<div className="chatbot-actions">
          {giveaway.status==='open'?<button className="button primary" type="button" disabled={busy} onClick={()=>void run('giveaway','giveaway_close')}>Close entries</button>:
            <button className="button primary" type="button" disabled={busy||giveaway.entry_count===0} onClick={()=>void run('giveaway','giveaway_draw')}>Draw winner</button>}
          <button className="button" type="button" disabled={busy} onClick={()=>void run('giveaway','giveaway_cancel')}>Cancel giveaway</button>
        </div>}
      </div>}
      {(!giveaway||giveaway.status==='drawn'||giveaway.status==='cancelled')&&<Submit disabled={sessionBusy} reset onSubmit={fields=>run('giveaway','giveaway_open',{
        title:value(fields,'title'),platform:value(fields,'platform'),
      })}>
        <label>Prize or giveaway name<input name="title" required maxLength={80} placeholder="Channel stickers"/></label>
        <PlatformInput initial={giveaway?.platform}/><button className="button primary" type="submit">Open giveaway</button>
      </Submit>}
      {!settings.enabled&&<p>Turn on chat tools to open a giveaway.</p>}
      {outcome('giveaway')}
    </Panel>
    <ChatLoyalty toolsEnabled={settings.enabled}/>
  </section>;
}
