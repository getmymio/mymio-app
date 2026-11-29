import {larynxPresets} from './larynx-presets';
import type {PadState,PadTile} from './launchpad-types';

export type TileState={label:string;hint?:string;tone:'active'|'attention'|'neutral';selected?:boolean;busy?:boolean};
const fullEffectOrder=larynxPresets.map((_,index)=>index);

export function launchpadTileState(tile:PadTile,state:PadState):TileState|undefined{
  const behavior=tile.behavior??'press';
  if(tile.steps.length!==1||behavior!=='press'&&behavior!=='momentary')return;
  const [step]=tile.steps;
  if('filter_name' in step){
    const effect=state.obs.larynx?.find(item=>item.source===step.source&&item.filter_name===step.filter_name);
    if(state.obs.status!=='connected')return {label:'OBS unavailable',tone:'neutral'};
    if(!effect)return state.obs.larynx&&{label:'Effect state unavailable',tone:'neutral'};
    const name=larynxPresets[effect.preset]??'Unknown effect';
    const label=effect.enabled?name:'Bypassed';
    const tone=effect.held||!effect.enabled?'attention':'active';
    if(step.action==='obs_larynx_cycle'){
      const order=step.presets.length?step.presets:fullEffectOrder;
      const index=order.indexOf(effect.preset),direction=step.direction==='next'?1:-1;
      const next=index<0?(direction===1?order[0]:order.at(-1)):order[(index+direction+order.length)%order.length];
      return {label,tone,hint:next==null?undefined:`${direction===1?'Next':'Previous'}: ${larynxPresets[next]}`};
    }
    if(step.action==='obs_larynx_preset'){
      const selected=effect.enabled&&effect.preset===step.preset;
      return {label,tone,selected,hint:selected?'Current effect':`Select ${larynxPresets[step.preset]??'effect'}`};
    }
    const hint=step.action==='obs_larynx_bypass'?
      (step.value??effect.enabled?'Bypass effects':'Enable effects'):effect.held?'Temporary effect active':undefined;
    return {label,tone,hint};
  }
  if(behavior!=='press')return;
  if(step.action==='obs_replay_capture'){
    const result=state.obs.studio_replay;
    if(result?.status==='saving')return {label:'Saving replay…',tone:'attention',busy:true};
    if(result?.status==='failed')return {label:'Capture failed',hint:result.message,tone:'attention'};
    if(state.obs.status!=='connected')return {label:'OBS unavailable',hint:'Connect OBS in Mymio Live',tone:'neutral'};
    if(result?.status==='ready')return {label:'Saved to Studio',hint:'Press to save another',tone:'active'};
  }
  if(step.action==='queue_pause'&&step.value==='toggle'){
    const paused=state.queue.paused;
    return {label:paused?'Alerts paused':state.queue.scene_paused?'Paused by OBS':'Delivery on',
      hint:paused?'Resume alerts':'Pause alerts',tone:paused||state.queue.scene_paused?'attention':'active'};
  }
  if(step.action==='queue_mute'&&step.value==='toggle'){
    return state.queue.muted?{label:'Muted',hint:'Unmute alerts',tone:'attention'}:{label:'Audio on',hint:'Mute alerts',tone:'active'};
  }
  if(step.action==='chatbot_enabled'&&step.value==='toggle'&&state.chatbot){
    return state.chatbot.enabled?{label:'Chat bot on',hint:'Pause chat bot',tone:'active'}:{label:'Chat bot paused',hint:'Enable chat bot',tone:'attention'};
  }
  if(step.action==='automations_enabled'&&step.value==='toggle'&&state.stream_tools){
    return state.stream_tools.automations_enabled?{label:'Rules on',hint:'Pause automations',tone:'active'}:{label:'Rules paused',hint:'Enable automations',tone:'attention'};
  }
  if(step.action==='quick_persona'&&step.enabled==='toggle'){
    if(!state.quick.persona_id)return {label:'Choose a persona',tone:'neutral'};
    return state.quick.persona_enabled?{label:'Replies on',hint:'Pause persona replies',tone:'active'}:{label:'Replies paused',hint:'Enable persona replies',tone:'attention'};
  }
  if(step.action==='obs_scene'&&state.obs.status==='connected'&&state.obs.scene===step.scene){
    return {label:'On air',tone:'active',selected:true};
  }
  if(step.action==='counter_adjust'){
    const counter=state.stream_tools?.counters.find(item=>item.id===step.counter_id);
    if(counter)return {label:`${counter.name} · ${counter.value.toLocaleString()}`,tone:'neutral'};
  }
}
