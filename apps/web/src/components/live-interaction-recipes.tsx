'use client';

import {useEffect,useRef,useState} from 'react';
import {ArrowDown,ArrowRight,ArrowUp,ChevronRight,Clapperboard,GitBranch,Plus,Trash2,Workflow} from 'lucide-react';
import {api} from '@/lib/api';
import {createStep,props,stepNames,triggerNames,type Button,type Layer,type Recipe,type Step,type Trigger,type TriggerKind} from './live-interactions-types';

const statusNames={manual:'Manually',donation:'After approval',chat:'From chat',reward:'From a reward',speech_end:'After speech',
  impact:'On a hit',animation_end:'After animation',timer_end:'After countdown',milestone:'At goal'} as const;
const platforms={twitch:'Twitch',kick:'Kick',youtube:'YouTube'} as const;
const plainSteps=(Object.keys(stepNames) as Step['type'][]).filter(kind=>kind!=='branch');
type MotionAction={recipeId:string;index:number};

export function summarizeStep(step:Step,layers:Layer[],buttons:Button[]=[]) {
  const layer='target' in step?layers.find(item=>item.id===step.target)?.label:undefined;
  switch(step.type){
    case 'wait':return `${step.seconds} s`;
    case 'spawn':return `${step.count??1} × ${props[step.prop]}${layer?' · '+layer:''}`;
    case 'animate':return layer?`${layer} · ${step.keyframes.length} keyframes`:'Choose a layer';
    case 'visibility':return `${step.visible?'Show':'Hide'} ${layer??'layer'}`;
    case 'message':return step.text;
    case 'score':case 'counter':return `${step.value>0?'+':''}${step.value}${layer?' · '+layer:''}`;
    case 'timer':return `${step.seconds>0?'+':''}${step.seconds} s`;
    case 'game':return {coin:'Coin flip',dice:'Roll a die',wheel:'Choice wheel'}[step.game];
    case 'launchpad':return buttons.find(item=>item.id===step.target)?.name??'Choose a button';
    case 'facecast':return step.target||'Choose an effect';
    case 'highlight':return step.text||'Add a marker to the live show';
    case 'branch':return `${step.then.length} if matched · ${step.otherwise?.length??0} otherwise`;
  }
}

function NumberField({label,value,min,max,step=1,change,optional,placeholder}:{
  label:string;value?:number;min:number;max:number;step?:number;change:(value:number|undefined)=>void;optional?:boolean;placeholder?:string;
}){
  return <label>{label}<input type="number" min={min} max={max} step={step} value={value??''} required={!optional} placeholder={placeholder}
    onChange={event=>{const input=event.target.value;change(input===''?undefined:Number(input));}}/></label>;
}

function LayerField({layers,value,change,label='Target layer',optional=false}:{layers:Layer[];value?:string;change:(id:string|undefined)=>void;label?:string;optional?:boolean}){
  return <label>{label}<select value={value??''} onChange={event=>change(event.target.value||undefined)} required={!optional}>
    <option value="">{optional?'Any or automatic':'Choose a layer'}</option>
    {value&&!layers.some(layer=>layer.id===value)&&<option value={value}>Missing layer</option>}
    {layers.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
  </select></label>;
}

function PlatformField({value,change,reward=false}:{value?:Trigger['platform'];change:(value:Trigger['platform'])=>void;reward?:boolean}){
  return <label>Platform<select value={value??(reward?'twitch':'any')} onChange={event=>change(event.target.value as Trigger['platform'])}>
    {!reward&&<option value="any">Any connected platform</option>}
    {Object.entries(platforms).filter(([id])=>!reward||id!=='youtube').map(([id,label])=><option key={id} value={id}>{label}</option>)}
  </select></label>;
}

function RewardFields({trigger,change}:{trigger:Trigger;change:(trigger:Trigger)=>void}){
  const [choices,setChoices]=useState<{id:string;title:string;cost:number}[]|null>(null);
  const [issue,setIssue]=useState('');
  const [loading,setLoading]=useState(false);
  const lifetime=useRef<AbortController|null>(null);
  useEffect(()=>()=>lifetime.current?.abort(),[]);
  async function load(){
    lifetime.current?.abort();
    const request=new AbortController();
    lifetime.current=request;setLoading(true);setIssue('');
    try{
      const result=await api<{rewards:{id:string;title:string;cost:number}[]}>(`/api/chatbot/live/${trigger.platform??'twitch'}/rewards`,
        {headers:{'X-Mymio-Launchpad':'1'},signal:request.signal});
      if(!request.signal.aborted)setChoices(result.rewards);
    }catch(error){if(!request.signal.aborted)setIssue(error instanceof Error?error.message:'Could not list channel rewards.');}
    finally{if(!request.signal.aborted)setLoading(false);}
  }
  return <>
    <div className="li-fields">
      <PlatformField reward value={trigger.platform} change={platform=>{
        lifetime.current?.abort();setLoading(false);setIssue('');setChoices(null);change({...trigger,platform,reward_id:undefined});
      }}/>
      {choices?.length?<label>Channel reward<select value={trigger.reward_id??''} required onChange={event=>change({...trigger,reward_id:event.target.value})}>
        <option value="">Choose reward</option>
        {choices.map(item=><option key={item.id} value={item.id}>{item.title} · {item.cost} points</option>)}
      </select></label>:<label>Reward ID<input value={trigger.reward_id??''} maxLength={120}
        onChange={event=>change({...trigger,reward_id:event.target.value})} placeholder="Load rewards to choose one" required/></label>}
    </div>
    <button type="button" className="button small" disabled={loading} onClick={()=>void load()}>{loading?'Loading rewards…':'Load rewards'}</button>
    {!!issue&&<p role="alert">{issue}</p>}{choices?.length===0&&<p role="status">No rewards are available on this channel.</p>}
  </>;
}

export function InteractionRecipes({recipes,layers,buttons,current,select,change,add,remove,motion,disabled}:{
  recipes:Recipe[];layers:Layer[];buttons:Button[];current:Recipe|null;select:(id:string)=>void;
  change:(recipe:Recipe)=>void;add:()=>void;remove:(id:string)=>void;motion:(action:MotionAction)=>void;disabled?:boolean;
}){
  const [confirmRemoval,setConfirmRemoval]=useState('');
  function recipePatch(patch:Partial<Recipe>){if(current)change({...current,...patch});}
  const trigger=current?.trigger;
  return <div className="li-editor">
    <aside className="li-list">
      <div className="li-list-heading"><h3>Interactions</h3><button type="button" className="icon-button" aria-label="Add interaction" onClick={add} disabled={disabled}><Plus size={16}/></button></div>
      {recipes.length?<ul>{recipes.map(item=><li key={item.id}><button type="button" data-selected={current?.id===item.id}
        aria-pressed={current?.id===item.id} onClick={()=>{select(item.id);setConfirmRemoval('');}}>
        <Workflow size={15}/><span><strong>{item.name||'Untitled interaction'}</strong><small>{item.enabled?statusNames[item.trigger.kind]:'Off'}</small></span>
        <ChevronRight size={14}/>
      </button></li>)}</ul>:<p>Choose a template or add your own interaction.</p>}
    </aside>
    {current&&trigger?<div className="li-form">
      <div className="li-list-heading"><h3>{current.name||'Untitled interaction'}</h3>
        <label className="li-switch"><input type="checkbox" checked={current.enabled} onChange={event=>recipePatch({enabled:event.target.checked})}/>Enabled</label>
      </div>
      <label>Interaction name<input maxLength={80} value={current.name} required onChange={event=>recipePatch({name:event.target.value})}/></label>
      <section className="li-section" aria-label="When to run">
        <label><strong>Start when</strong><select value={trigger.kind} onChange={event=>{
          const kind=event.target.value as TriggerKind;
          recipePatch({trigger:{kind,...(kind==='chat'?{command:'!spin'}:kind==='reward'?{platform:'twitch'}:kind==='donation'?{minimum:1}:kind==='impact'?{target:layers.find(item=>item.kind==='zone')?.id}:{})}});
        }}>{Object.entries(triggerNames).map(([id,name])=><option value={id} key={id}>{name}</option>)}</select></label>
        {trigger.kind==='donation'&&<div className="li-fields">
          <NumberField label="Minimum amount" value={trigger.minimum??0} min={0} max={100000} step={.01} change={minimum=>recipePatch({trigger:{...trigger,minimum}})}/>
          <label>Currency<select value={trigger.currency??''} onChange={event=>recipePatch({trigger:{...trigger,currency:event.target.value||undefined}})}>
            <option value="">Any currency</option>{['PLN','USD','EUR','GBP','SEK','CAD','AUD','CZK','JPY'].map(item=><option key={item}>{item}</option>)}
          </select></label>
        </div>}
        {trigger.kind==='chat'&&<div className="li-fields"><label>Command<input value={trigger.command??''} onChange={event=>recipePatch({trigger:{...trigger,command:event.target.value}})}
          maxLength={25} placeholder="!spin" required/></label>
          <PlatformField value={trigger.platform} change={platform=>recipePatch({trigger:{...trigger,platform}})}/>
        </div>}
        {trigger.kind==='reward'&&<RewardFields trigger={trigger} change={value=>recipePatch({trigger:value})}/>}
        {(['impact','animation_end','milestone'] as TriggerKind[]).includes(trigger.kind)&&
          <LayerField value={trigger.target} change={target=>recipePatch({trigger:{...trigger,target}})} optional
            layers={layers.filter(layer=>trigger.kind==='impact'?layer.kind==='zone':trigger.kind==='milestone'?layer.kind==='counter':true)}/>}
      </section>
      <details className="li-fold"><summary>Conditions and queue</summary>
        <div className="li-fields"><NumberField label="Cooldown after a run (s)" value={current.cooldown_seconds} min={0} max={3600}
          change={cooldown=>recipePatch({cooldown_seconds:cooldown??0})}/>
          <label>If the interaction is already running<select value={current.policy} onChange={event=>recipePatch({policy:event.target.value as Recipe['policy']})}>
            <option value="queue">Queue the next event</option><option value="drop">Skip the next event</option><option value="replace">Replace the current run</option>
          </select></label>
          {trigger.kind==='chat'&&<label>Who can start it<select value={trigger.role??'everyone'}
            onChange={event=>recipePatch({trigger:{...trigger,role:event.target.value as Trigger['role']}})}>
            <option value="everyone">Everyone</option><option value="moderator">Moderators and streamer</option>
          </select></label>}
        </div>
        <div className="li-wiring" aria-label="Interaction flow"><span>{triggerNames[trigger.kind]}</span>
          {current.steps.length?current.steps.map((step,index)=><div key={index}><ArrowRight size={14}/><span>
            {step.type==='branch'?<><GitBranch size={13}/>If / else</>:stepNames[step.type]}
          </span></div>):<div><ArrowRight size={14}/><span>Choose an action</span></div>}
        </div>
        <AddStep advanced label="Add conditional branch" only="branch" layers={layers} buttons={buttons} disabled={current.steps.length>=24}
          add={step=>recipePatch({steps:[...current.steps,step]})}/>
      </details>
      <div className="li-list-heading"><h3>Then do this</h3><span>{current.steps.length} actions</span></div>
      <ActionList steps={current.steps} layers={layers} buttons={buttons}
        change={steps=>recipePatch({steps})} onMotion={index=>motion({recipeId:current.id,index})}/>
      <button type="button" className="text-button li-danger" onClick={()=>setConfirmRemoval(current.id)}><Trash2 size={15}/>Remove interaction</button>
      {confirmRemoval===current.id&&<div className="li-banner"><span>Remove “{current.name}” from this draft?</span>
        <button type="button" className="button small" onClick={()=>{remove(current.id);setConfirmRemoval('');}}>Remove</button>
        <button type="button" className="button small" onClick={()=>setConfirmRemoval('')}>Cancel</button></div>}
    </div>:<div className="li-empty"><Workflow size={26}/><p>Choose an interaction to edit its trigger and actions.</p><button type="button" className="button primary" onClick={add} disabled={disabled}><Plus size={16}/>Add interaction</button></div>}
  </div>;
}

function AddStep({layers,buttons,add,advanced=false,label='Add an action',only,disabled}:{
  layers:Layer[];buttons:Button[];add:(step:Step)=>void;advanced?:boolean;label?:string;only?:Step['type'];disabled?:boolean;
}){
  if(only)return <button type="button" className="button small" disabled={disabled} onClick={()=>add(createStep(only,layers,buttons))}><GitBranch size={14}/>{label}</button>;
  const available=advanced?Object.keys(stepNames) as Step['type'][]:plainSteps;
  return <label className="li-add-action"><Plus size={17}/><select aria-label={label} disabled={disabled} value="" onChange={event=>{
    if(event.target.value)add(createStep(event.target.value as Step['type'],layers,buttons));
  }}><option value="">{label}</option>{available.map(type=><option key={type} value={type}>{stepNames[type]}</option>)}</select></label>;
}

function ActionList({steps,layers,buttons,change,onMotion,nested=false}:{
  steps:Step[];layers:Layer[];buttons:Button[];change:(steps:Step[])=>void;onMotion?:(index:number)=>void;nested?:boolean;
}){
  const [opened,setOpened]=useState<number|null>(null);
  function move(index:number,direction:-1|1){
    const rows=[...steps],target=index+direction;
    if(target<0||target>=rows.length)return;
    [rows[index],rows[target]]=[rows[target],rows[index]];
    change(rows);setOpened(target);
  }
  return <div className="li-action-list">
    {!!steps.length&&<ol>{steps.map((step,index)=><li key={index}>
      <div className="li-action-head">
        <button type="button" className="li-action-toggle" aria-expanded={opened===index} onClick={()=>setOpened(opened===index?null:index)}>
          <span className="li-step-icon">{step.type==='branch'?<GitBranch size={15}/>:index+1}</span>
          <span><strong>{stepNames[step.type]}</strong><small>{summarizeStep(step,layers,buttons)}</small></span><ChevronRight size={15}/>
        </button>
        <div className="li-action-order">
          <button type="button" className="icon-button" aria-label={`Move action ${index+1} up`} disabled={!index} onClick={()=>move(index,-1)}><ArrowUp size={14}/></button>
          <button type="button" className="icon-button" aria-label={`Move action ${index+1} down`} disabled={index===steps.length-1} onClick={()=>move(index,1)}><ArrowDown size={14}/></button>
          <button type="button" className="icon-button li-danger" aria-label={`Remove action ${index+1}`} onClick={()=>{change(steps.filter((_,i)=>i!==index));setOpened(null);}}><Trash2 size={14}/></button>
        </div>
      </div>
      {opened===index&&<StepFields value={step} layers={layers} buttons={buttons} change={row=>change(steps.map((item,i)=>i===index?row:item))}
        onMotion={onMotion?()=>onMotion(index):undefined}/>}
    </li>)}</ol>}
    <AddStep layers={layers} buttons={buttons} disabled={steps.length>=(nested?12:24)} label={nested?'Add branch action':'Add an action'}
      add={item=>{change([...steps,item]);setOpened(steps.length);}}/>
  </div>;
}

const facecastEffects={'tomato':'Tomato','snowball':'Snowball','water':'Drink water','heart':'Heart','glasses':'Glasses','headphones':'Headphones',
  'chair':'Chair','bubble':'Bubble','wheelchair':'Wheelchair','rainbow':'Rainbow','splashgun':'Splash gun','partyhat':'Party hat',
  'confetti':'Confetti','pettreat':'Pet treat','dinosaur':'Dinosaur outfit'};

function StepFields({value,layers,buttons,change,onMotion}:{
  value:Step;layers:Layer[];buttons:Button[];change:(value:Step)=>void;onMotion?:()=>void;
}){
  let fields;
  switch(value.type){
    case 'wait':fields=<NumberField label="Wait (seconds)" value={value.seconds} min={0} max={30} step={.1} change={seconds=>change({...value,seconds:seconds??1})}/>;break;
    case 'spawn':fields=<>
      <div className="li-fields"><label>Prop<select value={value.prop} onChange={event=>change({...value,prop:event.target.value as typeof value.prop})}>
        {Object.entries(props).map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select></label>
        <NumberField label="How many" value={value.count??1} min={1} max={36} change={count=>change({...value,count})}/>
        <LayerField label="Aim at" value={value.target} layers={layers} change={target=>change({...value,target})} optional/>
      </div>
      <details className="li-fold"><summary>Physics</summary>
        <div className="li-fields">
          <NumberField label="Throw strength" value={value.power??1} min={.1} max={2} step={.05} change={power=>change({...value,power})}/>
          <NumberField label="Gravity" value={value.gravity??.9} min={0} max={3} step={.05} change={gravity=>change({...value,gravity})}/>
          <NumberField label="Bounce" value={value.bounce??.6} min={0} max={1} step={.05} change={bounce=>change({...value,bounce})}/>
          <NumberField label="Lifetime (s)" value={value.ttl??4} min={1} max={30} change={ttl=>change({...value,ttl})}/>
        </div>
        <label className="li-switch"><input type="checkbox" checked={value.interactive??false} onChange={event=>change({...value,interactive:event.target.checked})}/>Trigger an interaction when the prop hits</label>
      </details>
    </>;break;
    case 'animate':fields=<><LayerField layers={layers} value={value.target} change={target=>change({...value,target:target??''})}/>
      {onMotion?<button type="button" className="button small" onClick={onMotion}><Clapperboard size={15}/>Edit on timeline</button>:
        <p>This branch plays the default entrance animation on the selected layer.</p>}
    </>;break;
    case 'visibility':fields=<><LayerField layers={layers} value={value.target} change={target=>change({...value,target:target??''})}/>
      <label className="li-switch"><input type="checkbox" checked={value.visible} onChange={event=>change({...value,visible:event.target.checked})}/>Show the layer</label></>;break;
    case 'message':fields=<>
      <label>Message<input maxLength={160} value={value.text} required onChange={event=>change({...value,text:event.target.value})}/></label>
      <div className="li-fields"><LayerField layers={layers} value={value.target} change={target=>change({...value,target})} label="Display on" optional/>
        <NumberField label="Keep visible (s)" value={value.seconds??3} min={.5} max={25} step={.5} change={seconds=>change({...value,seconds})}/>
      </div>
      <small>Use {'{actor}'}, {'{amount}'} or {'{result}'} to include event details.</small>
    </>;break;
    case 'score':fields=<NumberField label="Points" value={value.value} min={-1000} max={1000} change={points=>change({...value,value:points??1})}/>;break;
    case 'counter':fields=<div className="li-fields">
      <LayerField label="Counter" layers={layers.filter(item=>item.kind==='counter')} value={value.target} change={target=>change({...value,target:target??''})}/>
      <NumberField label="Change by" value={value.value} min={-100000} max={100000} change={points=>change({...value,value:points??1})}/>
      <NumberField label="Goal (optional)" value={value.threshold} min={1} max={100000} placeholder="e.g. 10" optional change={threshold=>change({...value,threshold})}/>
    </div>;break;
    case 'timer':fields=<div className="li-fields">
      <NumberField label="Seconds to add or subtract" value={value.seconds} min={-3600} max={3600} change={seconds=>change({...value,seconds:seconds??0})}/>
      <NumberField label="Maximum time (s)" value={value.max_seconds??3600} min={1} max={86400} change={max_seconds=>change({...value,max_seconds})}/>
    </div>;break;
    case 'game':fields=<GameFields value={value} change={change}/>;break;
    case 'launchpad':fields=<label>Launchpad button<select required value={value.target} onChange={event=>change({...value,target:event.target.value})}>
      <option value="">Choose a button</option>{buttons.map(item=><option key={item.id} value={item.id}>{item.board} · {item.name}</option>)}
    </select></label>;break;
    case 'facecast':fields=<label>Facecast effect<select required value={value.target} onChange={event=>change({...value,target:event.target.value})}>
      <option value="">Choose an effect</option>
      {value.target&&!Object.hasOwn(facecastEffects,value.target)&&<option>{value.target}</option>}
      {Object.entries(facecastEffects).map(([effect,label])=><option key={effect} value={effect}>{label}</option>)}
    </select></label>;break;
    case 'highlight':fields=<><label>Marker note<input maxLength={120} value={value.text??''} onChange={event=>change({...value,text:event.target.value})}/></label>
      <a className="button small" href="/live/streamer/#viewer-highlights" target="_blank" rel="noreferrer">Open Viewer highlights</a></>;break;
    case 'branch':fields=<>
      <div className="li-fields">
        <label>If<select value={value.field} onChange={event=>{
          const field=event.target.value as typeof value.field;
          change({...value,field,value:field==='result'?'Heads':10,operator:field==='result'?'eq':'gte'});
        }}><option value="amount">Donation amount</option><option value="score">Viewer score</option><option value="counter">Counter</option><option value="result">Game result</option></select></label>
        <label>Comparison<select value={value.operator} onChange={event=>change({...value,operator:event.target.value as typeof value.operator})}>
          <option value="eq">Equals</option>{value.field!=='result'&&<><option value="gte">At least</option><option value="lte">At most</option></>}
        </select></label>
        {value.field==='result'?<label>Result<input value={String(value.value)} maxLength={50} onChange={event=>change({...value,value:event.target.value})}/></label>:
          <NumberField label="Value" value={Number(value.value)} min={-100000} max={100000} change={amount=>change({...value,value:amount??0})}/>}
      </div>
      {value.field==='counter'&&<LayerField label="Counter" layers={layers.filter(item=>item.kind==='counter')} value={value.target} change={target=>change({...value,target})}/>}
      <h4>When matched</h4><ActionList steps={value.then} layers={layers} buttons={buttons} nested change={then=>change({...value,then})}/>
      <h4>Otherwise</h4><ActionList steps={value.otherwise??[]} layers={layers} buttons={buttons} nested change={otherwise=>change({...value,otherwise})}/>
    </>;break;
  }
  return <div className="li-action-fields">{fields}</div>;
}

function GameFields({value,change}:{value:Extract<Step,{type:'game'}>;change:(value:Step)=>void}){
  const choices=value.choices??['Option 1','Option 2'];
  return <><label>Game<select value={value.game} onChange={event=>{
    const game=event.target.value as typeof value.game;
    change({type:'game',game,choices:game==='wheel'?choices:undefined});
  }}>
    <option value="coin">Coin flip</option><option value="dice">Roll a die</option><option value="wheel">Choice wheel</option>
  </select></label>
    {value.game==='wheel'&&<fieldset><legend>Wheel choices</legend>{choices.map((item,index)=><div className="li-choice" key={index}>
      <input value={item} maxLength={35} aria-label={`Choice ${index+1}`} onChange={event=>change({...value,choices:choices.map((part,i)=>i===index?event.target.value:part)})}/>
      <button type="button" className="icon-button" aria-label={`Remove choice ${index+1}`} disabled={choices.length<=2}
        onClick={()=>change({...value,choices:choices.filter((_,i)=>i!==index)})}><Trash2 size={15}/></button>
    </div>)}
      <button type="button" className="button small" disabled={choices.length>=12} onClick={()=>change({...value,choices:[...choices,'Option '+(choices.length+1)]})}><Plus size={14}/>Add choice</button>
    </fieldset>}
  </>;
}
