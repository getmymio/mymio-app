'use client';

import {useRef,useState} from 'react';
import {RefreshCw} from 'lucide-react';
import {padError,type ChatPlatform,type PadCommand,type PadState,type QuickPollDefaults,type QuickPollSettings} from './launchpad-types';

const destinations=[
  {id:'twitch:twitch',label:'Twitch poll'}, {id:'youtube:youtube',label:'YouTube poll'},
  {id:'chat:twitch',label:'Twitch chat vote'}, {id:'chat:kick',label:'Kick chat vote'},
  {id:'chat:youtube',label:'YouTube chat vote'},
] as const;
const pollTarget=(value:string)=>value.split(':') as [QuickPollSettings['target'],ChatPlatform];
const platformLabel:Record<ChatPlatform,string>={twitch:'Twitch',kick:'Kick',youtube:'YouTube'};
const providerSetup:Partial<Record<string,string>>={
  'twitch:twitch':'Connect Twitch with poll permissions on the streaming computer.',
  'youtube:youtube':'Connect YouTube with poll permissions and start a broadcast with live chat.',
  'chat:kick':'Connect Kick and its StreamElements chat feed. Turn on Chat bot and Chat tools for Kick.',
};
type NativeTarget='twitch'|'youtube';

export const initialQuickPoll:QuickPollSettings={target:'twitch',platform:'twitch',title:'',choices:['Yes','No'],duration:60};

export function canStartPoll(state:PadState,settings:Pick<QuickPollSettings,'target'|'platform'>){
  if(settings.target==='twitch')return Boolean(state.twitch?.capabilities?.polls_manage);
  if(settings.target==='youtube')return Boolean(state.chatbot?.youtube.capabilities?.polls_manage);
  const bot=state.chatbot;
  const provider=settings.platform==='twitch'?state.twitch:bot?.[settings.platform];
  return Boolean(bot?.enabled&&bot.chat_tools&&bot.platforms.includes(settings.platform)&&bot.chat_inputs?.[settings.platform]&&provider?.capabilities?.chat_send);
}

function canReadNative(state:PadState,target:NativeTarget){
  if(target==='youtube')return Boolean(state.chatbot?.youtube.capabilities?.polls_manage);
  const capabilities=state.twitch?.capabilities;
  return Boolean(capabilities?.polls_read||capabilities?.polls_manage);
}

export function pollForSubmit(settings:QuickPollSettings){
  return {...settings,title:settings.title.trim(),choices:settings.choices.map(choice=>choice.trim()).filter(Boolean),
    duration:settings.target==='youtube'?initialQuickPoll.duration:settings.duration};
}

export function choiceLimits(target:QuickPollSettings['target']){
  return target==='chat'?{count:6,length:40}:target==='youtube'?{count:4,length:50}:{count:5,length:25};
}

export function pollQuestionLimit(target:QuickPollSettings['target']){
  return target==='twitch'?60:target==='youtube'?100:80;
}

export function pollDestinationLabel(settings:Pick<QuickPollSettings,'target'|'platform'>){
  return destinations.find(item=>item.id===settings.target+':'+settings.platform)?.label;
}

export function pollSetupHint(state:PadState,settings:Pick<QuickPollSettings,'target'|'platform'>){
  if(settings.target!=='chat'&&canReadNative(state,settings.target))return 'This connection can view polls. Grant poll management permission to start or end one.';
  return providerSetup[settings.target+':'+settings.platform]??`Connect ${platformLabel[settings.platform]} in Streamer and turn on Chat bot and Chat tools for that channel.`;
}

type FieldsProps<T=QuickPollSettings>={value:T;onChange:(value:T)=>void;state?:PadState};

function PollDestination<T extends QuickPollDefaults>({value,onChange,state,disabled=false}:FieldsProps<T>&{disabled?:boolean}){
  return <label>Poll destination<select value={value.target+':'+value.platform} disabled={disabled} onChange={event=>{
    const [target,platform]=pollTarget(event.target.value);
    onChange({...value,target,platform});
  }}>
    {destinations.map(item=>{
      const [target,platform]=pollTarget(item.id);
      const availability=!state||canStartPoll(state,{target,platform})?'':target!=='chat'&&canReadNative(state,target)?' (view only)':' (setup needed)';
      return <option key={item.id} value={item.id}>{item.label}{availability}</option>;
    })}
  </select></label>;
}

function PollDuration<T extends QuickPollDefaults>({value,onChange}:FieldsProps<T>){
  return value.target!=='youtube'&&<label>Duration in seconds<input type="number" min={15} max={1800} required value={value.duration||''}
    onChange={event=>onChange({...value,duration:Number(event.target.value)})}/></label>;
}

function PollFormFields({value,onChange}:{value:QuickPollSettings;onChange:(value:QuickPollSettings)=>void}){
  const {count,length}=choiceLimits(value.target);
  return <>
    <label>Poll question<input value={value.title} required maxLength={pollQuestionLimit(value.target)}
      onChange={event=>onChange({...value,title:event.target.value})}/></label>
    <label>Choices <small>2 to {count}, one per line, up to {length} characters each</small>
      <textarea value={value.choices.join('\n')} required rows={3} maxLength={250} onChange={event=>onChange({...value,choices:event.target.value.split('\n')})}/>
    </label>
    <PollDuration value={value} onChange={onChange}/>
    {value.target==='chat'&&<p>Viewers vote in chat using <code>!vote</code> and their choice number.</p>}
  </>;
}

export function QuickPollFields({value,onChange,state}:FieldsProps){
  return <><PollDestination value={value} onChange={onChange} state={state}/><PollFormFields value={value} onChange={onChange}/></>;
}

export function QuickPollDefaultFields({value,onChange,state}:FieldsProps<QuickPollDefaults>){
  return <><PollDestination value={value} onChange={onChange} state={state}/><PollDuration value={value} onChange={onChange}/></>;
}

type NativePoll={id:string;title:string;status:string;choices:{title:string;votes?:number}[]};

function defaultDestination(state:PadState){
  const available=destinations.find(item=>{
    const [target,platform]=pollTarget(item.id);
    return canStartPoll(state,{target,platform});
  })??destinations.find(item=>{
    const [target]=pollTarget(item.id);
    return target!=='chat'&&canReadNative(state,target);
  });
  if(!available)return initialQuickPoll;
  const [target,platform]=pollTarget(available.id);
  return {...initialQuickPoll,target,platform};
}

export function defaultPollDefaults(state:PadState):QuickPollDefaults{
  const {target,platform,duration}=defaultDestination(state);
  return {target,platform,duration};
}

export function LaunchpadQuickPoll({state,ready,command}:{state:PadState;ready:boolean;command:PadCommand}){
  const [settings,setSettings]=useState(()=>defaultDestination(state));
  const [working,setWorking]=useState('');
  const pending=useRef(false);
  const [feedback,setFeedback]=useState<{message:string;error?:boolean}|null>(null);
  const [polls,setPolls]=useState<Partial<Record<NativeTarget,NativePoll[]>>>({});
  const native=settings.target==='chat'?null:settings.target;
  const createAvailable=canStartPoll(state,settings);
  const readAvailable=native&&canReadNative(state,native);
  const localPoll=state.chatbot?.poll;
  const activeNative=native?polls[native]?.filter(poll=>poll.status.toLowerCase()==='active'):undefined;
  const hasActive=native?Boolean(activeNative?.length):Boolean(localPoll?.open);
  const nativeResult=native&&activeNative?.length===0?polls[native]?.[0]:undefined;
  const setupHint=pollSetupHint(state,settings);

  async function perform(op:string,values:Record<string,unknown>,target:NativeTarget|null=native){
    if(!ready||pending.current)return;
    pending.current=true;
    setWorking(op);setFeedback(null);
    try{
      const result=await command<{message?:string;polls?:NativePoll[]}>(op,values);
      if(target&&result.polls)setPolls(current=>({...current,[target]:result.polls}));
      if(result.message)setFeedback({message:result.message});
    }catch(error){setFeedback({message:padError(error),error:true});}
    finally{pending.current=false;setWorking('');}
  }

  function startPoll(){
    if(!createAvailable||hasActive||!ready||pending.current)return;
    const payload=pollForSubmit(settings);
    const {count,length}=choiceLimits(payload.target);
    const choices=payload.choices;
    if(!payload.title){setFeedback({message:'Enter a poll question.',error:true});return;}
    if(choices.length<2||choices.length>count||choices.some(choice=>choice.length>length)){
      setFeedback({message:`Enter 2 to ${count} choices, each with up to ${length} characters.`,error:true});return;
    }
    if(new Set(choices.map(choice=>choice.toLowerCase())).size!==choices.length){
      setFeedback({message:'Enter different text for each choice.',error:true});return;
    }
    void perform('chatbot_poll_start',payload);
  }

  const busy=Boolean(working);
  return <div className="lp-ground-stack lp-quick-poll" aria-busy={busy}>
    <div className="lp-actions lp-quick-poll-destination" style={{alignItems:'end'}}>
      <PollDestination value={settings} onChange={value=>{setSettings(value);setFeedback(null);}} state={state} disabled={busy}/>
      {native&&readAvailable&&<button type="button" className="lp-button" disabled={!ready||busy}
        onClick={()=>void perform(native+'_polls',{})}><RefreshCw size={15}/> {working===native+'_polls'?'Refreshing polls…':'Refresh polls'}</button>}
    </div>

    {feedback&&<p role={feedback.error?'alert':'status'} className={feedback.error?'lp-error':undefined}>{feedback.message}</p>}
    {localPoll&&(localPoll.open||settings.target==='chat')&&<article className="lp-ground-engagement">
      <p className="lp-ground-meta">{platformLabel[localPoll.platform]} chat vote · {localPoll.open?'Open':'Closed'}</p>
      <strong>{localPoll.title}</strong>
      <p>{localPoll.choices.map(choice=>`${choice.name} ${choice.votes}`).join(' · ')}</p>
      {localPoll.open&&<button type="button" className="lp-button" disabled={!ready||busy}
        onClick={()=>void perform('chatbot_poll_end',{target:'chat'},null)}>End chat vote</button>}
    </article>}
    {native&&activeNative?.map(poll=><article key={poll.id} className="lp-ground-engagement">
      <p className="lp-ground-meta">{platformLabel[native]} poll · Open</p>
      <strong>{poll.title}</strong>
      <p>{poll.choices.map(choice=>`${choice.title} ${choice.votes??0}`).join(' · ')}</p>
      {createAvailable&&<button type="button" className="lp-button" disabled={!ready||busy}
        onClick={()=>void perform('chatbot_poll_end',{id:poll.id,target:native})}>End poll</button>}
    </article>)}
    {native&&nativeResult&&<article className="lp-ground-engagement">
      <p className="lp-ground-meta">Latest {platformLabel[native]} poll result</p>
      <strong>{nativeResult.title}</strong>
      <p>{nativeResult.choices.map(choice=>`${choice.title} ${choice.votes??0}`).join(' · ')}</p>
    </article>}
    {native&&activeNative?.length===0&&!nativeResult&&<p>No active {platformLabel[native]} poll.</p>}

    {createAvailable&&!hasActive&&<form className="lp-ground-stack" onSubmit={event=>{event.preventDefault();startPoll();}}>
      <fieldset className="lp-ground-stack" disabled={!ready||busy} style={{border:0,margin:0,minWidth:0,padding:0}}>
        <PollFormFields value={settings} onChange={setSettings}/>
        <button type="submit" className="lp-primary" disabled={!ready||busy}>{working==='chatbot_poll_start'?'Starting poll…':'Start poll'}</button>
      </fieldset>
    </form>}
    {!createAvailable&&<p className="lp-notice">{setupHint}</p>}
  </div>;
}
