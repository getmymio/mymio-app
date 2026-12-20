import {Activity,ArrowLeft,ArrowRight,AudioLines,Bell,BellOff,Bot,Clapperboard,Clock3,Eye,Flag,Headphones,Heart,LayoutGrid,LayoutTemplate,Megaphone,MessageCircle,Mic,MicOff,Music2,Pause,Play,Power,PowerOff,Radio,ShieldCheck,SkipForward,Smile,Signal,Sparkles,Star,Trophy,UsersRound,Volume2,VolumeX,Vote,Zap} from 'lucide-react';
import {defaultLarynxFilter,larynxPresets} from './larynx-presets';
import type {PadState,PadStep,PadTile} from './launchpad-types';

export const tileColors={coral:'#ef957f',amber:'#e7ba69',green:'#87c9ad',blue:'#91b9ed',violet:'#bda3ea',rose:'#eaa4bd'};
export const tileIcons={bell:Bell,megaphone:Megaphone,speech:AudioLines,voice:Mic,scene:Clapperboard,sound:Music2,chat:MessageCircle,pause:Pause,play:Play,star:Star,heart:Heart,party:Sparkles,flag:Flag,volume:Volume2,launch:Zap,persona:UsersRound,board:LayoutGrid,live:Radio,overlay:LayoutTemplate,award:Trophy,listen:Headphones,review:ShieldCheck,smile:Smile,wait:Clock3,pulse:Activity,signal:Signal,show:Eye,
  previous:ArrowLeft,next:ArrowRight,power:Power,bypass:PowerOff,muted:VolumeX,mic_off:MicOff,bell_off:BellOff,poll:Vote,robot:Bot,skip:SkipForward};
export function tileIcon(name:string){return tileIcons[name as keyof typeof tileIcons]??Zap;}
export function tileColor(name:string){return /^#[\da-f]{6}$/i.test(name)?name:tileColors[name as keyof typeof tileColors]??tileColors.coral;}
export const stepLabels:Record<PadStep['action'],string>={alert:'Send an alert',obs_scene:'Switch OBS scene',obs_replay_capture:'Clip to Studio',obs_mute:'Set audio mute',obs_mute_temporary:'Set microphone mute while held',obs_visibility:'Show or hide a source',obs_media:'Restart media',media_playlist:'Control a media playlist',obs_larynx_preset:'Select Larynx-FX preset',obs_larynx_bypass:'Bypass Larynx-FX',obs_larynx_cycle:'Cycle Larynx-FX effects',obs_larynx_temporary:'Apply Larynx-FX while held',wait:'Wait',queue_pause:'Pause or resume queue',queue_mute:'Mute or unmute alerts',queue_skip:'Skip active alert',twitch_snooze_ad:'Snooze Twitch ad',twitch_create_prediction:'Start Twitch prediction',chatbot_poll_start:'Start a quick poll',chatbot_poll_prompt:'Create a poll',chatbot_enabled:'Enable or pause chat bot',counter_adjust:'Adjust a stream counter',countdown_control:'Control the countdown',on_air_widget:'Show or hide an on-air widget',cue_step:'Move to another cue',clear_featured_question:'Clear the featured question',show_highlight:'Mark a show highlight',viewer_highlight:'Capture a highlight for review',run_interaction:'Run an interaction recipe',interaction_control:'Control interaction effects',automations_enabled:'Enable or pause automations',quick_voice:'Change default voice',quick_persona:'Change chat persona'};
const larynxTarget={source:'',filter_name:defaultLarynxFilter};
export function restoresOnRelease(step:PadStep){return step.action==='obs_larynx_temporary'||step.action==='obs_mute_temporary';}
export function newStep(action:PadStep['action']):PadStep{
  switch(action){
    case 'alert':return {action,text:''};
    case 'obs_scene':return {action,scene:''};
    case 'obs_replay_capture':return {action};
    case 'obs_mute':return {action,source:'',value:true};
    case 'obs_mute_temporary':return {action,source:'',value:true};
    case 'obs_visibility':return {action,source:'',value:true};
    case 'obs_media':return {action,source:''};
    case 'media_playlist':return {action,operation:'play'};
    case 'obs_larynx_preset':return {action,...larynxTarget,preset:0};
    case 'obs_larynx_bypass':return {action,...larynxTarget};
    case 'obs_larynx_cycle':return {action,...larynxTarget,direction:'next',presets:[]};
    case 'obs_larynx_temporary':return {action,...larynxTarget,preset:null,bypass:false};
    case 'quick_voice':return {action,profile_id:null};
    case 'quick_persona':return {action,persona_id:null,enabled:true,use_current:true};
    case 'queue_pause':return {action,value:true};
    case 'queue_mute':return {action,value:true};
    case 'queue_skip':return {action};
    case 'twitch_snooze_ad':return {action};
    case 'twitch_create_prediction':return {action,settings:{title:'',outcomes:['Yes','No'],duration:60}};
    case 'chatbot_poll_start':return {action,settings:{target:'twitch',platform:'twitch',title:'',choices:['Yes','No'],duration:60}};
    case 'chatbot_poll_prompt':return {action,settings:{target:'twitch',platform:'twitch',duration:60}};
    case 'chatbot_enabled':return {action,value:true};
    case 'counter_adjust':return {action,counter_id:'',operation:'add',amount:1};
    case 'countdown_control':return {action,operation:'start'};
    case 'on_air_widget':return {action,widget:'lower-third',visible:true};
    case 'cue_step':return {action,direction:'next'};
    case 'clear_featured_question':return {action};
    case 'show_highlight':return {action};
    case 'viewer_highlight':return {action};
    case 'run_interaction':return {action,recipe_id:''};
    case 'interaction_control':return {action,operation:'pause_clear'};
    case 'automations_enabled':return {action,value:true};
    case 'wait':return {action,seconds:1};
  }
}
