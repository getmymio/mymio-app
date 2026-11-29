'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {FlaskConical,Play,Plus,RefreshCw,Workflow} from 'lucide-react';
import {api} from '@/lib/api';
import {pollWhileVisible} from '@/lib/visible-polling';
import Link from './app-link';
import {ChatDialog} from './chat-dialog';
import './stream-automation.css';

const endpoint='/api/streamer/automations';
const headers={'X-Mymio-Launchpad':'1'};
const platforms={twitch:'Twitch',kick:'Kick',youtube:'YouTube'} as const;
type Platform=keyof typeof platforms;
type Trigger={kind:'donation';minimum_amount:number;currency:string}|
  {kind:'chat_command';command:string;platform:Platform|'any';role:'everyone'|'moderator'}|
  {kind:'reward';platform:'twitch'|'kick';reward_id:string};
type Rule={id:string;name:string;enabled:boolean;tile_id:string;cooldown_seconds:number;trigger:Trigger};
type Settings={revision:number;enabled:boolean;rules:Rule[]};
type Button={id:string;name:string;board:string};
type Run={id:string;rule_name:string;trigger:Trigger['kind']|'manual';status:'running'|'complete'|'failed'|'interrupted'|'skipped';message:string;started_at:string};
type Snapshot=Settings&{history:Run[];pending:number;buttons:Button[];message:string|null};
type Action= {kind:'edit';rule:Rule|null;revision:number} | {kind:'test';rule:Rule};
type Notice={message:string;error?:boolean};

const triggerNames={donation:'Donation finishes',chat_command:'Chat command',reward:'Channel reward'};
const historyNames={running:'Running',complete:'Finished',failed:'Failed',interrupted:'Interrupted',skipped:'Skipped'};
const asText=(fields:FormData,name:string)=>String(fields.get(name)??'').trim();
const say=(error:unknown)=>error instanceof Error?error.message:'Mymio could not finish this automation change.';

function request<T>(path='',method='GET',body?:unknown,signal?:AbortSignal){
  return api<T>(endpoint+path,{method,headers,signal,cache:'no-store',...(body===undefined?{}:{body:JSON.stringify(body)})});
}

function describe(trigger:Trigger){
  if(trigger.kind==='donation')return `Donation finishes · ${trigger.minimum_amount} ${trigger.currency} or more`;
  if(trigger.kind==='reward')return `${platforms[trigger.platform]} channel reward`;
  return `${trigger.command} · ${trigger.platform==='any'?'Any connected chat':platforms[trigger.platform]} · ${trigger.role==='everyone'?'Everyone':'Moderators and streamer'}`;
}

function PlatformField({defaultValue,any=false,rewards=false}:{defaultValue?:Platform|'any';any?:boolean;rewards?:boolean}){
  return <label>Platform<select name="platform" defaultValue={defaultValue??(any?'any':'twitch')} key={defaultValue??'new'}>
    {any&&<option value="any">Any connected chat</option>}
    {Object.entries(platforms).filter(([id])=>!rewards||id!=='youtube').map(([id,label])=><option key={id} value={id}>{label}</option>)}
  </select></label>;
}

function RewardFields({initial}:{initial?:Extract<Trigger,{kind:'reward'}>}){
  const [platform,setPlatform]=useState<'twitch'|'kick'>(initial?.platform??'twitch');
  const [id,setId]=useState(initial?.reward_id??'');
  const [rewards,setRewards]=useState<{id:string;title:string;cost:number}[]|null>(null);
  const [loading,setLoading]=useState(false);
  const [issue,setIssue]=useState('');
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>()=>controller.current?.abort(),[]);
  async function chooseReward(){
    controller.current?.abort();
    const requestController=new AbortController();
    controller.current=requestController;
    setIssue('');setLoading(true);
    try{
      const state=await api<{rewards:{id:string;title:string;cost:number}[]}>(`/api/chatbot/live/${platform}/rewards`,{headers,signal:requestController.signal,cache:'no-store'});
      if(!requestController.signal.aborted)setRewards(state.rewards);
    }catch(error){if(!requestController.signal.aborted)setIssue(say(error));}
    finally{if(!requestController.signal.aborted)setLoading(false);}
  }
  return <>
    <div className="stream-auto-fields"><label>Platform<select name="platform" value={platform} onChange={event=>{
      controller.current?.abort();setPlatform(event.target.value as 'twitch'|'kick');setRewards(null);setLoading(false);setIssue('');setId('');
    }}><option value="twitch">Twitch</option><option value="kick">Kick</option></select></label>
      <label>Reward ID<input name="reward" required maxLength={120} value={id} onChange={event=>setId(event.target.value)} placeholder="Choose or paste an ID"/></label></div>
    <div className="stream-auto-actions"><button type="button" className="button small" disabled={loading} onClick={()=>void chooseReward()}>{loading?'Loading rewards…':'Load channel rewards'}</button></div>
    {rewards&&rewards.length>0&&<label>Channel reward<select value={rewards.some(item=>item.id===id)?id:''} onChange={event=>setId(event.target.value)}>
      <option value="" disabled>Choose a reward</option>{rewards.map(item=><option key={item.id} value={item.id}>{item.title} · {item.cost} points</option>)}
    </select></label>}
    {rewards?.length===0&&<p role="status">No channel rewards are available.</p>}
    {issue&&<AutomationNotice notice={{message:issue,error:true}}/>}
  </>;
}

function RuleEditor({rule,buttons,busy,issue,onSave,onRemove}:{rule:Rule|null;buttons:Button[];busy:boolean;issue:Notice|null;onSave:(rule:Rule)=>void;onRemove:()=>void}){
  const [kind,setKind]=useState<Trigger['kind']>(rule?.trigger.kind??'donation');
  const [removing,setRemoving]=useState(false);
  const original=rule?.trigger;
  function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const fields=new FormData(event.currentTarget);
    let trigger:Trigger;
    if(kind==='donation')trigger={kind,minimum_amount:Number(fields.get('amount')),currency:asText(fields,'currency').toUpperCase()};
    else if(kind==='chat_command')trigger={kind,command:asText(fields,'command'),platform:asText(fields,'platform') as Platform|'any',role:asText(fields,'role') as 'moderator'|'everyone'};
    else trigger={kind,platform:asText(fields,'platform') as 'twitch'|'kick',reward_id:asText(fields,'reward')};
    onSave({id:rule?.id??crypto.randomUUID(),name:asText(fields,'name'),tile_id:asText(fields,'tile'),enabled:fields.has('enabled'),
      cooldown_seconds:Number(fields.get('cooldown')),trigger});
  }

  return <form className="stream-auto-form" onSubmit={submit}>
    {issue&&<AutomationNotice notice={issue}/>}
    <fieldset disabled={busy}>
      <label>Name<input name="name" required maxLength={80} defaultValue={rule?.name} placeholder="Switch to the break scene"/></label>
      <label>When this happens<select value={kind} onChange={event=>setKind(event.target.value as Trigger['kind'])}>
        {Object.entries(triggerNames).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </select></label>
      {kind==='donation'&&<>
        <div className="stream-auto-fields"><label>Minimum donation amount<input name="amount" type="number" min="0" max="1000000" step="0.01" required defaultValue={original?.kind===kind?original.minimum_amount:10}/></label>
          <label>Currency<input name="currency" required pattern="[A-Za-z]{3}" maxLength={3} defaultValue={original?.kind===kind?original.currency:'USD'}/></label></div>
        <p>Runs after a real donation alert finishes, using the original currency.</p>
      </>}
      {kind==='chat_command'&&<>
        <label>Command<input name="command" required pattern="![A-Za-z0-9_\-]{1,24}" maxLength={25} defaultValue={original?.kind===kind?original.command:''} placeholder="!break" autoComplete="off"/></label>
        <div className="stream-auto-fields"><PlatformField any defaultValue={original?.kind===kind?original.platform:undefined}/>
          <label>Who can use it<select name="role" defaultValue={original?.kind===kind?original.role:'moderator'}>
            <option value="moderator">Moderators and streamer</option><option value="everyone">Everyone</option>
          </select></label></div>
        <p>Connect and enable the channel under <Link href="/streamer/?tab=chat">Chat persona</Link>.</p>
      </>}
      {kind==='reward'&&<>
        <RewardFields initial={original?.kind===kind?original:undefined}/>
        <p>Connect the channel with access to rewards. The rule matches new pending redemptions for this reward.</p>
      </>}
      <label>Run this Launchpad button<select name="tile" required defaultValue={rule?.tile_id??''}>
        <option value="" disabled>Choose a saved button</option>
        {rule&&!buttons.some(button=>button.id===rule.tile_id)&&<option value={rule.tile_id}>Button unavailable</option>}
        {buttons.map(button=><option key={button.id} value={button.id}>{button.board} · {button.name}</option>)}
      </select></label>
      <div className="stream-auto-fields"><label>Cooldown in seconds<input name="cooldown" type="number" step="1" min="0" max="3600" required defaultValue={rule?.cooldown_seconds??15}/></label>
        <label className="stream-auto-check"><input type="checkbox" name="enabled" defaultChecked={rule?.enabled??true}/> Enable rule</label></div>
      <div className="stream-auto-actions"><button className="button primary" type="submit">{busy?'Saving…':'Save automation'}</button>
        {rule&&<button className="button small" type="button" onClick={()=>setRemoving(value=>!value)}>{removing?'Keep rule':'Remove rule'}</button>}</div>
      {removing&&<div className="notice stream-auto-actions"><p>Remove this automation?</p><button type="button" className="button small" onClick={onRemove}>Confirm removal</button></div>}
    </fieldset>
  </form>;
}

function RuleTest({rule,actionName,busy,issue,onTest,onRun}:{rule:Rule;actionName:string;busy:boolean;issue:Notice|null;onTest:(sample:unknown)=>void;onRun:()=>void}){
  const [confirm,setConfirm]=useState(false);
  const trigger=rule.trigger;
  function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const fields=new FormData(event.currentTarget);
    if(trigger.kind==='donation')onTest({kind:trigger.kind,amount:Number(fields.get('amount')),currency:asText(fields,'currency').toUpperCase()});
    else if(trigger.kind==='chat_command')onTest({kind:trigger.kind,text:asText(fields,'text'),platform:asText(fields,'platform'),role:asText(fields,'role')});
    else onTest({kind:trigger.kind,platform:asText(fields,'platform'),reward_id:asText(fields,'reward')});
  }
  return <div className="stream-auto-form">
    <p>Check whether a sample matches “{rule.name}”. A trigger test leaves your stream untouched.</p>
    <form onSubmit={submit}><fieldset disabled={busy}>
      {trigger.kind==='donation'&&<div className="stream-auto-fields"><label>Sample amount<input name="amount" type="number" min="0" max="1000000" step="0.01" required defaultValue={trigger.minimum_amount}/></label><label>Sample currency<input name="currency" pattern="[A-Za-z]{3}" maxLength={3} required defaultValue={trigger.currency}/></label></div>}
      {trigger.kind==='chat_command'&&<>
        <label>Sample chat message<input name="text" required maxLength={500} defaultValue={trigger.command}/></label>
        <div className="stream-auto-fields"><PlatformField defaultValue={trigger.platform==='any'?'twitch':trigger.platform}/>
          <label>Sample sender<select name="role" defaultValue={trigger.role==='moderator'?'moderator':'viewer'}>
            <option value="viewer">Viewer</option><option value="moderator">Moderator</option><option value="broadcaster">Streamer</option>
          </select></label></div>
      </>}
      {trigger.kind==='reward'&&<div className="stream-auto-fields"><PlatformField rewards defaultValue={trigger.platform}/><label>Sample reward ID<input name="reward" required maxLength={120} defaultValue={trigger.reward_id}/></label></div>}
      <button className="button primary" type="submit"><FlaskConical size={15}/>Check trigger</button>
    </fieldset></form>
    {issue&&<AutomationNotice notice={issue}/>}
    <details className="stream-auto-run-option"><summary>Run the action on stream</summary>
      <p>This runs the saved Launchpad action “{actionName}” once, even while automations are paused.</p>
      {confirm?<div className="stream-auto-actions"><button type="button" className="button primary" disabled={busy} onClick={onRun}>Confirm and run</button>
        <button type="button" className="button" disabled={busy} onClick={()=>setConfirm(false)}>Cancel</button></div>:
        <button type="button" className="button" disabled={busy} onClick={()=>setConfirm(true)}><Play size={15}/>Prepare one run</button>}
    </details>
  </div>;
}

function AutomationNotice({notice}:{notice:Notice}){
  return <p className={notice.error?'notice error-text':'stream-auto-note'} role={notice.error?'alert':'status'}>{notice.message}</p>;
}

export function StreamAutomationPanel(){
  const [state,setState]=useState<Snapshot|null>(null);
  const [busy,setBusy]=useState(false);
  const [pageNotice,setPageNotice]=useState<Notice|null>(null);
  const [modalNotice,setModalNotice]=useState<Notice|null>(null);
  const [action,setAction]=useState<Action|null>(null);
  const [history,setHistory]=useState(false);
  const [queued,setQueued]=useState<string|null>(null);
  const active=useRef(false);
  const reading=useRef<AbortController|null>(null);

  const load=useCallback(async(quiet=false)=>{
    if(active.current||reading.current)return;
    const controller=new AbortController();
    reading.current=controller;
    try{
      const result=await request<Snapshot>('', 'GET',undefined,controller.signal);
      if(!controller.signal.aborted)setState(result);
    }catch(error){if(!controller.signal.aborted&&!quiet)setPageNotice({message:say(error),error:true});}
    finally{if(reading.current===controller)reading.current=null;}
  },[]);

  useEffect(()=>{
    void load();
    return()=>{reading.current?.abort();reading.current=null;};
  },[load]);
  useEffect(()=>{
    if(!history&&!queued)return;
    return pollWhileVisible(()=>void load(true),2400);
  },[history,queued,load]);
  useEffect(()=>{
    if(queued&&state?.history.some(run=>run.id===queued&&run.status!=='running'))setQueued(null);
  },[state,queued]);

  function open(next:Action){setModalNotice(null);setAction(next);}
  function close(){if(!active.current)setAction(null);}
  async function operation<T>(task:()=>Promise<T>,done:(result:T)=>void,modal=false){
    if(active.current)return;
    const report=modal?setModalNotice:setPageNotice;
    active.current=true;reading.current?.abort();reading.current=null;setBusy(true);report(null);
    try{done(await task());}catch(error){report({message:say(error),error:true});}
    finally{active.current=false;setBusy(false);}
  }
  function save(next:Settings,modal=false){
    void operation(()=>request<Snapshot>('', 'PUT',next),result=>{
      setState(result);setPageNotice({message:result.message??'Automation settings saved.'});
      if(modal)setAction(null);
    },modal);
  }
  function test(rule:Rule,sample:unknown){
    void operation(()=>request<{matched:boolean;message:string}>(`/${rule.id}/test`,'POST',sample),result=>setModalNotice({message:result.message}),true);
  }
  function run(rule:Rule){
    void operation(()=>request<{run_id:string;message:string}>(`/${rule.id}/run`,'POST'),result=>{
      setQueued(result.run_id);setHistory(true);setPageNotice({message:result.message});setAction(null);
    },true);
  }

  return <section className="panel stream-auto" aria-label="Stream automations">
    <div className="panel-header"><div><h2><Workflow size={18}/> Automations</h2><p>Run saved Launchpad buttons after a stream event.</p></div>
      <button type="button" className="icon-button" aria-label="Refresh automations" disabled={busy} onClick={()=>{setPageNotice(null);void load();}}><RefreshCw size={17}/></button></div>
    <div className="panel-content stream-auto-body">
      {pageNotice&&<AutomationNotice notice={pageNotice}/>}
      {state?.message&&state.message!==pageNotice?.message&&<AutomationNotice notice={{message:state.message,error:true}}/>}
      {state?<>
        <div className="stream-auto-actions"><label className="stream-auto-check"><input type="checkbox" role="switch" checked={state.enabled} disabled={busy}
          onChange={event=>save({revision:state.revision,rules:state.rules,enabled:event.target.checked})}/> Enable automations</label>
          <button type="button" className="button primary" disabled={busy||!state.buttons.length} onClick={()=>open({kind:'edit',rule:null,revision:state.revision})}><Plus size={16}/>New automation</button></div>
        {!state.buttons.length&&<p>Save a button in <Link href="/launchpad/board/">Launchpad</Link> to give your first rule an action.</p>}
        {!state.rules.length&&state.buttons.length>0&&<p>Add a rule for a completed donation, a chat command or a channel reward.</p>}
        {state.rules.length>0&&<ul className="stream-auto-list">{state.rules.map(rule=>{
          const button=state.buttons.find(item=>item.id===rule.tile_id);
          return <li key={rule.id}><div><strong>{rule.name}</strong> <span className="stream-auto-state">{rule.enabled?'Enabled':'Off'}</span>
            <p>{describe(rule.trigger)} · {button?.name??'Button unavailable'}</p></div>
            <div className="stream-auto-actions"><button className="button small" aria-label={`Test ${rule.name}`} type="button" disabled={busy} onClick={()=>open({kind:'test',rule})}>Test</button>
              <button className="button small" aria-label={`Edit ${rule.name}`} type="button" disabled={busy} onClick={()=>open({kind:'edit',rule,revision:state.revision})}>Edit</button></div></li>;
        })}</ul>}
        <details open={history} onToggle={event=>setHistory(event.currentTarget.open)} className="stream-auto-history"><summary>Execution history{state.pending>0?` · ${state.pending} waiting`:''}</summary>
          {state.history.length>0?<ul className="stream-auto-list">{state.history.slice(0,20).map(item=><li key={item.id}>
            <div><strong>{item.rule_name}</strong> <span className="stream-auto-state" data-outcome={item.status}>{historyNames[item.status]}</span><p>{item.message}</p></div>
            <time dateTime={item.started_at}>{new Date(item.started_at).toLocaleString()}</time></li>)}</ul>:<p>Finished actions appear here.</p>}
        </details>
        {action?.kind==='edit'&&<ChatDialog id="stream-auto-edit" title={action.rule?'Edit automation':'New automation'} onClose={close}>
          <RuleEditor rule={action.rule} buttons={state.buttons} busy={busy} issue={modalNotice} onSave={rule=>save({revision:action.revision,
            enabled:state.enabled,rules:action.rule?state.rules.map(item=>item.id===rule.id?rule:item):[...state.rules,rule]},true)}
            onRemove={()=>save({revision:action.revision,enabled:state.enabled,rules:state.rules.filter(item=>item.id!==action.rule?.id)},true)}/>
        </ChatDialog>}
        {action?.kind==='test'&&<ChatDialog id="stream-auto-test" title="Test automation" onClose={close}>
          <RuleTest rule={action.rule} actionName={state.buttons.find(item=>item.id===action.rule.tile_id)?.name??'Unavailable button'} busy={busy} issue={modalNotice} onTest={sample=>test(action.rule,sample)} onRun={()=>run(action.rule)}/>
        </ChatDialog>}
      </>:!pageNotice&&<p role="status">Loading automations…</p>}
    </div>
  </section>;
}
