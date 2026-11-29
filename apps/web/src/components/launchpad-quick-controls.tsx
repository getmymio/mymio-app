'use client';

import {useEffect,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {AudioLines,BarChart3,Bell,Bot,ChevronDown,ChevronRight,Download,Hash,Lock,Minus,Pause,Play,Plus,Radio,RotateCcw,SkipForward,Timer,Volume2,VolumeX,Workflow,type LucideIcon} from 'lucide-react';
import Link from './app-link';
import {LaunchpadDialog} from './launchpad-device';
import {PadChoiceSelect} from './launchpad-editor';
import {LaunchpadQuickPoll} from './launchpad-quick-poll';
import {GroundTwitch} from './launchpad-twitch';
import {formatWidgetClock,useCountdownRemaining} from './stream-widget-display';
import {padError,type PadCommand,type PadState} from './launchpad-types';
import './launchpad-quick-controls.css';

type QuickRun=(key:string,op:string,data:Record<string,unknown>,message:string)=>Promise<boolean>;
type Panel='voice'|'persona'|'poll'|'twitch';
const counterPreference='mymio:launchpad:quick-counter:v1';

function Card({title,icon:Icon,kind,badge,tone,children}:{title:string;icon:LucideIcon;kind:string;badge?:string;tone?:'live'|'paused';children:ReactNode}){
  return <section className="lp-quick-card" data-kind={kind} aria-label={title}>
    <header className="lp-quick-card-header"><span className="lp-quick-icon"><Icon size={18} aria-hidden="true"/></span><h3>{title}</h3>
      {badge&&<span className="lp-quick-status" data-tone={tone}>{badge}</span>}
    </header>
    {children}
  </section>;
}

function ProfileDialog({mode,state,ready,compact,command,onClose,onSaved}:{mode:'voice'|'persona';state:PadState;ready:boolean;compact:boolean;command:PadCommand;onClose:()=>void;onSaved:(message:string)=>void}){
  const voice=mode==='voice';
  const current={value:voice?state.quick.profile_id:state.quick.persona_id,enabled:!voice&&state.quick.persona_enabled};
  const [base,setBase]=useState(current);
  const [draft,setDraft]=useState(current);
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const pending=useRef(false);
  const options=voice?state.profiles:state.personas;
  const label=voice?'Voice':'Persona';
  const changed=draft.value!==base.value||draft.enabled!==base.enabled;
  const stale=current.value!==base.value||current.enabled!==base.enabled;
  const missing=draft.value!==null&&!options.some(item=>item.id===draft.value);
  const saveDisabled=!changed||stale||missing||(!voice&&draft.enabled&&!draft.value);
  const title=voice?'Donation voice':'Chat persona';

  async function save(event:FormEvent){
    event.preventDefault();
    if(!ready||saveDisabled||pending.current)return;
    pending.current=true;setSaving(true);setError('');
    try{
      const result=await command(voice?'quick_voice':'quick_persona',voice?{profile_id:draft.value}:{persona_id:draft.value,enabled:draft.enabled,use_current:false});
      onSaved(result.message??(voice?'Default voice saved.':'Chat persona saved.'));
      onClose();
    }catch(reason){setError(padError(reason));}
    finally{pending.current=false;setSaving(false);}
  }

  return <LaunchpadDialog title={title} compact={compact} onClose={()=>{if(!pending.current)onClose();}}>
    <form className="lp-quick-form" onSubmit={save}>
      <p>{voice?'Choose the default voice for new donations. Saved rules and button overrides still apply.':'Choose the active persona and whether persona replies are on.'}</p>
      <fieldset disabled={!ready||saving}>
        <label>{label}<PadChoiceSelect label={label} value={draft.value} options={options} placeholder={voice?'Automatic voice':'No persona'}
          onChange={value=>setDraft(previous=>({...previous,value,enabled:value===null?false:previous.enabled}))}/></label>
        {!voice&&<div className="lp-setting-row"><strong>Persona replies</strong><button type="button" className="lp-switch" role="switch"
          aria-label="Persona replies" aria-checked={draft.enabled} disabled={!draft.value} onClick={()=>setDraft(previous=>({...previous,enabled:!previous.enabled}))}><span/></button></div>}
        {stale&&changed&&<p role="status">{title} changed in another window.</p>}
        {stale&&<button type="button" className="lp-button" onClick={()=>{setBase(current);setDraft(current);setError('');}}>Load saved selection</button>}
        {missing&&<p role="status">This selection was removed. Choose a saved {label.toLowerCase()}.</p>}
        <button type="submit" className="lp-primary" disabled={saveDisabled}>{saving?'Saving…':voice?'Apply voice':'Apply persona'}</button>
      </fieldset>
      {error&&<p role="alert" className="lp-error">{error}</p>}
    </form>
  </LaunchpadDialog>;
}

export function LaunchpadQuickControls({state,ready,busy,run,command,moderator,compact,active,local,locked,onQueue,onSaved}:{
  state:PadState;ready:boolean;busy:Set<string>;run:QuickRun;command:PadCommand;moderator:boolean;compact:boolean;active:boolean;local:boolean;locked:boolean;
  onQueue:(review:boolean)=>void;onSaved:(message:string)=>void;
}){
  const {queue,stream_tools:tools,chatbot:bot}=state;
  const [panel,setPanel]=useState<Panel|null>(null);
  const [counterId,setCounterId]=useState('');
  useEffect(()=>{try{setCounterId(localStorage.getItem(counterPreference)??'');}catch{}},[]);
  useEffect(()=>{if(!active)setPanel(null);},[active]);
  const counter=tools?.counters.find(item=>item.id===counterId)??tools?.counters[0];
  const timer=tools?.countdown;
  const left=useCountdownRemaining(active&&timer?timer:null);
  const timerRunning=Boolean(timer?.ends_at_ms&&left>0);
  const timerFinished=Boolean(timer?.ends_at_ms&&left===0);
  const timerPaused=timer?.paused_ms!=null;
  const timerOperation=timerRunning?'pause':timerPaused?'resume':'start';
  const held=queue.counts.held??0;
  const voice=state.profiles.find(item=>item.id===state.quick.profile_id);
  const persona=state.personas.find(item=>item.id===state.quick.persona_id);
  const selectableVoice=Boolean(state.profiles.length||state.quick.profile_id);
  const selectablePersona=Boolean(state.personas.length||state.quick.persona_id);
  const showingVote=Boolean(bot?.poll?.open);
  const disabled=(key:string)=>!ready||busy.has(key);
  const execute=(key:string,op:string,data:Record<string,unknown>,message:string)=>void run(key,op,data,message);
  const close=()=>setPanel(null);
  function chooseCounter(value:string){setCounterId(value);try{localStorage.setItem(counterPreference,value);}catch{}}

  return <section className="lp-quick" aria-label="Quick Controls">
    {!compact&&<div className="lp-quick-heading"><h2>Quick Controls</h2></div>}
    {moderator&&<p className="lp-quick-context">Moderator access · Alerts and audience engagement</p>}
    {locked&&active&&<p className="lp-quick-context" role="status"><Lock size={15}/> Unlock Launchpad to use these controls.</p>}
    <div className="lp-quick-grid">
      <Card title="Alerts" icon={Bell} kind="alerts" badge={queue.paused?'Paused':queue.scene_paused?'Paused by OBS':'Ready'} tone={queue.paused||queue.scene_paused?'paused':'live'}>
        <div className="lp-quick-alerts"><strong>{held?`${held} ${held===1?'alert':'alerts'} to review`:'No alerts to review'}</strong>
          {queue.active?.delivery_phase==='displaying'&&<span>Playing for {queue.active.user||'a viewer'}</span>}</div>
        <div className="lp-quick-actions">
          <button type="button" className="lp-button" disabled={disabled('queue')} onClick={()=>execute('queue','queue_pause',{value:!queue.paused},queue.paused?'Delivery resumed.':'Delivery paused.')}>
            {queue.paused?<Play size={16}/>:<Pause size={16}/>} {queue.paused?'Resume delivery':'Pause delivery'}
          </button>
          {queue.muted!==undefined&&<button type="button" className="lp-button" disabled={disabled('mute')} onClick={()=>execute('mute','queue_mute',{value:!queue.muted},queue.muted?'Alert sound on.':'Alert sound muted.')}>
            {queue.muted?<VolumeX size={16}/>:<Volume2 size={16}/>} {queue.muted?'Unmute alerts':'Mute alerts'}
          </button>}
          {queue.active?.delivery_phase==='displaying'&&<button type="button" className="lp-button" disabled={disabled('skip')}
            onClick={()=>execute('skip','queue_skip',{alert_id:queue.active?.id},'Alert skipped.')}><SkipForward size={16}/>Skip alert</button>}
        </div>
        <button type="button" className="lp-quick-link" onClick={()=>onQueue(held>0)}>{held?'Review alerts':'Open queue'}<ChevronRight size={15}/></button>
      </Card>
      {!moderator&&timer&&<Card title="Countdown" icon={Timer} kind="countdown" badge={timerRunning?'Running':timerPaused?'Paused':timerFinished?'Finished':'Ready'} tone={timerRunning?'live':timerPaused?'paused':undefined}>
        <div className="lp-quick-time"><output role="timer" aria-label="Countdown remaining">{formatWidgetClock(left)}</output><span>{timerFinished?timer.finish_text:timer.title}</span></div>
        <div className="lp-quick-actions">
          <button type="button" className="lp-button lp-quick-main" disabled={disabled('stream-countdown')} onClick={()=>execute('stream-countdown','countdown_control',{operation:timerOperation},'Countdown updated.')}>
            {timerRunning?<Pause size={16}/>:<Play size={16}/>} {timerRunning?'Pause countdown':timerPaused?'Resume countdown':'Start countdown'}
          </button>
          <button type="button" className="lp-icon" aria-label="Reset countdown" title="Reset countdown" disabled={disabled('stream-countdown')||(!timer.ends_at_ms&&!timerPaused)}
            onClick={()=>execute('stream-countdown','countdown_control',{operation:'reset'},'Countdown reset.')}><RotateCcw size={17}/></button>
        </div>
      </Card>}
      {!moderator&&tools&&<Card title="Counters" icon={Hash} kind="counters">
        {counter?<>
          <div className="lp-quick-counter" role="group" aria-label={counter.name}>
            <button className="lp-icon" type="button" aria-label="Subtract 1" title="Subtract 1" disabled={disabled('stream-counter')}
              onClick={()=>execute('stream-counter','counter_adjust',{counter_id:counter.id,operation:'add',amount:-1},'Counter updated.')}><Minus size={18}/></button>
            <output aria-label={counter.name+' count'}>{counter.value.toLocaleString()}</output>
            <button className="lp-icon lp-quick-main" type="button" aria-label="Add 1" title="Add 1" disabled={disabled('stream-counter')}
              onClick={()=>execute('stream-counter','counter_adjust',{counter_id:counter.id,operation:'add',amount:1},'Counter updated.')}><Plus size={18}/></button>
          </div>
          {tools.counters.length>1?<label className="lp-quick-counter-pick"><span>Counter</span><select aria-label="Stream counter" value={counter.id} disabled={!ready}
            onChange={event=>chooseCounter(event.target.value)}>{tools.counters.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>:
            <span className="lp-quick-counter-name">{counter.name}</span>}
        </>:<><p>No counters yet.</p>{local&&<Link className="lp-quick-link" href="/streamer/?tab=tools">Add a counter<ChevronRight size={15}/></Link>}</>}
      </Card>}
      {!moderator&&<Card title="Voice & persona" icon={AudioLines} kind="identity">
        <div className="lp-quick-row"><div><span>Donation voice</span><strong>{voice?.name??(state.quick.profile_id?'Unavailable voice':'Automatic voice')}</strong></div>
          {selectableVoice?<button type="button" className="lp-button" disabled={!ready} onClick={()=>setPanel('voice')}>Change voice</button>:
            local&&<Link className="lp-quick-link" href="/voices/">Add a voice<ChevronRight size={15}/></Link>}</div>
        <div className="lp-quick-row"><div><span>Chat persona</span><strong>{persona?.name??(state.quick.persona_id?'Unavailable persona':'No persona selected')}</strong>{persona&&<small>{state.quick.persona_enabled?'Replies on':'Replies off'}</small>}</div>
          {selectablePersona?<button type="button" className="lp-button" disabled={!ready} onClick={()=>setPanel('persona')}>Change persona</button>:
            local&&<Link className="lp-quick-link" href="/streamer/?tab=chat">Set up persona<ChevronRight size={15}/></Link>}</div>
      </Card>}
      {bot&&<Card title={moderator?'Polls':'Chat & polls'} icon={BarChart3} kind="polls" badge={showingVote?'Poll open':undefined} tone="live">
        {!moderator&&<div className="lp-quick-row"><div><span>Chat bot</span><strong>{!bot.platforms.length?'Setup needed':bot.enabled?'On':'Paused'}</strong></div>
          {bot.platforms.length?<button type="button" className="lp-button" disabled={disabled('quick-chatbot')}
            onClick={()=>execute('quick-chatbot','chatbot_enabled',{value:!bot.enabled},bot.enabled?'Chat bot paused.':'Chat bot enabled.')}><Bot size={16}/> {bot.enabled?'Pause chat bot':'Enable chat bot'}</button>:
            local&&<Link className="lp-quick-link" href="/streamer/?tab=chat">Set up chat bot<ChevronRight size={15}/></Link>}</div>}
        {showingVote&&<p className="lp-quick-vote">{bot.poll?.title}</p>}
        <button type="button" className="lp-button lp-quick-main" disabled={!ready} onClick={()=>setPanel('poll')}><BarChart3 size={16}/>{showingVote?'View poll':'New poll'}</button>
      </Card>}
      {!moderator&&tools&&<Card title="Automations" icon={Workflow} kind="automations" badge={tools.automations_enabled?'On':'Paused'} tone={tools.automations_enabled?'live':'paused'}>
        <div className="lp-quick-actions"><button type="button" className="lp-button" disabled={disabled('stream-automation')}
          onClick={()=>execute('stream-automation','automations_enabled',{value:!tools.automations_enabled},'Automations updated.')}>
          {tools.automations_enabled?<Pause size={16}/>:<Play size={16}/>} {tools.automations_enabled?'Pause automations':'Enable automations'}</button></div>
        {local&&<Link className="lp-quick-link" href="/streamer/?tab=tools">Manage rules<ChevronRight size={15}/></Link>}
      </Card>}
    </div>
    {(state.twitch||local&&state.feed)&&<details className="lp-quick-platforms">
      <summary><Radio size={17}/>Platform tools<ChevronDown size={16} aria-hidden="true"/></summary>
      <div className="lp-quick-platform-body">
        {state.twitch&&<div className="lp-quick-row"><div><strong>Twitch</strong><span>{state.twitch.connected?'Connected':'Connection needed'}</span></div>
          <button type="button" className="lp-button" onClick={()=>setPanel('twitch')}>Twitch tools<ChevronRight size={15}/></button></div>}
        {local&&state.feed&&<div className="lp-quick-row"><div><strong>Stream Deck</strong><span>Run saved buttons from Stream Deck 7.1 or later on Windows and macOS.</span></div>
          <a className="lp-button" href="/api/launchpad/deck/plugin" download><Download size={16}/>Download Stream Deck plugin</a></div>}
      </div>
    </details>}
    {active&&!moderator&&(panel==='voice'||panel==='persona')&&<ProfileDialog mode={panel} state={state} ready={ready} compact={compact} command={command} onClose={close} onSaved={onSaved}/>}
    {active&&panel==='poll'&&<LaunchpadDialog title="Quick poll" compact={compact} onClose={close}><LaunchpadQuickPoll state={state} ready={ready} command={command}/></LaunchpadDialog>}
    {active&&panel==='twitch'&&state.twitch&&<LaunchpadDialog title="Twitch tools" compact={compact} onClose={close}>
      <GroundTwitch status={state.twitch} desktop={local} operate={ready} moderator={moderator} command={command}/>
    </LaunchpadDialog>}
  </section>;
}
