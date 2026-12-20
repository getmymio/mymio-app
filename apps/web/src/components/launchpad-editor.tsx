'use client';

import {useEffect,useId,useState} from 'react';
import {ArrowDown,ArrowUp,Check,Copy,Hand,Plus,Repeat2,Save,Trash2} from 'lucide-react';
import {LaunchpadDialog} from './launchpad-device';
import {LarynxCycleFields,LarynxPresetOptions,LarynxTargetFields} from './launchpad-larynx-fields';
import type {PadPresetStarter} from './launchpad-presets';
import {QuickPollDefaultFields,QuickPollFields,defaultPollDefaults,initialQuickPoll,pollForSubmit} from './launchpad-quick-poll';
import {newStep,restoresOnRelease,stepLabels,tileColors,tileIcons,tileIcon} from './launchpad-tiles';
import {boardButtonLimit,padError,padId,type PadBoard,type PadButtonBehavior,type PadChoice,type PadCommand,type PadState,type PadStep,type PadSwitchValue,type PadTile,type PadToggleOption,type QuickPollDefaults} from './launchpad-types';
import './launchpad-editor.css';

export function PadChoiceSelect({value,options,onChange,placeholder,label}:{value:string|null|undefined;options:PadChoice[];onChange:(v:string|null)=>void;placeholder:string;label?:string}){
  return <select aria-label={label} value={value??''} onChange={e=>onChange(e.target.value||null)}><option value="">{placeholder}</option>
    {value&&!options.some(o=>o.id===value)&&<option value={value}>Unavailable selection</option>}{options.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select>;
}
type Targets={scenes?:string[];inputs?:string[];media?:string[];items?:Array<string|{sourceName?:string;source?:string;name?:string}>};
function SwitchField({label,value,onChange,onLabel,offLabel,allowToggle}:{
  label:string;value:PadSwitchValue;onChange:(value:PadSwitchValue)=>void;onLabel:string;offLabel:string;allowToggle?:boolean;
}){
  return <label>{label}<select value={String(value)} onChange={event=>onChange(event.target.value==='toggle'?'toggle':event.target.value==='true')}>
    <option value="true">{onLabel}</option><option value="false">{offLabel}</option>
    {(allowToggle||value==='toggle')&&<option value="toggle">Switch based on current state</option>}
  </select></label>;
}

function StepEdit({step,change,state,command,index,moderatorTip,allowTemporary}:{step:PadStep;change:(s:PadStep)=>void;state:PadState;command:PadCommand;
  index:number;moderatorTip:boolean;allowTemporary:boolean}){
  const [targets,setTargets]=useState<Targets>({}),[obsError,setObsError]=useState('');
  const obs=step.action.startsWith('obs_'),scene='scene' in step?step.scene:'';
  const replay=step.action==='obs_replay_capture';
  const larynx='filter_name' in step;
  useEffect(()=>{
    if(!obs||larynx||replay||state.obs.status!=='connected')return;
    let current=true;const timer=setTimeout(()=>{command<Targets>('obs_targets',scene?{scene}:{}).then(v=>{if(current){setTargets(v);setObsError('');}}).catch(e=>{if(current)setObsError(padError(e));});},250);
    return()=>{current=false;clearTimeout(timer);};
  },[obs,larynx,replay,scene,state.obs.status,command]);
  const needsScene=step.action==='obs_scene'||step.action==='obs_visibility';
  const sourceNames=step.action==='obs_visibility'?targets.items:step.action==='obs_media'?targets.media:targets.inputs;
  const listId='lp-targets-'+index;
  const actions=Object.entries(stepLabels).filter(([action])=>action===step.action||
    action!=='chatbot_poll_prompt'&&(action!=='obs_larynx_cycle'||state.larynx_fx_controls)&&(action!=='obs_replay_capture'||state.obs.studio_replay!==undefined)&&
    (action!=='cue_step'||state.cue_cards_controls)&&
    (action!=='clear_featured_question'||state.featured_question)&&
    (action!=='show_highlight'||state.show_highlights_controls)&&
    (action!=='viewer_highlight'||state.viewer_highlight_controls)&&
    (action!=='run_interaction'||Boolean(state.interaction_recipes?.length))&&
    (action!=='interaction_control'||state.interaction_recipes!=null)&&
    (action!=='media_playlist'||state.media_playlists!=null)&&
    (action!=='obs_larynx_temporary'||allowTemporary&&state.larynx_fx_controls)&&
    (action!=='obs_mute_temporary'||allowTemporary&&state.obs_mute_restore));
  return <div className="lp-step-fields">
    <label>Action<select aria-label="Action" value={step.action} onChange={e=>change(newStep(e.target.value as PadStep['action']))}>{actions.map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
    {step.action==='alert'&&<>
      <label>Spoken message<textarea required maxLength={1000} rows={2} value={step.text} onChange={e=>change({...step,text:e.target.value})} placeholder="What should the voice say?"/></label>
      <details><summary>Voice, sound and alert details</summary><div className="lp-editor-grid">
        <label>Voice<PadChoiceSelect options={state.profiles} value={step.profile_id} onChange={profile_id=>change({...step,profile_id})} placeholder="Use alert rules"/></label>
        <label>Opening sound<PadChoiceSelect options={state.sounds} value={step.sound_id} onChange={sound_id=>change({...step,sound_id})} placeholder="Use alert default"/></label>
        <label>Overlay appearance<PadChoiceSelect options={state.styles??[]} value={step.style_id} onChange={style_id=>change({...step,style_id})} placeholder="Use alert rules"/></label>
        <label>Sender<input maxLength={80} value={step.user??''} placeholder="Launchpad" onChange={e=>change({...step,user:e.target.value||undefined})}/></label>
        <label>Display amount<input type="number" step=".01" min={0} max={1000000} value={step.amount??''} placeholder="0" onChange={e=>change({...step,amount:e.target.value?Number(e.target.value):undefined})}/></label>
        <label>Currency<input maxLength={3} pattern="[A-Za-z]{3}" value={step.currency??''} placeholder="USD" onChange={e=>change({...step,currency:e.target.value.toUpperCase()||undefined})}/></label>
      </div></details><p>Manual alerts join the live queue. Their amounts are excluded from donation totals.</p></>}
    {step.action==='queue_pause'&&<SwitchField label="Queue state" value={step.value} onLabel="Pause delivery" offLabel="Resume delivery" allowToggle={state.live_state_buttons} onChange={value=>change({...step,value})}/>}
    {step.action==='queue_mute'&&<SwitchField label="Alert sound" value={step.value} onLabel="Mute alerts" offLabel="Unmute alerts" allowToggle={state.live_state_buttons} onChange={value=>change({...step,value})}/>}
    {step.action==='queue_skip'&&<p>Stops the alert that is on screen.</p>}
    {step.action==='media_playlist'&&<>
      <label>Playlist action<select value={step.operation} onChange={event=>change({action:'media_playlist',operation:event.target.value as typeof step.operation})}>
        <option value="play">Play a saved playlist from the beginning</option><option value="next">Play the next clip</option>
        <option value="pause">Pause playback</option><option value="resume">Resume playback</option><option value="stop">Stop playback</option>
      </select></label>
      {step.operation==='play'&&<><label>Saved playlist<PadChoiceSelect options={state.media_playlists??[]} value={step.playlist_id}
        placeholder="Choose a media playlist" onChange={playlist_id=>change({...step,playlist_id})}/></label>
        {!state.media_playlists?.length&&<p>Save a playlist in Streamer before adding this action.</p>}</>}
    </>}
    {step.action==='twitch_snooze_ad'&&<p>Snoozes the next Twitch ad when the channel has a snooze available.</p>}
    {step.action==='chatbot_poll_start'&&<><QuickPollFields value={step.settings} onChange={settings=>change({...step,settings})}/>
      {moderatorTip&&<p>Paired moderators can run this Press button when the poll is its only action.</p>}</>}
    {step.action==='chatbot_enabled'&&<SwitchField label="Chat bot" value={step.value} onLabel="Enable chat bot" offLabel="Pause chat bot" allowToggle={state.live_state_buttons} onChange={value=>change({...step,value})}/>}
    {step.action==='counter_adjust'&&<>
      <label>Counter<PadChoiceSelect value={step.counter_id} options={state.stream_tools?.counters??[]} onChange={value=>change({...step,counter_id:value??''})} placeholder="Choose a saved counter"/></label>
      <label>Counter operation<select value={step.operation} onChange={event=>change({...step,operation:event.target.value as typeof step.operation})}>
        <option value="add">Add or subtract</option><option value="set">Set value</option><option value="reset">Reset</option>
      </select></label>
      {step.operation!=='reset'&&<label>Amount<input required type="number" min={-999999999} max={999999999} value={step.amount} onChange={event=>change({...step,amount:Number(event.target.value)})}/></label>}
    </>}
    {step.action==='countdown_control'&&<label>Countdown operation<select value={step.operation} onChange={event=>change({...step,operation:event.target.value as typeof step.operation})}>
      <option value="start">Start</option><option value="pause">Pause</option><option value="resume">Resume</option><option value="reset">Reset</option>
    </select></label>}
    {step.action==='on_air_widget'&&<>
      <label>Widget<select aria-label="Widget" value={step.widget} onChange={event=>change({...step,widget:event.target.value as typeof step.widget})}>
        <option value="lower-third">Lower third</option><option value="sponsor">Sponsor card</option><option value="countdown">Countdown</option><option value="clock">Clock</option>
        <option value="viewers">Viewer counts</option><option value="now-playing">Now playing</option><option value="levels">Audio levels</option>
      </select></label>
      <label>Visibility<select aria-label="Visibility" value={String(step.visible)} onChange={event=>change({...step,visible:event.target.value==='true'})}>
        <option value="true">Show on output</option><option value="false">Hide</option>
      </select></label>
    </>}
    {step.action==='cue_step'&&<><label>Cue direction<select value={step.direction} onChange={event=>change({...step,direction:event.target.value==='previous'?'previous':'next'})}>
      <option value="next">Next cue</option><option value="previous">Previous cue</option>
    </select></label><p>Start a show in Cue Cards to use this button. It follows the show’s OBS scene-switch setting.</p></>}
    {step.action==='clear_featured_question'&&<p>This removes the question from the featured question OBS source.</p>}
    {step.action==='show_highlight'&&<label>Highlight name <small>(optional)</small><input maxLength={120} value={step.title??''} onChange={event=>change({...step,title:event.target.value})}/></label>}
    {step.action==='viewer_highlight'&&<p>Save the current OBS replay in Streamer for private review. Start the Replay Buffer first.</p>}
    {step.action==='run_interaction'&&<label>Interaction recipe<PadChoiceSelect options={state.interaction_recipes??[]} value={step.recipe_id}
      onChange={recipe_id=>change({...step,recipe_id:recipe_id??''})} placeholder="Choose an enabled interaction"/></label>}
    {step.action==='interaction_control'&&<label>Effect control<select value={step.operation} onChange={event=>change({...step,operation:event.target.value as typeof step.operation})}>
      <option value="pause_clear">Pause and clear</option><option value="resume">Resume</option><option value="clear">Clear active effects</option>
    </select></label>}
    {step.action==='automations_enabled'&&<SwitchField label="Automations" value={step.value} onLabel="Enable automations" offLabel="Pause automations" allowToggle={state.live_state_buttons} onChange={value=>change({...step,value})}/>}
    {step.action==='twitch_create_prediction'&&<>
      <label>Question<input required maxLength={45} value={step.settings.title} onChange={e=>change({...step,settings:{...step.settings,title:e.target.value}})}/></label>
      <label>Outcomes <small>2 to 10, one per line, up to 25 characters each</small><textarea required rows={3} maxLength={260}
        value={step.settings.outcomes.join('\n')} onChange={e=>change({...step,settings:{...step.settings,outcomes:e.target.value.split('\n')}})}/></label>
      <label>Duration in seconds<input required type="number" min={1} max={1800} value={step.settings.duration||''}
        onChange={e=>change({...step,settings:{...step.settings,duration:Number(e.target.value)}})}/></label>
      {moderatorTip&&<p>Paired moderators can run this Press button when the prediction is its only action.</p>}
    </>}
    {step.action==='wait'&&<label>Delay in seconds<input type="number" min=".25" max="15" step=".25" required value={step.seconds||''} onChange={e=>change({...step,seconds:Number(e.target.value)})}/></label>}
    {step.action==='quick_voice'&&<label>Default voice<PadChoiceSelect value={step.profile_id} options={state.profiles} onChange={profile_id=>change({...step,profile_id})} placeholder="Automatic voice"/></label>}
    {step.action==='quick_persona'&&<>
      <SwitchField label="Chat replies" value={step.enabled??true} onLabel="On" offLabel="Off" allowToggle={state.live_state_buttons}
        onChange={enabled=>change(enabled===true?{...step,enabled}:{...step,enabled,persona_id:null,use_current:true})}/>
      {step.enabled!==false&&step.enabled!=='toggle'&&<label>Chat persona<PadChoiceSelect label="Chat persona" value={step.use_current?null:step.persona_id} options={state.personas} onChange={persona_id=>change({...step,persona_id,use_current:!persona_id})} placeholder="Current persona"/></label>}
    </>}
    {obs&&<>
      {(needsScene||step.action==='obs_media'&&step.show)&&(step.action==='obs_scene'||step.action==='obs_visibility'||step.action==='obs_media')&&<label>OBS scene<input list={listId+'-scene'} required={step.action==='obs_scene'} value={step.scene??''} placeholder={step.action==='obs_scene'?'Scene name':'Current scene'} onChange={e=>change(step.action==='obs_scene'?{...step,scene:e.target.value}:{...step,scene:e.target.value||undefined})}/><datalist id={listId+'-scene'}>{(targets.scenes??[]).map(n=><option key={n} value={n}/>)}</datalist></label>}
      {'source' in step&&!larynx&&<label>{step.action==='obs_mute'||step.action==='obs_mute_temporary'?'Audio input':step.action==='obs_media'?'Media source':'Scene source'}<input list={listId} required value={step.source} onChange={e=>change({...step,source:e.target.value})}/><datalist id={listId}>{(sourceNames??[]).map(v=>typeof v==='string'?v:v.sourceName??v.source??v.name).filter(Boolean).map(n=><option key={n} value={n}/>)}</datalist></label>}
      {(step.action==='obs_mute'||step.action==='obs_visibility')&&<label>{step.action==='obs_mute'?'Audio state':'Source visibility'}<select value={step.value==null?'toggle':String(step.value)} onChange={e=>change({...step,value:e.target.value==='toggle'?undefined:e.target.value==='true'})}><option value="true">{step.action==='obs_mute'?'Muted':'Visible'}</option><option value="false">{step.action==='obs_mute'?'Unmuted':'Hidden'}</option><option value="toggle">Toggle each time</option></select></label>}
      {step.action==='obs_mute_temporary'&&<>
        <label>While held<select value={String(step.value)} onChange={event=>change({...step,value:event.target.value==='true'})}>
          <option value="true">Mute microphone</option><option value="false">Unmute microphone</option>
        </select></label>
        <p>On release, Mymio restores the original mute state if OBS still has the hold setting.</p>
      </>}
      {larynx&&<LarynxTargetFields source={step.source} filterName={step.filter_name} state={state} command={command}
        onChange={(source,filter_name)=>change({...step,source,filter_name})}/>}
      {step.action==='obs_larynx_preset'&&<label>Voice effect<select value={step.preset} onChange={e=>change({...step,preset:Number(e.target.value)})}><LarynxPresetOptions/></select></label>}
      {step.action==='obs_larynx_bypass'&&<label>Filter state<select value={step.value==null?'toggle':String(step.value)} onChange={e=>change({...step,value:e.target.value==='toggle'?undefined:e.target.value==='true'})}><option value="toggle">Toggle each time</option><option value="true">Bypass effects</option><option value="false">Enable effects</option></select></label>}
      {step.action==='obs_larynx_cycle'&&<LarynxCycleFields step={step} change={change}/>}
      {step.action==='obs_larynx_temporary'&&<>
        <label>While held<select value={step.bypass?'bypass':'enable'} onChange={event=>change({...step,bypass:event.target.value==='bypass',preset:event.target.value==='bypass'?null:step.preset})}>
          <option value="enable">Enable effects</option><option value="bypass">Bypass effects</option>
        </select></label>
        {!step.bypass&&<label>Voice effect<select value={step.preset??''} onChange={event=>change({...step,preset:event.target.value===''?null:Number(event.target.value)})}>
          <option value="">Keep current effect</option><LarynxPresetOptions/>
        </select></label>}
        <p>{allowTemporary?'Restores the original effect on release, unless a newer change took over.':'Use this action under On press on a Momentary button.'}</p>
      </>}
      {step.action==='obs_media'&&<label>Playback<select value={step.show?'show':'restart'} onChange={e=>change({...step,show:e.target.value==='show'})}><option value="restart">Restart media</option><option value="show">Show source and restart media</option></select></label>}
      {replay&&<p>Start the OBS Replay Buffer before the stream. Press this button after a moment you want to keep, then find the clip in Studio → Video editor → Recent recordings.</p>}
      {!larynx&&!replay&&state.obs.status!=='connected'&&<p>Enter the exact name from OBS. Connect OBS in Mymio Live to run this action.</p>}{!larynx&&!replay&&obsError&&<p role="status">{obsError}</p>}
    </>}
  </div>;
}
type DualBehavior='hold'|'momentary'|'double_tap';

const behaviorDetails={
  press:{label:'Press',hint:'Run the action sequence once per press.'},
  prompt:{label:'Ask for input',hint:'Open a form before starting the action. Enter the poll question and choices each time.'},
  hold:{label:'Tap or hold',hint:'Tap for the first sequence. Hold for 0.55 seconds to run the other sequence.'},
  momentary:{label:'Momentary',hint:'Run one sequence on press and another on release. If no release arrives, Mymio starts the release actions after 30 seconds.'},
  toggle:{label:'Toggle',hint:'Cycle through two to six options, one per press. Two options show the next label on the button. Three or more show the position as dots.'},
  double_tap:{label:'Double tap',hint:'Tap once for the first sequence or tap twice within 0.3 seconds for the other sequence.'},
} satisfies Record<PadButtonBehavior,{label:string;hint:string}>;

const dualSequenceLabels={
  hold:['On tap','On hold'],
  momentary:['On press','On release'],
  double_tap:['On single tap','On double tap'],
} as const;

function hasAlternate(behavior:PadButtonBehavior):behavior is DualBehavior {
  return behavior==='hold'||behavior==='momentary'||behavior==='double_tap';
}

function prepareSteps(steps:PadStep[]):PadStep[]{
  return steps.map(step=>{
    if(step.action==='chatbot_poll_start')return {...step,settings:pollForSubmit(step.settings)};
    if(step.action==='chatbot_poll_prompt'&&step.settings.target==='youtube')return {...step,settings:{...step.settings,duration:initialQuickPoll.duration}};
    if(step.action==='twitch_create_prediction')return {...step,settings:{...step.settings,outcomes:step.settings.outcomes.map(outcome=>outcome.trim()).filter(Boolean)}};
    return step;
  });
}

function fillPresetTargets(sequences:PadStep[][],kind:PadPresetStarter['sharedTarget']):PadStep[][]{
  if(!kind)return sequences;
  const matches=(step:PadStep)=>kind==='obs_audio'?step.action==='obs_mute':'filter_name' in step;
  const target=sequences.flat().find(step=>matches(step)&&'source' in step&&step.source.trim());
  if(!target||!('source' in target))return sequences;
  return sequences.map(steps=>steps.map(step=>{
    if(!matches(step)||!('source' in step)||step.source.trim())return step;
    if('filter_name' in step&&'filter_name' in target)return {...step,source:target.source,filter_name:target.filter_name};
    return {...step,source:target.source};
  }));
}

function incompleteAction(step:PadStep){
  if('source' in step&&!step.source.trim()||'filter_name' in step&&!step.filter_name.trim())return true;
  switch(step.action){
    case 'alert':return !step.text.trim()||Boolean(step.currency&&!/^[A-Za-z]{3}$/.test(step.currency));
    case 'obs_scene':return !step.scene.trim();
    case 'media_playlist':return step.operation==='play'&&!/^[a-f0-9]{32}$/.test(step.playlist_id??'');
    case 'wait':return !Number.isFinite(step.seconds)||step.seconds<.25||step.seconds>15;
    case 'counter_adjust':return !step.counter_id||step.operation!=='reset'&&(!Number.isInteger(step.amount)||Math.abs(step.amount)>999999999);
    case 'chatbot_poll_prompt':return !Number.isInteger(step.settings.duration)||step.settings.duration<15||step.settings.duration>1800;
    case 'chatbot_poll_start':{
      const {title,choices,duration,target}=step.settings;
      const [maxChoices,maxLabel,maxTitle]=target==='twitch'?[5,25,60]:target==='youtube'?[4,50,100]:[6,40,80];
      return !title||title.length>maxTitle||choices.length<2||choices.length>maxChoices||choices.some(choice=>choice.length>maxLabel)
        ||new Set(choices.map(choice=>choice.toLocaleLowerCase())).size!==choices.length||!Number.isInteger(duration)||duration<15||duration>1800;
    }
    case 'twitch_create_prediction':{
      const {title,outcomes,duration}=step.settings;
      return !title.trim()||title.length>45||outcomes.length<2||outcomes.length>10||outcomes.some(outcome=>outcome.length>25)
        ||!Number.isInteger(duration)||duration<1||duration>1800;
    }
    default:return false;
  }
}

function SequenceEditor({steps,openStep,setOpenStep,onChange,state,command,moderatorTip,allowTemporary,optional}:{
  steps:PadStep[];openStep:number;setOpenStep:(index:number)=>void;onChange:(steps:PadStep[])=>void;
  state:PadState;command:PadCommand;moderatorTip:boolean;allowTemporary:boolean;optional:boolean;
}){
  function move(from:number,to:number){
    const next=steps.slice();
    next.splice(to,0,next.splice(from,1)[0]);
    onChange(next);
    setOpenStep(to);
  }
  return <>
    {steps.map((step,index)=><section className="lp-step" key={index}>
      <button type="button" className="lp-step-title" aria-expanded={openStep===index} onClick={()=>setOpenStep(openStep===index?-1:index)}><span>{index+1}</span>{stepLabels[step.action]}</button>
      {openStep===index&&<div className="lp-step-body">
        <StepEdit step={step} index={index} change={value=>onChange(steps.map((candidate,i)=>i===index?value:candidate))}
          state={state} command={command} moderatorTip={moderatorTip} allowTemporary={allowTemporary}/>
        {(steps.length>1||optional)&&<div className="lp-actions">
          {steps.length>1&&<>
            <button type="button" className="lp-icon" aria-label="Move action earlier" disabled={index===0} onClick={()=>move(index,index-1)}><ArrowUp size={17}/></button>
            <button type="button" className="lp-icon" aria-label="Move action later" disabled={index===steps.length-1} onClick={()=>move(index,index+1)}><ArrowDown size={17}/></button>
          </>}
          <button type="button" className="lp-button" onClick={()=>{onChange(steps.filter((_,i)=>i!==index));setOpenStep(Math.max(0,index-1));}}><Trash2 size={15}/> Remove action</button>
        </div>}
      </div>}
    </section>)}
    {steps.length<10&&<div><button type="button" className="lp-button" onClick={()=>{setOpenStep(steps.length);onChange([...steps,newStep('alert')]);}}><Plus size={16}/>{optional&&!steps.length?'Add release action':'Add next action'}</button></div>}
  </>;
}

export function LaunchpadEditor({item,state,board,initialBoard,starter,canAdd,command,onClose,onSaved,remote,compact=false}:{
  item:PadTile|null;state:PadState;board:PadBoard|null;initialBoard:PadBoard;command:PadCommand;
  starter?:PadPresetStarter;
  canAdd:boolean;onClose:()=>void;onSaved:(message:string)=>void;remote:boolean;compact?:boolean;
}){
  const seed=item??starter?.tile;
  const [base,setBase]=useState(initialBoard);
  const [tile,setTile]=useState<PadTile>(()=>{
    if(!seed)return {id:padId(),label:'',color:'coral',icon:'bell',steps:[newStep('alert')]};
    const draft=structuredClone(seed);
    const promptStep=draft.steps[0];
    if(promptStep?.action==='chatbot_poll_prompt'){
      draft.steps=[{action:'chatbot_poll_start',settings:{...initialQuickPoll,...promptStep.settings}}];
    }
    return draft;
  });
  const [pollDefaults,setPollDefaults]=useState<QuickPollDefaults>(()=>{
    const poll=seed?.steps.find(step=>step.action==='chatbot_poll_prompt'||step.action==='chatbot_poll_start');
    if(!poll)return defaultPollDefaults(state);
    const {target,platform,duration}=poll.settings;
    return {target,platform,duration};
  });
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[confirmDelete,setConfirmDelete]=useState(false),[copied,setCopied]=useState(false);
  const [shell,setShell]=useState<'powershell'|'curl'>('powershell');
  const [behavior,setBehavior]=useState<PadButtonBehavior>(seed?.behavior??'press');
  const [sequence,setSequence]=useState(0);
  const [alternates,setAlternates]=useState<Partial<Record<DualBehavior,PadStep[]>>>(()=>
    seed?.behavior&&hasAlternate(seed.behavior)&&seed.alternate_steps?{[seed.behavior]:structuredClone(seed.alternate_steps)}:{});
  const [firstOptionLabel,setFirstOptionLabel]=useState(seed?.primary_option_label??'');
  const [otherOptions,setOtherOptions]=useState<PadToggleOption[]>(()=>seed?.toggle_options?.length?structuredClone(seed.toggle_options):[{label:'',steps:[newStep('alert')]}]);
  useEffect(()=>{if(!/Windows/i.test(navigator.userAgent))setShell('curl');},[]);
  const [openStep,setOpenStep]=useState(0);
  const editorId=useId();
  const stale=!board||board.revision!==base.revision;
  const advancedTypes=state.toggle_positions!==undefined;
  const prompted=behavior==='prompt';
  const toggled=behavior==='toggle';
  const dual=hasAlternate(behavior);
  const autoRestores=behavior==='momentary'&&tile.steps.some(restoresOnRelease);
  const optionalRelease=autoRestores&&sequence===1;
  const options=[{label:firstOptionLabel,steps:tile.steps},...otherOptions];
  const rawSequences=toggled?options.map(option=>option.steps):dual?[tile.steps,
    autoRestores?alternates[behavior]??[]:alternates[behavior]?.length?alternates[behavior]:[newStep('alert')]]:[tile.steps];
  const sequences:PadStep[][]=prompted?[[{action:'chatbot_poll_prompt',settings:pollDefaults}]]:fillPresetTargets(rawSequences,starter?.sharedTarget);
  const sequenceLabels=toggled?options.map((option,index)=>option.label.trim()||'Option '+(index+1)):dual?dualSequenceLabels[behavior]:[];
  function selectSequence(index:number,action=0){setSequence(index);setOpenStep(action);setError('');}
  function useLarynxShortcut(action:'obs_larynx_temporary'|'obs_larynx_cycle'){
    const held=action==='obs_larynx_temporary';
    const label=held?'While-held effect':'Cycle effects';
    setBehavior(held?'momentary':'press');
    setTile(draft=>({...draft,label:!draft.label||['While-held effect','Cycle effects'].includes(draft.label)?label:draft.label,icon:'voice',steps:[newStep(action)]}));
    selectSequence(0);
  }
  function changeSteps(steps:PadStep[]){
    setError('');
    if(sequence===0)setTile(draft=>({...draft,steps}));
    else if(toggled)setOtherOptions(draft=>draft.map((option,index)=>index===sequence-1?{...option,steps}:option));
    else if(dual)setAlternates(draft=>({...draft,[behavior]:steps}));
  }
  function moveOption(direction:number){
    const next=options.slice();
    const to=sequence+direction;
    next.splice(to,0,next.splice(sequence,1)[0]);
    setFirstOptionLabel(next[0].label);
    setTile(draft=>({...draft,steps:next[0].steps}));
    setOtherOptions(next.slice(1));
    selectSequence(to,openStep);
  }
  function removeOption(){
    const [first,...remaining]=options.filter((_,index)=>index!==sequence);
    setFirstOptionLabel(first.label);
    setTile(draft=>({...draft,steps:first.steps}));
    setOtherOptions(remaining);
    selectSequence(Math.min(sequence,remaining.length));
  }
  async function save(remove=false){
    if(busy||stale)return;setError('');const label=tile.label.trim(),shortcut=tile.shortcut?.trim().toUpperCase()||undefined;
    const prepared=sequences.map(prepareSteps);
    if(!remove){
      if(!label){setError('Give the button a name.');return;}
      if(!item&&(!canAdd||base.tiles.length>=boardButtonLimit)){setError('This board is full. Choose another board for this button.');return;}
      if(shortcut&&base.tiles.some(v=>v.id!==tile.id&&v.shortcut?.toUpperCase()===shortcut)){setError('That keyboard shortcut already belongs to another button.');return;}
      if(toggled){
        const names=options.map(option=>option.label.trim().toLocaleLowerCase());
        const missing=names.indexOf('');
        if(missing!==-1){selectSequence(missing);setError('Give option '+(missing+1)+' a label.');return;}
        const duplicate=names.findIndex((name,index)=>names.indexOf(name)!==index);
        if(duplicate!==-1){selectSequence(duplicate);setError('Use a different label for each toggle option.');return;}
      }
      for(const [index,steps] of prepared.entries()){
        const temporary=steps.filter(restoresOnRelease).length;
        if(temporary&&(behavior!=='momentary'||index!==0||temporary>1)){
          selectSequence(index,steps.findIndex(restoresOnRelease));
          setError('Use one automatic hold action under On press on a Momentary button.');return;
        }
        const invalid=steps.findIndex(incompleteAction);
        const path=toggled?' in option '+(index+1):dual?' under '+sequenceLabels[index]:'';
        if(invalid!==-1){selectSequence(index,invalid);setError(prompted?'Set a poll duration from 15 to 1,800 seconds.':'Complete action '+(invalid+1)+path+' before saving.');return;}
        if(steps.reduce((total,step)=>total+(step.action==='wait'?step.seconds:0),0)>30){
          selectSequence(index);setError('Use 30 seconds or less of delay in each action sequence.');return;
        }
      }
    }
    const next:PadTile={...tile,label,shortcut,steps:prepared[0],
      behavior:behavior==='press'?undefined:behavior,
      alternate_steps:dual&&prepared[1].length?prepared[1]:undefined,
      primary_option_label:toggled?firstOptionLabel.trim():undefined,
      toggle_options:toggled?otherOptions.map((option,index)=>({label:option.label.trim(),steps:prepared[index+1]})):undefined};
    const tiles=remove?base.tiles.filter(v=>v.id!==tile.id):item?base.tiles.map(v=>v.id===tile.id?next:v):[...base.tiles,next];
    setBusy(true);
    try{await command('save_board',{...(state.boards?{board_id:base.id}:{}),revision:base.revision,tiles});onSaved(remove?'Button removed.':'Button saved.');onClose();}
    catch(e){setError(padError(e));}finally{setBusy(false);}
  }
  const hardwareUrl=typeof window==='undefined'?'':location.origin+'/api/launchpad/run/'+tile.id;
  const hardware=shell==='curl'?`curl -X POST -H 'X-Mymio-Launchpad: 1' '${hardwareUrl}'`:`Invoke-RestMethod -Method Post -Uri '${hardwareUrl}' -Headers @{'X-Mymio-Launchpad'='1'}`;
  const hardwareBehavior=item?.behavior??'press';
  return <LaunchpadDialog compact={compact} title={item?'Edit button':'New button'} onClose={()=>{if(!busy)onClose();}}>
    <form onSubmit={e=>{e.preventDefault();void save();}} className="lp-editor">
      {starter&&<p className="lp-notice">{starter.instruction}</p>}
      <label>Button name<input value={tile.label} onChange={e=>setTile({...tile,label:e.target.value})} required maxLength={48} placeholder="Welcome to the stream"/></label>
      {advancedTypes||state.input_buttons?<div className="lp-editor-behavior">
        <label>Button type<select value={behavior} aria-describedby={editorId+'-type'} onChange={event=>{
          setBehavior(event.target.value as PadButtonBehavior);
          selectSequence(0);
          setError('');
        }}>{Object.entries(behaviorDetails).filter(([value])=>value==='press'||value===behavior||(value==='prompt'?state.input_buttons:advancedTypes))
          .map(([value,detail])=><option key={value} value={value}>{detail.label}</option>)}</select></label>
        <p id={editorId+'-type'}>{behaviorDetails[behavior].hint}</p>
      </div>:<p>Restart Mymio to make the new button types available.</p>}
      {prompted&&<section className="lp-editor-sequences" aria-labelledby={editorId+'-poll'}>
        <h3 id={editorId+'-poll'}>Poll settings</h3>
        <QuickPollDefaultFields value={pollDefaults} onChange={value=>{setPollDefaults(value);setError('');}} state={state}/>
      </section>}
      {!prompted&&!item&&!starter&&state.larynx_fx_controls&&<details className="lp-larynx-shortcuts">
        <summary>Larynx-FX shortcuts</summary>
        <div className="lp-larynx-shortcut-actions">
          <button type="button" className="lp-button" aria-pressed={behavior==='momentary'&&tile.steps.some(step=>step.action==='obs_larynx_temporary')} onClick={()=>useLarynxShortcut('obs_larynx_temporary')}><Hand size={16}/> While-held effect</button>
          <button type="button" className="lp-button" aria-pressed={behavior==='press'&&tile.steps[0]?.action==='obs_larynx_cycle'} onClick={()=>useLarynxShortcut('obs_larynx_cycle')}><Repeat2 size={16}/> Cycle effects</button>
        </div>
      </details>}
      {state.boards&&<label className="lp-board-share"><input type="checkbox" checked={Boolean(tile.sticky)} onChange={e=>setTile({...tile,sticky:e.target.checked})}/>Show on every board</label>}
      <details><summary>Appearance and keyboard shortcut</summary><div className="lp-editor-grid">
        <fieldset><legend>Button color</legend><div className="lp-swatches">{Object.entries(tileColors).map(([k,v])=><button key={k} type="button" aria-label={k} aria-pressed={tile.color===k||tile.color===v} style={{background:v}} onClick={()=>setTile({...tile,color:k})}>{(tile.color===k||tile.color===v)&&<Check size={17}/>}</button>)}</div></fieldset>
        <label>Icon<select value={tile.icon} onChange={e=>setTile({...tile,icon:e.target.value})}>{!Object.hasOwn(tileIcons,tile.icon)&&<option value={tile.icon}>{tile.icon}</option>}{Object.keys(tileIcons).map(k=><option key={k}>{k}</option>)}</select></label>
        <label>Shortcut<input maxLength={1} pattern="[A-Za-z0-9]" value={tile.shortcut??''} placeholder="One letter or number" onChange={e=>setTile({...tile,shortcut:e.target.value.toUpperCase()})}/></label>
      </div></details>
      {!prompted&&<section className="lp-editor-sequences" aria-labelledby={editorId+'-actions'}>
        <h3 id={editorId+'-actions'}>{toggled?'Toggle options':compact?'Actions':'Action sequence'}</h3>
        {sequenceLabels.length>0&&<div className="lp-editor-sequence-picker" role="group" aria-label={toggled?'Toggle options':'Action sequences'}>
          {sequenceLabels.map((name,index)=><button type="button" key={index} className="lp-button" aria-pressed={sequence===index}
            aria-label={toggled?'Option '+(index+1)+(options[index].label.trim()?' · '+name:''):undefined} onClick={()=>selectSequence(index)}>
            {toggled&&options[index].label.trim()&&<span aria-hidden="true">{index+1}</span>}<strong>{name}</strong>
          </button>)}
          {toggled&&options.length<6&&<button type="button" className="lp-button" onClick={()=>{
            setOtherOptions(draft=>[...draft,{label:'',steps:[newStep('alert')]}]);
            selectSequence(options.length);
          }}><Plus size={16}/> Add option</button>}
        </div>}
        {toggled&&<div className="lp-editor-option">
          <label>Option label<input value={options[sequence].label} required maxLength={32} placeholder={sequence===0?'For example, Show camera':'For example, Hide camera'} onChange={event=>{
            const name=event.target.value;
            setError('');
            if(sequence===0)setFirstOptionLabel(name);
            else setOtherOptions(draft=>draft.map((option,index)=>index===sequence-1?{...option,label:name}:option));
          }}/></label>
          <div className="lp-editor-option-tools">
            <button type="button" className="lp-icon" aria-label="Move option earlier" disabled={sequence===0} onClick={()=>moveOption(-1)}><ArrowUp size={17}/></button>
            <button type="button" className="lp-icon" aria-label="Move option later" disabled={sequence===options.length-1} onClick={()=>moveOption(1)}><ArrowDown size={17}/></button>
            {options.length>2&&<button type="button" className="lp-icon" aria-label="Remove option" onClick={removeOption}><Trash2 size={17}/></button>}
          </div>
        </div>}
        {optionalRelease&&<p>Mymio handles restoration first. You can add another action to run on release.</p>}
        <SequenceEditor key={behavior+sequence} steps={sequences[sequence]} openStep={openStep} setOpenStep={setOpenStep} onChange={changeSteps} state={state}
          command={command} moderatorTip={behavior==='press'&&sequences[sequence].length===1} optional={optionalRelease}
          allowTemporary={behavior==='momentary'&&sequence===0}/>
      </section>}
      {item&&!remote&&<details className="lp-editor-hardware"><summary>Hardware button</summary>
        {hardwareBehavior==='prompt'?<p>Open this button in Launchpad to enter the question and choices.</p>:hardwareBehavior==='momentary'?<p>Use the bundled Mymio Stream Deck plugin for press and release actions.</p>:<>
          <p>{hardwareBehavior==='hold'||hardwareBehavior==='double_tap'
            ?'This command runs the tap action. Use the bundled Mymio Stream Deck plugin for both gestures.'
            :'Run this command on the Mymio computer from your hardware button software.'}</p>
          <label>Command format<select aria-label="Command format" value={shell} onChange={event=>{setShell(event.target.value==='curl'?'curl':'powershell');setCopied(false);}}><option value="powershell">Windows · PowerShell</option><option value="curl">macOS / Linux · curl</option></select></label>
          <textarea aria-label="Hardware button command" readOnly rows={3} value={hardware} onFocus={event=>event.target.select()}/>
          <button type="button" className="lp-button" onClick={async()=>{try{await navigator.clipboard.writeText(hardware);setCopied(true);}catch{setError('Select the command and copy it from the field.');}}}><Copy size={15}/>{copied?'Copied':'Copy command'}</button>
        </>}
      </details>}
      {!board?<p role="alert" className="lp-error">This board was deleted on another device.</p>:stale&&<div className="lp-notice" role="status">The board changed on another device. <button type="button" className="lp-link" onClick={()=>{if(item&&!board.tiles.some(t=>t.id===item.id)){setError('This button was removed on another device. Close and create a new button.');return;}setBase(board);}}>Use the latest board with my draft</button></div>}
      {error&&<p role="alert" className="lp-error">{error}</p>}
      <footer className="lp-actions">{item&&<button type="button" className="lp-button lp-danger" disabled={busy||stale} onClick={()=>confirmDelete?void save(true):setConfirmDelete(true)}>{confirmDelete?'Confirm removal':'Remove button'}</button>}<button type="submit" className="lp-primary" disabled={busy||stale}><Save size={17}/>{busy?'Saving…':'Save button'}</button></footer>
    </form>
  </LaunchpadDialog>;
}
