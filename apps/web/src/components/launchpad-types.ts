import type {StreamCountdown} from '@/lib/stream-widget';
import type {FeaturedState} from './featured-question-graphic';

export type PadChoice={id:string;name:string};
export type ChatPlatform='twitch'|'kick'|'youtube';
export type QuickPollSettings={target:'twitch'|'youtube'|'chat';platform:ChatPlatform;title:string;choices:string[];duration:number};
export type QuickPollDefaults=Pick<QuickPollSettings,'target'|'platform'|'duration'>;
export type PollPromptAnswers=Pick<QuickPollSettings,'title'|'choices'>;
export type PadSwitchValue=boolean|'toggle';
export type PadLarynxState={source:string;filter_name:string;preset:number;enabled:boolean;held:boolean};
export type MediaPlaylistOperation='play'|'next'|'stop'|'pause'|'resume';
export type LocalPoll={id:string;platform:ChatPlatform;title:string;open:boolean;choices:{name:string;votes:number}[];total_votes:number;ends_at:string};
export type PadStep=
  |{action:'alert';text:string;user?:string;amount?:number;currency?:string;profile_id?:string|null;sound_id?:string|null;style_id?:string|null}
  |{action:'obs_scene';scene:string}
  |{action:'obs_replay_capture'}
  |{action:'obs_mute'|'obs_visibility'|'obs_media';source:string;scene?:string;value?:boolean;show?:boolean}
  |{action:'media_playlist';operation:MediaPlaylistOperation;playlist_id?:string|null}
  |{action:'obs_mute_temporary';source:string;value:boolean}
  |{action:'obs_larynx_preset';source:string;filter_name:string;preset:number}
  |{action:'obs_larynx_bypass';source:string;filter_name:string;value?:boolean}
  |{action:'obs_larynx_cycle';source:string;filter_name:string;direction:'next'|'previous';presets:number[]}
  |{action:'obs_larynx_temporary';source:string;filter_name:string;preset:number|null;bypass:boolean}
  |{action:'queue_pause';value:PadSwitchValue}
  |{action:'queue_mute';value:PadSwitchValue}
  |{action:'queue_skip';alert_id?:string}
  |{action:'twitch_snooze_ad'}
  |{action:'twitch_create_prediction';settings:{title:string;outcomes:string[];duration:number}}
  |{action:'chatbot_poll_start';settings:QuickPollSettings}
  |{action:'chatbot_poll_prompt';settings:QuickPollDefaults}
  |{action:'chatbot_enabled';value:PadSwitchValue}
  |{action:'counter_adjust';counter_id:string;operation:'add'|'set'|'reset';amount:number}
  |{action:'countdown_control';operation:'start'|'pause'|'resume'|'reset'}
  |{action:'on_air_widget';widget:'levels'|'countdown'|'clock'|'lower-third'|'sponsor'|'viewers'|'now-playing';visible:boolean}
  |{action:'cue_step';direction:'next'|'previous'}
  |{action:'clear_featured_question'}
  |{action:'show_highlight';title?:string}
  |{action:'viewer_highlight'}
  |{action:'run_interaction';recipe_id:string}
  |{action:'interaction_control';operation:'pause_clear'|'resume'|'clear'}
  |{action:'automations_enabled';value:PadSwitchValue}
  |{action:'wait';seconds:number}
  |{action:'quick_voice';profile_id:string|null}
  |{action:'quick_persona';persona_id:string|null;enabled?:PadSwitchValue;use_current?:boolean};
export type PadButtonBehavior='press'|'hold'|'momentary'|'toggle'|'double_tap'|'prompt';
export type PadButtonGesture='press'|'hold'|'release'|'double_tap';
export type PadToggleOption={label:string;steps:PadStep[]};
export type PadTile={id:string;label:string;color:string;icon:string;shortcut?:string;sticky?:boolean;steps:PadStep[];
  behavior?:PadButtonBehavior;alternate_steps?:PadStep[];primary_option_label?:string|null;toggle_options?:PadToggleOption[]};
export const phoneButtonLimit=8;
export const boardButtonLimit=12;
export const boardLimit=24;
export type PadBoard={id:string;name:string;revision:number;tiles:PadTile[]};
export type PadAlert={id:string;user:string;amount:number;currency:string;text:string;status:string;is_test:boolean;review_reason?:string;original_text?:string;spoken_text?:string;delivery_phase?:string;kind?:string};
export type PadActivity={id:string;kind:string;provider:string;platform:string;channel?:string|null;user:string;text?:string|null;amount?:number|null;currency?:string|null;created_at:string;first_seen?:boolean;alert_id?:string|null};
export type PadChatMessage={id:string;platform:string;channel?:string|null;user:string;text:string;created_at:string};
export type PadFeed={activity:PadActivity[];chat:PadChatMessage[];providers:{provider:string;status:string;activity_status?:string;chat_status?:string;message?:string|null}[]};
export type PadTwitchStatus={connected:boolean;channel:{id:string;login:string}|null;capabilities?:Partial<Record<
  'channel_settings'|'stream_preview'|'polls_read'|'polls_manage'|'predictions_read'|'predictions_manage'|'ads_read'|'ads_manage'|'chat_send',boolean>>};
export type ChatPollProvider={connected:boolean;capabilities?:{chat_send?:boolean;polls_manage?:boolean}};
export type PadState={
  board:{revision:number;tiles:PadTile[]};boards?:PadBoard[];profiles:PadChoice[];personas:PadChoice[];sounds:PadChoice[];styles?:PadChoice[];
  show_board_id?:string|null;
  quick:{profile_id:string|null;persona_id:string|null;persona_enabled:boolean;sound_id:string|null};
  dashboard:{totals:{currency:string;amount:number;count:number}[];goals:{name:string;current_amount:number;target_amount:number;currency:string;active:boolean}[];recent:PadAlert[]};
  queue:{paused:boolean;muted?:boolean;counts:Record<string,number>;active:PadAlert|null;items:PadAlert[];scene_paused?:boolean;message?:string|null};
  obs:{status:string;scene:string|null;larynx?:PadLarynxState[];studio_replay?:{status:'saving'|'ready'|'failed';message:string}|null};toggle_positions?:Record<string,number>;larynx_fx_controls?:true;
  live_state_buttons?:true;
  obs_mute_restore?:true;
  input_buttons?:true;
  cue_cards_controls?:boolean;
  show_highlights_controls?:boolean;
  viewer_highlight_controls?:boolean;
  interaction_recipes?:PadChoice[]|null;
  media_playlists?:PadChoice[]|null;
  featured_question?:FeaturedState|null;
  feed?:PadFeed;twitch?:PadTwitchStatus;
  chatbot?:{enabled:boolean;platforms:ChatPlatform[];chat_tools:boolean;poll:LocalPoll|null;chat_inputs?:Partial<Record<ChatPlatform,boolean>>;youtube:ChatPollProvider;kick:ChatPollProvider};
  stream_tools?:{countdown:StreamCountdown;automations_enabled:boolean;counters:(PadChoice&{value:number;slug:string})[]};
};
export type PadCommand=<T={message?:string}>(op:string,data:Record<string,unknown>)=>Promise<T>;
export function padId(){
  return globalThis.crypto?.randomUUID?.()??Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16).padStart(8,'0')).join('');
}
export function padError(error:unknown){return error instanceof Error?error.message:'The change could not be completed.';}
