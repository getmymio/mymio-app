import {defaultLarynxFilter,larynxPresets} from './larynx-presets';
import {canStartPoll,defaultPollDefaults} from './launchpad-quick-poll';
import type {tileColors,tileIcons} from './launchpad-tiles';
import type {ChatPlatform,PadState,PadStep,PadTile,QuickPollSettings} from './launchpad-types';

export const padPresetCategories=['Alerts','OBS','Larynx-FX','Chat','Stream tools','Voices'] as const;
export type PadPresetCategory=typeof padPresetCategories[number];

type PresetTile=Omit<PadTile,'id'>;
type SharedTarget='obs_audio'|'larynx';
export type PadPresetStarter={tile:PadTile;instruction:string;sharedTarget?:SharedTarget};
export type PadPreset={
  id:string;
  name:string;
  category:PadPresetCategory;
  icon:keyof typeof tileIcons;
  color:keyof typeof tileColors;
  description:string;
  terms?:string[];
  setup?:string;
  sharedTarget?:SharedTarget;
  larynx?:boolean;
  advancedBehavior?:boolean;
  inputBehavior?:boolean;
  liveToggle?:boolean;
  readiness?:(state:PadState)=>string|undefined;
  available?:(state:PadState)=>boolean;
  build:(state:PadState)=>PresetTile;
};

type Behavior=Pick<PresetTile,'behavior'|'alternate_steps'|'primary_option_label'|'toggle_options'>;
type PresetOptions=Behavior&Pick<PadPreset,'terms'|'setup'|'larynx'|'sharedTarget'|'readiness'|'available'>&{liveToggle?:PadStep;temporaryMute?:boolean};

const categoryColor:Record<PadPresetCategory,PadPreset['color']>={
  Alerts:'coral', OBS:'blue', 'Larynx-FX':'violet', Chat:'green', 'Stream tools':'amber', Voices:'rose',
};

function preset(id:string,name:string,category:PadPresetCategory,icon:PadPreset['icon'],description:string,
  steps:PadStep[]|((state:PadState)=>PadStep[]), options:PresetOptions={}):PadPreset{
  const {setup,terms,larynx,sharedTarget,liveToggle,readiness,available,temporaryMute,...behavior}=options;
  const color=categoryColor[category];
  return {id,name,category,icon,color,description,setup,terms,larynx,sharedTarget,readiness,available,liveToggle:Boolean(liveToggle),
    advancedBehavior:Boolean(behavior.behavior&&behavior.behavior!=='press'&&behavior.behavior!=='prompt'),
    inputBehavior:behavior.behavior==='prompt',
    build:state=>{
      const appearance={label:name,color,icon};
      if(liveToggle&&state.live_state_buttons)return {...appearance,steps:[structuredClone(liveToggle)]};
      if(temporaryMute!==undefined&&state.obs_mute_restore)return {...appearance,behavior:'momentary',steps:[{action:'obs_mute_temporary',source:'',value:temporaryMute}]};
      return structuredClone({...appearance,steps:typeof steps==='function'?steps(state):steps,...behavior});
    }};
}

function toggle(first:string,other:string,alternate:PadStep[]):Behavior{
  return {behavior:'toggle',primary_option_label:first,toggle_options:[{label:other,steps:alternate}]};
}

const pauseAlerts:PadStep={action:'queue_pause',value:true};
const resumeAlerts:PadStep={action:'queue_pause',value:false};
const muteAlerts:PadStep={action:'queue_mute',value:true};
const unmuteAlerts:PadStep={action:'queue_mute',value:false};
const skipAlert:PadStep={action:'queue_skip'};
const startCountdown:PadStep={action:'countdown_control',operation:'start'};
const pauseCountdown:PadStep={action:'countdown_control',operation:'pause'};
const resumeCountdown:PadStep={action:'countdown_control',operation:'resume'};
const resetCountdown:PadStep={action:'countdown_control',operation:'reset'};
const enableAutomations:PadStep={action:'automations_enabled',value:true};
const pauseAutomations:PadStep={action:'automations_enabled',value:false};
const enableChatBot:PadStep={action:'chatbot_enabled',value:true};
const pauseChatBot:PadStep={action:'chatbot_enabled',value:false};
const enablePersona:PadStep={action:'quick_persona',persona_id:null,enabled:true,use_current:true};
const pausePersona:PadStep={action:'quick_persona',persona_id:null,enabled:false,use_current:true};

const chooseAudio='Choose the OBS audio input.';
const chooseSource='Choose a source in the scene that should change.';
const chooseFilter='Choose your OBS audio input and its Larynx-FX filter.';
const chooseCounter='Choose the counter this button will update.';
const hasMediaPlaylists=(state:PadState)=>state.media_playlists!=null;
const larynxTarget={source:'',filter_name:defaultLarynxFilter};

const needsCounter=(state:PadState)=>state.stream_tools?.counters.length?undefined:'Create a counter in Streamer → Tools';
const needsBot=(state:PadState)=>state.chatbot?.platforms.length?undefined:'Choose chat platforms in Streamer';
const needsPersona=(state:PadState)=>state.quick.persona_id?undefined:'Select a persona in Quick Controls';
const needsSavedPersona=(state:PadState)=>state.personas.length?undefined:'Create a persona first';
const needsVoice=(state:PadState)=>state.profiles.length?undefined:'Create a profile in My Voices';
const needsPoll=(settings:Pick<QuickPollSettings,'target'|'platform'>)=>(state:PadState)=>
  canStartPoll(state,settings)?undefined:'Poll connection setup needed';

function obsMute(value?:boolean):PadStep{
  return {action:'obs_mute',source:'',value};
}

function obsVisibility(value?:boolean):PadStep{
  return {action:'obs_visibility',source:'',value};
}

function cycleEffects(names:string[]=[],direction:'next'|'previous'='next'):PadStep{
  return {action:'obs_larynx_cycle',...larynxTarget,direction,presets:names.map(name=>larynxPresets.indexOf(name))};
}

function pickEffect(name:string):PadStep{
  return {action:'obs_larynx_preset',...larynxTarget,preset:larynxPresets.indexOf(name)};
}

function adjustCounter(operation:'add'|'set'|'reset',amount:number){
  return (state:PadState):PadStep[]=>{
    const counters=state.stream_tools?.counters;
    const counter_id=counters?.length===1?counters[0].id:'';
    return [{action:'counter_adjust',counter_id,operation,amount}];
  };
}

function vote(platform:ChatPlatform,target:'chat'|'twitch'|'youtube',title:string,choices:string[]):PadStep{
  return {action:'chatbot_poll_start',settings:{target,platform,title,choices,duration:60}};
}

export const padPresets:readonly PadPreset[]=[
  preset('pause-alerts','Pause alerts','Alerts','bell_off','Hold upcoming alerts in the queue.',[pauseAlerts],{terms:['donations','delivery','queue']}),
  preset('resume-alerts','Resume alerts','Alerts','play','Resume delivery of queued alerts.',[resumeAlerts],{terms:['donations','delivery','unpause']}),
  preset('mute-alerts','Mute alerts','Alerts','muted','Silence alert audio while keeping alerts visible.',[muteAlerts],{terms:['donations','tts','quiet','audio']}),
  preset('unmute-alerts','Unmute alerts','Alerts','volume','Turn alert audio back on.',[unmuteAlerts],{terms:['donations','tts','sound']}),
  preset('skip-current-alert','Skip current alert','Alerts','skip','Stop the alert currently on screen.',[skipAlert],{terms:['stop','stop audio','donations']}),
  preset('toggle-alert-delivery','Toggle alert delivery','Alerts','bell','Switch between pausing and resuming the queue.',[pauseAlerts],
    {...toggle('Pause alerts','Resume alerts',[resumeAlerts]),liveToggle:{action:'queue_pause',value:'toggle'},terms:['donations','queue','resume','pause']}),
  preset('toggle-alert-sound','Toggle alert sound','Alerts','volume','Switch between muted and unmuted alerts.',[muteAlerts],
    {...toggle('Mute alerts','Unmute alerts',[unmuteAlerts]),liveToggle:{action:'queue_mute',value:'toggle'},terms:['donations','audio','mute','unmute']}),
  preset('pause-or-skip-alerts','Pause or skip alerts','Alerts','bell','Tap once to pause upcoming alerts. Double tap to skip the current one.',[pauseAlerts],
    {behavior:'double_tap',alternate_steps:[skipAlert],terms:['double click','donations','queue']}),
  preset('welcome-alert','Welcome viewers','Alerts','megaphone','Queue a spoken welcome for your audience.',[{action:'alert',text:'Welcome to the stream! Glad you’re here.'}]),
  preset('thanks-alert','Thank your supporters','Alerts','heart','Queue a spoken thank-you to your supporters.',[{action:'alert',text:'Thank you for supporting the stream. I really appreciate it!'}],{terms:['donation','tips','shoutout']}),
  preset('celebration-alert','Celebrate a win','Alerts','party','Queue a short celebration after a win.',[{action:'alert',text:'What a win! Well played, everyone!'}],{terms:['GG','game','victory']}),
  preset('back-soon-alert','Announce a short break','Alerts','wait','Tell viewers you’ll be back soon.',[{action:'alert',text:'I’m taking a short break. I’ll be back in a few minutes.'}],{terms:['BRB','be right back','intermission']}),
  preset('back-live-alert','Announce your return','Alerts','live','Welcome viewers back after a break.',[{action:'alert',text:'I’m back. Thanks for hanging out!'}],{terms:['return','BRB','resume']}),
  preset('custom-voice-alert','Personalised voice alert','Alerts','speech','Start with a spoken alert and choose its message, voice or overlay.',[{action:'alert',text:''}],
    {setup:'Enter a message. You can also change the voice, opening sound and overlay.',terms:['soundboard','tts','speech','shoutout']}),

  preset('clip-to-studio','Clip to Studio','OBS','scene','Save the last moments from your running OBS Replay Buffer in Studio’s Recent recordings.',[{action:'obs_replay_capture'}],
    {terms:['highlight','capture','replay','shorts','clip channel','video'],available:state=>state.obs.studio_replay!==undefined}),
  preset('switch-obs-scene','Switch OBS scene','OBS','scene','Switch the live program to a scene you choose.',[{action:'obs_scene',scene:''}],
    {setup:'Choose the OBS scene to switch to.',terms:['change scene','program','camera','gameplay']}),
  preset('swap-obs-scenes','Alternate OBS scenes','OBS','scene','Switch back and forth between two scenes.',[{action:'obs_scene',scene:''}],
    {...toggle('First scene','Second scene',[{action:'obs_scene',scene:''}]),setup:'Set a scene and label for each of the two options.',terms:['toggle','camera','gameplay','just chatting']}),
  preset('cycle-obs-scenes','Cycle three OBS scenes','OBS','board','Step through three scenes in order.',[{action:'obs_scene',scene:''}],
    {behavior:'toggle',primary_option_label:'Live',toggle_options:[{label:'Break',steps:[{action:'obs_scene',scene:''}]},{label:'End',steps:[{action:'obs_scene',scene:''}]}],
      setup:'Choose the OBS scene for each option and rename the options if needed.'}),
  preset('switch-to-break','Go to your break scene','OBS','wait','Switch to your break scene and pause upcoming alerts.',[{action:'obs_scene',scene:''},pauseAlerts],
    {setup:'Choose your break scene.',terms:['BRB','intermission','macro']}),
  preset('return-from-break','Return from your break scene','OBS','live','Switch back to your main scene and resume alerts.',[{action:'obs_scene',scene:''},resumeAlerts],
    {setup:'Choose the scene to return to.',terms:['back','go live','restore','resume','macro']}),
  preset('obs-mute-input','Mute OBS audio input','OBS','muted','Mute a mic, game or desktop audio input.',[obsMute(true)],{setup:chooseAudio,terms:['microphone','audio','silence']}),
  preset('obs-unmute-input','Unmute OBS audio input','OBS','volume','Unmute a mic, game or desktop audio input.',[obsMute(false)],{setup:chooseAudio,terms:['microphone','audio']}),
  preset('obs-toggle-input','Toggle OBS input mute','OBS','voice','Flip the current mute state of a mic or audio input.',[obsMute()],{setup:chooseAudio,terms:['microphone','unmute','mute toggle']}),
  preset('obs-push-to-talk','OBS push to talk','OBS','voice','Unmute the microphone while the button is held.',[obsMute(false)],
    {behavior:'momentary',alternate_steps:[obsMute(true)],temporaryMute:false,sharedTarget:'obs_audio',setup:chooseAudio,terms:['PTT','hold','temporary','mic']}),
  preset('obs-push-to-mute','OBS push to mute','OBS','mic_off','Mute the microphone while the button is held.',[obsMute(true)],
    {behavior:'momentary',alternate_steps:[obsMute(false)],temporaryMute:true,sharedTarget:'obs_audio',setup:chooseAudio,terms:['cough button','hold','temporary','mic']}),
  preset('obs-show-source','Show an OBS source','OBS','show','Show a camera, graphic or overlay in a scene.',[obsVisibility(true)],{setup:chooseSource,terms:['visibility','camera','show source']}),
  preset('obs-hide-source','Hide an OBS source','OBS','show','Hide a camera, graphic or overlay in a scene.',[obsVisibility(false)],{setup:chooseSource,terms:['visibility','camera','hide source']}),
  preset('obs-toggle-source','Toggle OBS source visibility','OBS','overlay','Show or hide a source based on its current visibility.',[obsVisibility()],{setup:chooseSource,terms:['camera','webcam','graphics','overlay']}),
  preset('obs-restart-media','Restart OBS media','OBS','play','Restart a video or audio media source from the beginning.',[{action:'obs_media',source:''}],
    {setup:'Choose the media source already configured in OBS.',terms:['video','stinger','sound','music','clip','replay']}),
  preset('obs-show-restart-media','Show and play OBS media','OBS','play','Show a video or audio source and restart it in one press.',[{action:'obs_media',source:'',show:true}],
    {setup:'Choose the media source and the scene where it should appear.',terms:['video','stinger','sound','music','clip']}),
  preset('media-playlist-play','Play media playlist','OBS','play','Play the first clip of a saved playlist.',
    [{action:'media_playlist',operation:'play'}],{available:hasMediaPlaylists,setup:'Choose the saved playlist to play.',
      readiness:state=>state.media_playlists?.length?undefined:'Save a playlist in Streamer first.',terms:['video','clip','media','playlist']}),
  preset('media-playlist-next','Next playlist clip','OBS','skip','Advance the active playlist to its next clip.',
    [{action:'media_playlist',operation:'next'}],{available:hasMediaPlaylists,terms:['video','skip','media','playlist']}),
  preset('media-playlist-pause','Pause playlist','OBS','pause','Pause the clip playing in the active playlist.',
    [{action:'media_playlist',operation:'pause'}],{available:hasMediaPlaylists,terms:['video','media','playlist']}),
  preset('media-playlist-resume','Resume playlist','OBS','play','Continue the current clip where playback paused.',
    [{action:'media_playlist',operation:'resume'}],{available:hasMediaPlaylists,terms:['video','unpause','media','playlist']}),
  preset('media-playlist-stop','Stop playlist','OBS','power','End playback using the playlist’s saved finish behavior.',
    [{action:'media_playlist',operation:'stop'}],{available:hasMediaPlaylists,terms:['video','media','playlist','return']}),

  preset('while-held-effect','While-held effect','Larynx-FX','voice','Apply a voice effect while held. Restore the previous effect and bypass state on release.',
    [{action:'obs_larynx_temporary',...larynxTarget,preset:null,bypass:false}],
    {behavior:'momentary',larynx:true,setup:chooseFilter,terms:['voice changer','momentary','temporary','hold']}),
  preset('while-held-clean','Bypass effects while held','Larynx-FX','bypass','Speak with the filter bypassed while held, then restore it.',
    [{action:'obs_larynx_temporary',...larynxTarget,preset:null,bypass:true}],
    {behavior:'momentary',larynx:true,setup:chooseFilter,terms:['voice changer','momentary','clean','temporary','hold']}),
  preset('cycle-effects','Cycle effects','Larynx-FX','next','Activate the next effect in the rotation, starting from the current OBS selection.',[cycleEffects()],
    {larynx:true,setup:'Choose an input, its Larynx-FX filter and the effect order.',terms:['roll effects','voice changer','next effect','rotation','preset']}),
  preset('previous-effect','Previous effect','Larynx-FX','previous','Activate the previous effect in the rotation, starting from the current OBS selection.',[cycleEffects([],'previous')],
    {larynx:true,setup:'Choose an input, its Larynx-FX filter and the effect order.',terms:['roll effects','voice changer','backward','preset']}),
  preset('cycle-robot-effects','Cycle robot effects','Larynx-FX','robot','Rotate through Clean, Classic Robot, Android and Tiny Droid.',
    [cycleEffects(['Clean','Classic Robot','Android / Cyborg','Tiny Droid'])],{larynx:true,setup:chooseFilter,terms:['robot','sci-fi','cyborg','voice changer']}),
  preset('cycle-fantasy-effects','Cycle fantasy effects','Larynx-FX','party','Rotate through Clean, Ghost, Dragon and Wise Wizard.',
    [cycleEffects(['Clean','Ghost / Banshee','Dragon','Elderly / Wise Wizard'])],{larynx:true,setup:chooseFilter,terms:['rpg','character','monster','voice changer']}),
  preset('cycle-radio-effects','Cycle radio effects','Larynx-FX','signal','Rotate through Clean, Walkie-Talkie, Telephone and Old Vinyl.',
    [cycleEffects(['Clean','Tactical Walkie-Talkie','Vintage Telephone','Old Vinyl / 1920s Radio'])],{larynx:true,setup:chooseFilter,terms:['radio','comms','voice changer']}),
  preset('select-larynx-effect','Choose a Larynx-FX effect','Larynx-FX','speech','Activate a particular effect in one press.',[pickEffect('Clean')],
    {setup:'Choose your OBS input, Larynx-FX filter and effect.',terms:['voice changer','custom preset']}),
  preset('enable-larynx-fx','Enable Larynx-FX','Larynx-FX','power','Enable the filter and use the effect currently selected in OBS.',
    [{action:'obs_larynx_bypass',...larynxTarget,value:false}],{setup:chooseFilter,terms:['unbypass','activate','turn on','voice changer']}),
  preset('bypass-larynx-fx','Bypass Larynx-FX','Larynx-FX','bypass','Disable processing and keep the selected effect for later.',
    [{action:'obs_larynx_bypass',...larynxTarget,value:true}],{setup:chooseFilter,terms:['clean','dry','disable','turn off','voice changer']}),
  preset('robot-larynx-preset','Classic Robot','Larynx-FX','robot','Turn on the Classic Robot effect in one press.',[pickEffect('Classic Robot')],
    {setup:chooseFilter,terms:['robot','voice changer']}),
  preset('dragon-larynx-preset','Dragon voice','Larynx-FX','speech','Turn on the Dragon effect in one press.',[pickEffect('Dragon')],
    {setup:chooseFilter,terms:['fantasy','monster','voice changer']}),
  preset('toggle-larynx-bypass','Toggle Larynx-FX bypass','Larynx-FX','bypass','Turn the filter on or off based on its current OBS state.',
    [{action:'obs_larynx_bypass',...larynxTarget}],{setup:chooseFilter,terms:['disable','enable','dry','effects off']}),

  preset('enable-chat-bot','Enable chat bot','Chat','chat','Resume the bot on its configured chat platforms.',[enableChatBot],
    {readiness:needsBot,terms:['chatbot','kick','twitch','youtube']}),
  preset('pause-chat-bot','Pause chat bot','Chat','pause','Pause the bot across its configured chat platforms.',[pauseChatBot],{terms:['chatbot','kick','twitch','youtube']}),
  preset('toggle-chat-bot','Toggle chat bot','Chat','chat','Switch between pausing and enabling the bot.',[pauseChatBot],
    {...toggle('Pause bot','Enable bot',[enableChatBot]),liveToggle:{action:'chatbot_enabled',value:'toggle'},readiness:needsBot}),
  preset('create-poll','Create a poll','Chat','poll','Enter a new question and choices each time you press the button.',
    state=>[{action:'chatbot_poll_prompt',settings:defaultPollDefaults(state)}],
    {behavior:'prompt',setup:'Choose where this button starts its polls.',
      readiness:state=>needsPoll(defaultPollDefaults(state))(state),
      terms:['ask for input','prompt','vote','audience','twitch','youtube','kick']}),
  preset('start-twitch-poll','Start a Twitch poll','Chat','poll','Start a native Twitch poll from a saved question.',[vote('twitch','twitch','',['Yes','No'])],
    {setup:'Enter the Twitch poll question, choices and duration.',readiness:needsPoll({platform:'twitch',target:'twitch'}),terms:['vote','audience','affiliate','partner']}),
  preset('start-youtube-poll','Start a YouTube poll','Chat','poll','Start a native YouTube live chat poll.',[vote('youtube','youtube','',['Yes','No'])],
    {setup:'Enter the YouTube poll question and choices.',readiness:needsPoll({platform:'youtube',target:'youtube'}),terms:['vote','audience','live chat']}),
  preset('start-chat-vote','Start a chat vote','Chat','poll','Let viewers vote in chat on a saved question.',
    state=>[vote(state.chatbot?.platforms[0]??'twitch','chat','',['Yes','No'])],
    {setup:'Choose the chat platform, then set the question and choices.',readiness:needsBot,terms:['twitch','kick','youtube','poll']}),
  preset('poll-play-next','Poll what to play next','Chat','poll','Start with a game or map selection question.',
    state=>[vote(state.chatbot?.platforms[0]??'twitch','chat','What should we play next?',['One more round','Something different'])],
    {setup:'Choose the platform and adjust the choices for this stream.',readiness:needsBot,terms:['game','map','audience','vote']}),
  preset('twitch-prediction','Start a Twitch prediction','Chat','flag','Start a Twitch channel points prediction.',
    [{action:'twitch_create_prediction',settings:{title:'Will we win the next match?',outcomes:['Win','Lose'],duration:60}}],
    {setup:'Confirm the prediction, outcomes and duration.',readiness:state=>state.twitch?.capabilities?.predictions_manage?undefined:'Twitch prediction permission needed',
      terms:['channel points','outcome','bets']}),
  preset('twitch-snooze-ad','Snooze a Twitch ad','Chat','pause','Snooze the next Twitch ad if the channel has a snooze available.',
    [{action:'twitch_snooze_ad'}],{readiness:state=>state.twitch?.capabilities?.ads_manage?undefined:'Twitch ad permission needed',terms:['commercial','ads','delay ad']}),

  preset('start-countdown','Start countdown','Stream tools','wait','Start the countdown at its saved duration.',[startCountdown],{terms:['timer','break','widget','OBS']}),
  preset('pause-countdown','Pause countdown','Stream tools','pause','Pause the countdown and keep the remaining time.',[pauseCountdown],{terms:['timer','break','widget']}),
  preset('resume-countdown','Resume countdown','Stream tools','play','Continue a paused countdown.',[resumeCountdown],{terms:['timer','break','widget']}),
  preset('reset-countdown','Reset countdown','Stream tools','wait','Return the countdown to its saved duration.',[resetCountdown],{terms:['timer','break','widget']}),
  preset('restart-countdown','Restart countdown','Stream tools','wait','Reset and immediately start the countdown.',[resetCountdown,startCountdown],{terms:['timer','break','widget','macro']}),
  preset('show-lower-third','Show lower third','Stream tools','overlay','Display the saved lower third on its Browser Source.',
    [{action:'on_air_widget',widget:'lower-third',visible:true}],{terms:['title','guest','widget','OBS']}),
  preset('hide-lower-third','Hide lower third','Stream tools','overlay','Clear the lower third from its Browser Source.',
    [{action:'on_air_widget',widget:'lower-third',visible:false}],{terms:['title','guest','widget','OBS']}),
  preset('show-sponsor-card','Show sponsor card','Stream tools','overlay','Display the saved sponsor card.',
    [{action:'on_air_widget',widget:'sponsor',visible:true}],{terms:['sponsor','graphic','widget']}),
  preset('hide-sponsor-card','Hide sponsor card','Stream tools','overlay','Clear the sponsor card.',
    [{action:'on_air_widget',widget:'sponsor',visible:false}],{terms:['sponsor','graphic','widget']}),
  preset('cue-cards-next','Next cue','Stream tools','next','Advance the current Cue Cards show to its next segment.',[{action:'cue_step',direction:'next'}],
    {available:state=>state.cue_cards_controls===true,terms:['cue cards','producer','show plan','run of show']}),
  preset('cue-cards-previous','Previous cue','Stream tools','previous','Return to the previous segment in your Cue Cards show.',[{action:'cue_step',direction:'previous'}],
    {available:state=>state.cue_cards_controls===true,terms:['cue cards','producer','show plan','run of show']}),
  preset('clear-featured-question','Clear featured question','Stream tools','chat','Remove the current question from its OBS Browser Source.',[{action:'clear_featured_question'}],
    {available:state=>Boolean(state.featured_question),terms:['question','chat','overlay','hide']}),
  preset('mark-show-highlight','Mark highlight','Stream tools','flag','Mark the current moment for editing in Studio.',[{action:'show_highlight'}],
    {available:state=>state.show_highlights_controls===true,terms:['marker','clip','OBS','Studio','show timeline']}),
  preset('viewer-highlight-capture','Capture highlight for review','Stream tools','scene','Save the last moments from OBS for review and export.',[{action:'viewer_highlight'}],
    {available:state=>state.viewer_highlight_controls===true,terms:['clip','GIF','replay','viewer highlight']}),
  preset('pause-interaction-effects','Pause and clear effects','Stream tools','pause','Freeze incoming interaction rules and clear the active visual effects.',[{action:'interaction_control',operation:'pause_clear'}],
    {available:state=>state.interaction_recipes!=null,terms:['interactions','reset','safety','stop','overlay']}),
  preset('resume-interaction-effects','Resume interaction effects','Stream tools','play','Allow saved interaction rules to receive new events again.',[{action:'interaction_control',operation:'resume'}],
    {available:state=>state.interaction_recipes!=null,terms:['interactions','physics','overlay']}),
  preset('play-interaction-recipe','Run an interaction recipe','Stream tools','launch','Play a saved interaction from this button.',[{action:'run_interaction',recipe_id:''}],
    {available:state=>Boolean(state.interaction_recipes?.length),setup:'Choose an enabled interaction recipe.',terms:['interactions','chat','effects','prop']}),
  preset('start-quiet-break','Start a quiet break','Stream tools','wait','Pause alerts and start a fresh break countdown.',[pauseAlerts,resetCountdown,startCountdown],
    {terms:['BRB','timer','macro','intermission']}),
  preset('finish-quiet-break','Finish a quiet break','Stream tools','live','Clear the countdown and resume alert delivery.',[resetCountdown,resumeAlerts],{terms:['BRB','timer','macro','intermission']}),
  preset('counter-add','Add 1 to a counter','Stream tools','award','Count wins, attempts, points or another custom event.',adjustCounter('add',1),
    {setup:chooseCounter,readiness:needsCounter,terms:['score','increment','OBS widget']}),
  preset('counter-subtract','Subtract 1 from a counter','Stream tools','award','Subtract one point or correct the last increment.',adjustCounter('add',-1),
    {setup:chooseCounter,readiness:needsCounter,terms:['score','decrement','OBS widget']}),
  preset('counter-set','Set a counter value','Stream tools','award','Set a counter to a number you choose.',adjustCounter('set',0),
    {setup:'Choose a saved counter and enter the value to set.',readiness:needsCounter,terms:['score','OBS widget']}),
  preset('counter-reset','Reset a counter','Stream tools','flag','Reset a saved counter to zero.',adjustCounter('reset',0),
    {setup:chooseCounter,readiness:needsCounter,terms:['score','OBS widget']}),
  preset('pause-automations','Pause automations','Stream tools','pause','Suspend automatic actions from Streamer rules.',[pauseAutomations],{terms:['rules','automation','macros']}),
  preset('enable-automations','Enable automations','Stream tools','launch','Allow saved automation rules to trigger actions.',[enableAutomations],{terms:['rules','automation','macros']}),
  preset('toggle-automations','Toggle automations','Stream tools','launch','Switch between pausing and enabling the saved rules.',[pauseAutomations],
    {...toggle('Pause automations','Enable automations',[enableAutomations]),liveToggle:{action:'automations_enabled',value:'toggle'}}),

  preset('select-donation-voice','Set donation voice','Voices','voice','Choose the default voice for donation messages.',
    state=>[{action:'quick_voice',profile_id:state.quick.profile_id}],{setup:'Choose a profile from My Voices.',readiness:needsVoice,terms:['tts','speaker','voice clone']}),
  preset('restore-automatic-voice','Use automatic donation voice','Voices','voice','Clear the fixed default voice so automatic selection can apply.',
    [{action:'quick_voice',profile_id:null}],{terms:['tts','reset voice','auto voice']}),
  preset('choose-chat-persona','Switch chat persona','Voices','persona','Choose a saved persona and enable its chat replies.',
    state=>[{action:'quick_persona',persona_id:state.quick.persona_id,enabled:true,use_current:!state.quick.persona_id}],
    {setup:'Choose a saved persona for chat replies.',readiness:needsSavedPersona,terms:['AI','character','chat assistant','LLM']}),
  preset('enable-persona-replies','Enable persona replies','Voices','chat','Turn replies on for the currently selected persona.',[enablePersona],
    {readiness:needsPersona,terms:['AI','chat assistant','LLM']}),
  preset('pause-persona-replies','Pause persona replies','Voices','pause','Turn replies off and keep the selected persona.',[pausePersona],{terms:['AI','chat assistant','LLM']}),
  preset('toggle-persona-replies','Toggle persona replies','Voices','persona','Switch between pausing and enabling replies for the active persona.',[pausePersona],
    {...toggle('Pause replies','Enable replies',[enablePersona]),liveToggle:{action:'quick_persona',enabled:'toggle',use_current:true,persona_id:null},readiness:needsPersona}),
];

export const larynxKitControls=[
  {id:'next',label:'Next effect',description:'Step forward through the shared rotation and activate the effect.',icon:'next',initial:true},
  {id:'previous',label:'Previous effect',description:'Step backward through the shared rotation and activate the effect.',icon:'previous',initial:true},
  {id:'enable',label:'Enable Larynx-FX',description:'Use the effect currently selected in OBS.',icon:'power',initial:true},
  {id:'bypass',label:'Bypass Larynx-FX',description:'Speak without effects and keep your selection for later.',icon:'bypass',initial:true},
  {id:'favorite',label:'Favourite effect',description:'Select and enable a particular effect.',icon:'star',initial:false},
  {id:'hold-bypass',label:'Bypass effects while held',description:'Speak clean while held. Release restores the previous state.',icon:'bypass',initial:false},
] as const;

export type LarynxKitControl=typeof larynxKitControls[number]['id'];
type LarynxControlKit={source:string;filterName:string;presets:number[];favorite:number;controls:LarynxKitControl[]};

export function buildLarynxControlKit({source,filterName,presets,favorite,controls}:LarynxControlKit):PresetTile[]{
  const target={source,filter_name:filterName};
  return larynxKitControls.filter(control=>controls.includes(control.id)).map(control=>{
    const tile={label:control.label,color:categoryColor['Larynx-FX'],icon:control.icon};
    switch(control.id){
      case 'next':
      case 'previous':return {...tile,steps:[{action:'obs_larynx_cycle',...target,presets:[...presets],direction:control.id}]};
      case 'enable':
      case 'bypass':return {...tile,steps:[{action:'obs_larynx_bypass',...target,value:control.id==='bypass'}]};
      case 'favorite':return {...tile,label:larynxPresets[favorite],steps:[{action:'obs_larynx_preset',...target,preset:favorite}]};
      case 'hold-bypass':return {...tile,behavior:'momentary',steps:[{action:'obs_larynx_temporary',...target,preset:null,bypass:true}]};
    }
  });
}
