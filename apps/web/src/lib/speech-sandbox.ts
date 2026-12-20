import {overlayBlockDefaults,validOverlayBlocks} from './overlay-blocks';
import {validMotionFields} from './overlay-options';
import type {Appearance,GenerationOptions,LiveSettings,Profile,Synthesis} from './api';
import {api} from './api';
import type {AnalysisLanguage,AnalysisPreview,AnalysisSettings} from './donation-analysis';
import {expressiveAnalysis,reactionReadingSettings,readyPolishExpressiveModel,validAnalysis,type ExpressiveModelAvailability} from './donation-analysis';
import type {ChatActionPreview,ChatActionsState} from './chat-actions';
import {validCustomReplyLanguage,validPersonaDonationSettings,type ChannelFactMatch,type ChatModel,type ChatSettings,type ModelResolution,type Persona,type PersonaDonationRoute,type ReplyFacts,type ReplyNewsProvider} from './live-chat';
import {isFishMood,isFishMoodIntensity,withoutFishMood,type DeliveryPlan,type FishMoodSettings,type SpeechPreviewQuality,type SpeechRenderGrouping} from './speech-expression';
import {validGeneration,restoreGeneration} from '../components/voice-generation-controls';
import type {PersonaCharacterSettings} from '../components/persona-character-controls';

export type SandboxKind='donation'|'question'|'tts';
export type SandboxPersonaPreset={id:string;name:string;inspired_by:string;summary:string;strengths:string[];rough_edges:string[];tags:string[];avatar:{kind:'svg';id:string};prompts:Record<Exclude<AnalysisLanguage,'auto'>,string>};
export type SandboxExpression={enabled:boolean;model_selection:'auto'|'manual';model_id:string;donation_language:AnalysisLanguage;max_segments:number;timeout_seconds:number;render_grouping?:SpeechRenderGrouping};
export type SandboxReview={mode:'off'|'manual'|'llm';model_id:string|null};
export type SandboxSpeech=FishMoodSettings&{mode:'natural'|'automatic';quality:SpeechPreviewQuality;speed:number|null;generation:GenerationOptions|null};
export type SandboxInput={
  kind:SandboxKind;text:string;user:string;amount:number;currency:string;tier:string;language:AnalysisLanguage;profile_id:string|null;routing:boolean;
  analysis:AnalysisSettings;filters:LiveSettings;actions:ChatActionsState;
  chat:{enabled:boolean;settings:ChatSettings;model_id?:string|null;persona_id:string|null;preset_id?:string|null;action_id:string|null;extra_prompt:string;character_controls?:PersonaCharacterSettings};
  review:SandboxReview;expression:SandboxExpression;speech:SandboxSpeech;
};
export type SandboxConfig={
  defaults:{analysis:AnalysisSettings;filters:LiveSettings;chat:ChatSettings;actions:ChatActionsState;expression:SandboxExpression&FishMoodSettings;review:SandboxReview;speech:SandboxSpeech;profile_id?:string|null;routed_profile_id?:string|null;language?:AnalysisLanguage;routing?:boolean;mapped_appearance?:boolean;display_seconds?:number;queue?:{cooldown_seconds:number|null;max_pending:number|null}};
  models:ChatModel[];personas:Persona[];profiles:Profile[];languages:Array<{id:string;name:string}>;
  model_resolution_by_language?:Record<string,ModelResolution>;
  model_resolution_by_reply_mode?:Partial<Record<NonNullable<ChatSettings['reply_mode']>,Record<string,ModelResolution>>>;
  recommended_reply_models_by_mode?:Partial<Record<NonNullable<ChatSettings['reply_mode']>,Record<string,string[]>>>;
  persona_presets?:SandboxPersonaPreset[];
  character_controls_available?:boolean;
  current_facts_available?:boolean;
  current_facts_provider?:ReplyNewsProvider;
  current_facts_public_references?:boolean;
  current_facts_video_search?:boolean;
  current_facts_wikipedia?:boolean;
  reply_token_limit?:number;
  appearance:Appearance;runtime:{runtime_available:boolean;message:string|null};
  profile_languages?:Record<string,Exclude<AnalysisLanguage,'auto'>|null>;
  profile_speech_languages?:Record<string,string|null>;
  profile_language_sources?:Record<string,'profile'|'sample'|'checkpoint'|null>;
  primary_language?:Exclude<AnalysisLanguage,'auto'>|null;
};
export type SandboxStage={id:string;label:string;status:'passed'|'changed'|'skipped'|'blocked'|'held'|'unavailable'|'error';input_text:string|null;output_text:string|null;seconds:number;reason:string|null;model_id:string|null};
export type SandboxReceipt={
  id:string;kind:SandboxKind;language:string;speech_language?:string;original_text:string;filtered_text:string;repaired_text:string;spoken_text:string;
  donation_route?:PersonaDonationRoute;display_text?:string;
  profile_id:string|null;appearance:Appearance;appearance_id:string|null;routing:{matched_rule:number|null;profile_id:string|null;appearance_id:string|null;reason:string};
  reply:{text:string;display_text?:string;model_id:string|null;model_resolution?:ModelResolution;custom_reply_language?:string|null;persona_name?:string;persona_temporary?:boolean;persona_preset_id?:string|null;persona_inspired_by?:string|null;character_controls?:PersonaCharacterSettings;finish_reason?:'stop'|'length'|null;completion_warning?:string|null;current_facts?:ReplyFacts;channel_knowledge?:ChannelFactMatch[];channel_answer_fallback?:boolean;reply_origin?:'news'}|null;
  action:ChatActionPreview;analysis:AnalysisPreview|null;
  review:{decision:'allow'|'hold'|'block'|'unreviewed';available:boolean;reason:string|null};
  delivery_plan:DeliveryPlan|null;stages:SandboxStage[];renderable:boolean;render_reasons:string[];
  timings:{total_seconds:number};run_token:string;expires_at:string;
};
export type SandboxAudio=Synthesis&{delivery_plan:DeliveryPlan|null;run_id:string;private:true};
export type SandboxRenderAttempt={run_token:string;attempt_id:string};
export type SandboxRenderProgress={
  stage:string;status:'queued'|'running';elapsed_seconds:number;updated_at:string;last_update_age_seconds:number;
  progress_basis:'steps'|'items'|'bytes'|'unknown';percent:number|null;eta_seconds:number|null;
  completed_steps?:number;total_steps?:number;
  scope?:'stage';chunk_index?:number;chunk_total?:number;passage_index?:number;passage_total?:number;
};
type SandboxRenderStatus={status:'rendering';progress?:SandboxRenderProgress}|{status:'not_started'}|{status:'complete';audio:SandboxAudio;expires_at:string}|{status:'failed';message:string;status_code?:number;code?:string};
type SandboxRenderedAudio={audio:SandboxAudio;expires_at?:string};

export class SandboxRenderUnconfirmed extends Error {}

function waitForRenderStatus(delay:number,signal:AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve,reject)=>{
    const timeout=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},delay);
    function abort(){clearTimeout(timeout);reject(signal.reason);}
    signal.addEventListener('abort',abort,{once:true});
  });
}

function renderStatusRetryable(error:unknown) {
  const status=(error as {status?:number}|null)?.status;
  return status===undefined||[408,429,502,503,504].includes(status);
}

export async function renderSandboxAudio(attempt:SandboxRenderAttempt,signal:AbortSignal,update:(waiting:boolean,progress?:SandboxRenderProgress)=>void,statusOnly:boolean):Promise<SandboxRenderedAudio> {
  const body=JSON.stringify(attempt);
  let state:SandboxRenderStatus|undefined;
  let unconfirmedStart:unknown;
  if(!statusOnly){
    try{
      // Older Heart builds return the audio directly. Keep that response open for slow renders.
      const response=await api<SandboxAudio|SandboxRenderStatus>('/api/sandbox/render?background=true',{method:'POST',body,signal});
      if(!('status' in response))return {audio:response};
      state=response;
      if(state.status==='rendering')update(false,state.progress);
    }catch(error){
      signal.throwIfAborted();
      if(!renderStatusRetryable(error))throw error;
      unconfirmedStart=error;
      update(true);
    }
  }

  let consecutiveFailures=0,notStarted=0;
  while(true){
    signal.throwIfAborted();
    if(state?.status==='complete')return state;
    if(state?.status==='failed')throw Object.assign(new Error(state.message),{status:state.status_code,code:state.code});
    if(state?.status==='not_started'&&++notStarted>=3){
      throw unconfirmedStart??new Error('Mymio could not find this generation. Run the speech test again.');
    }
    if(state?.status==='rendering')notStarted=0;
    if(state||consecutiveFailures)await waitForRenderStatus(Math.min(2_000*2**consecutiveFailures,10_000),signal);
    try{
      state=await api<SandboxRenderStatus>('/api/sandbox/render/status',{method:'POST',body,signal:AbortSignal.any([signal,AbortSignal.timeout(8_000)])});
      if(!['rendering','not_started','complete','failed'].includes(state.status))throw new Error('Unknown render status');
      consecutiveFailures=0;
      update(state.status==='not_started',state.status==='rendering'?state.progress:undefined);
    }catch(error){
      signal.throwIfAborted();
      if((error as {status?:number}|null)?.status===404&&unconfirmedStart)throw unconfirmedStart;
      if(!renderStatusRetryable(error))throw error;
      if(++consecutiveFailures>=5)throw new SandboxRenderUnconfirmed('Mymio could not confirm the generation status. The preview may still finish. Check its status when the connection is back.');
      state=undefined;
      update(true);
    }
  }
}

export type SandboxDraft={version:1;updated_at:number;input:SandboxInput;appearance:Appearance;mapped_appearance:boolean;display_seconds:number;queue?:{cooldown_seconds:number|null;max_pending:number|null}};

export const sandboxExamples:Record<string,{typos:string;question:string;tts:string;filters:string}>={
  en:{typos:'Thankyoufor the greatstream! Ireally appreciate it :) ❤️ KEKW',question:'[q] What was the best part of today’s stream?',tts:'Welcome! I am so excited... How are you doing? Take a breath, and enjoy the stream.',filters:'That spoiler was unexpected!!! @@@ ❤️'},
  pl:{typos:'Czescwszystkim! Dziekujeza superstream :) ❤️ KEKW',question:'[q] Co było dziś najlepsze podczas streama?',tts:'Cześć! Naprawdę się cieszę... Jak się masz? Weź oddech, i baw się dobrze.',filters:'Ten spoiler był niespodziewany!!! @@@ ❤️'},
  de:{typos:'Danke furden tollenStream! Ichfreue mich :) ❤️ KEKW',question:'[q] Was war heute der beste Moment im Stream?',tts:'Willkommen! Ich freue mich so sehr... Wie geht es dir? Atme durch, und genieße den Stream.',filters:'Dieser spoiler war unerwartet!!! @@@ ❤️'},
  fr:{typos:'Merci pource superstream! Cest tres sympa :) ❤️ KEKW',question:'[q] Quel était le meilleur moment du stream aujourd’hui ?',tts:'Bienvenue ! Je suis tellement content... Comment vas-tu ? Respire, et profite du stream.',filters:'Ce spoiler était inattendu !!! @@@ ❤️'},
  it:{typos:'Grazieper questo bellostream! E gia fantastico :) ❤️ KEKW',question:'[q] Qual è stato il momento migliore della diretta di oggi?',tts:'Benvenuti! Sono così felice... Come stai? Respira, e goditi la diretta.',filters:'Questo spoiler era inaspettato!!! @@@ ❤️'},
  sv:{typos:'Tackfor en fantastiskstream! Duhar ratt :) ❤️ KEKW',question:'[q] Vad var bäst med dagens stream?',tts:'Välkommen! Jag är så glad... Hur mår du? Ta ett andetag, och njut av streamen.',filters:'Denna spoiler var oväntad!!! @@@ ❤️'},
  es:{typos:'Graciaspor este granstream! Que emocion :) ❤️ KEKW',question:'[q] ¿Cuál fue el mejor momento del directo de hoy?',tts:'¡Bienvenidos! Estoy muy emocionado... ¿Cómo estás? Respira, y disfruta del directo.',filters:'Este spoiler fue inesperado!!! @@@ ❤️'},
};

export const voicePreviewSentences:Record<Exclude<AnalysisLanguage,'auto'>,string>={
  en:'Hello! This is my voice. It is good to hear you. How are you today?',
  pl:'Cześć! To jest mój głos. Miło cię słyszeć. Jak się dzisiaj masz?',
  de:'Hallo! Das ist meine Stimme. Schön, dich zu hören. Wie geht es dir heute?',
  fr:"Bonjour ! Voici ma voix. Cela fait plaisir de t’entendre. Comment vas-tu aujourd’hui ?",
  it:'Ciao! Questa è la mia voce. È bello sentirti. Come stai oggi?',
  sv:'Hej! Det här är min röst. Vad roligt att höra dig. Hur mår du i dag?',
  es:'¡Hola! Esta es mi voz. Me alegra escucharte. ¿Cómo estás hoy?',
};

export function copySandbox<T>(value:T):T{return JSON.parse(JSON.stringify(value)) as T;}
export function expressiveSandbox(input:SandboxInput,config?:{models:readonly ExpressiveModelAvailability[]}):SandboxInput{
  const selected=readyPolishExpressiveModel(config?.models);
  return {...input,kind:'donation',text:sandboxExamples.pl.typos,language:'pl',routing:true,
    analysis:expressiveAnalysis({...input.analysis,language:'pl'},config?.models),
    expression:{...input.expression,enabled:true,...(selected?{model_selection:'manual' as const,model_id:selected.id}:{})},
    speech:{...input.speech,mode:'automatic'},chat:{...input.chat,enabled:false}};
}
export function initialSandbox(config:SandboxConfig):SandboxInput{
  const defaults=copySandbox(config.defaults),language=defaults.chat.language;
  const input:SandboxInput={kind:'donation',text:(sandboxExamples[language]??sandboxExamples.en).typos,user:'Test viewer',amount:10,currency:'GBP',tier:'',language:defaults.language??'auto',profile_id:defaults.routed_profile_id??null,routing:defaults.routing??true,
    analysis:defaults.analysis,filters:defaults.filters,actions:defaults.actions,
    chat:{enabled:defaults.chat.enabled,settings:defaults.chat,persona_id:defaults.chat.persona_id,preset_id:null,action_id:null,extra_prompt:''},review:defaults.review,expression:{...withoutFishMood(defaults.expression),render_grouping:defaults.expression.render_grouping??'fluent'},speech:withoutFishMood(defaults.speech)};
  input.text=(sandboxExamples[sandboxEffectiveLanguage(input,config)]??sandboxExamples.en).typos;
  return input;
}
const object=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const nullableText=(value:unknown,max=150)=>value===null||typeof value==='string'&&value.length<=max;
const finite=(value:unknown,min:number,max:number,integer=false)=>typeof value==='number'&&Number.isFinite(value)&&value>=min&&value<=max&&(!integer||Number.isInteger(value));
const textList=(value:unknown,max:number,length:number)=>Array.isArray(value)&&value.length<=max&&value.every(item=>typeof item==='string'&&item.length<=length);
export function sandboxEffectiveProfile(input:SandboxInput):string|null{
  if(input.profile_id)return input.profile_id;
  if(input.kind==='tts'||input.kind==='question'&&!input.routing)return null;
  const rule=input.routing?[...input.filters.rules].sort((left,right)=>right.min_amount-left.min_amount).find(item=>input.amount>=item.min_amount&&(!item.command||input.text.startsWith(item.command))&&(!item.tier||input.tier===item.tier)):undefined;
  return rule?.profile_id??input.filters.default_profile_id;
}
export function sandboxLanguageChoice(input:SandboxInput,config:SandboxConfig|null):{language:Exclude<AnalysisLanguage,'auto'>;source:'manual'|'profile'|'sample'|'checkpoint'|'primary'|'fallback';profile_id:string|null}{
  const profile_id=sandboxEffectiveProfile(input);
  if(input.language!=='auto')return {language:input.language,source:'manual',profile_id};
  const language=profile_id?config?.profile_languages?.[profile_id]:null;
  if(language&&['en','pl','de','fr','it','sv','es'].includes(language))return {language,source:config?.profile_language_sources?.[profile_id!]??'profile',profile_id};
  if(config?.primary_language&&input.kind!=='question')return {language:config.primary_language,source:'primary',profile_id};
  const fallback=input.chat.settings.language;
  return {language:['en','pl','de','fr','it','sv','es'].includes(fallback)?fallback as Exclude<AnalysisLanguage,'auto'>:'en',source:'fallback',profile_id};
}
export function sandboxEffectiveLanguage(input:SandboxInput,config:SandboxConfig|null):Exclude<AnalysisLanguage,'auto'>{return sandboxLanguageChoice(input,config).language;}
export function sandboxSpeechLanguage(input:SandboxInput,config:SandboxConfig|null):string{
  const {language,profile_id}=sandboxLanguageChoice(input,config);
  if(input.language!=='auto'||!profile_id||(input.chat.enabled&&input.kind!=='tts'))return language;
  return config?.profile_speech_languages?.[profile_id]??language;
}
export function sandboxVoiceExample(input:SandboxInput,config:SandboxConfig|null):string{
  const language=sandboxEffectiveLanguage(input,config);
  return sandboxSpeechLanguage(input,config)===language?voicePreviewSentences[language]:'';
}
export function normalizedSandbox(input:SandboxInput):SandboxInput{
  return {...input,analysis:reactionReadingSettings(input.analysis),expression:{...input.expression,render_grouping:input.expression.render_grouping??'fluent'},filters:{...input.filters,banned_words:(input.filters.banned_words??[]).map(value=>value.trim()).filter(Boolean),patterns:input.filters.patterns.filter(value=>value.trim())}};
}
export function validSandboxDraft(value:unknown):value is SandboxDraft{
  if(!object(value)||value.version!==1||typeof value.updated_at!=='number'||value.updated_at>Date.now()+60000||Date.now()-value.updated_at>7*86400000||!object(value.input))return false;
  const input=value.input;
  if(object(input.expression)&&input.expression.render_grouping!==undefined&&!['precise','fluent'].includes(String(input.expression.render_grouping)))return false;
  if(object(input.speech)&&object(input.speech.generation)&&'nfe_step' in input.speech.generation)input.speech.generation=restoreGeneration(input.speech.generation);
  if(object(input.chat)&&input.chat.preset_id!==undefined&&(!nullableText(input.chat.preset_id,80)||Boolean(input.chat.preset_id&&input.chat.persona_id)))return false;
  if(object(input.chat)&&input.chat.model_id!==undefined&&(!nullableText(input.chat.model_id,150)||input.chat.model_id===''))return false;
  if(object(input.chat)&&input.chat.character_controls!==undefined){
    const controls=input.chat.character_controls;
    if(!object(controls)||Object.keys(controls).length!==3||!finite(controls.fidelity,0,100,true)||!finite(controls.attitude,-100,100,true)||!finite(controls.energy,-100,100,true))return false;
  }
  if(!['donation','question','tts'].includes(String(input.kind))||typeof input.text!=='string'||input.text.length>1000||typeof input.user!=='string'||input.user.length>80||!finite(input.amount,0,1000000)||typeof input.currency!=='string'||!/^[A-Z]{3}$/.test(input.currency)||typeof input.tier!=='string'||input.tier.length>50||!['auto','en','pl','de','fr','it','sv','es'].includes(String(input.language))||!nullableText(input.profile_id,80)||typeof input.routing!=='boolean')return false;
  if(!validAnalysis(input.analysis)||!object(input.filters)||!textList(input.filters.patterns,30,5000)||!(input.filters.banned_words===undefined||textList(input.filters.banned_words,100,80))||!Array.isArray(input.filters.rules)||input.filters.rules.length>30||!['scrub','reject'].includes(String(input.filters.filter_mode))||!(input.filters.filtering_enabled===undefined||typeof input.filters.filtering_enabled==='boolean')||!(input.filters.special_char_mode===undefined||['allow_all','block_list','allow_list'].includes(String(input.filters.special_char_mode)))||!(input.filters.special_characters===undefined||typeof input.filters.special_characters==='string'&&input.filters.special_characters.length<=256))return false;
  if(!input.filters.rules.every(rule=>object(rule)&&finite(rule.min_amount,0,1000000)&&nullableText(rule.command,100)&&nullableText(rule.tier,50)&&nullableText(rule.profile_id,80)&&(rule.sound_id===undefined||nullableText(rule.sound_id,80))&&(rule.sound_mode===undefined||['default','none','custom'].includes(String(rule.sound_mode)))&&(rule.display_seconds==null||finite(rule.display_seconds,2,120))&&(rule.cooldown_seconds==null||finite(rule.cooldown_seconds,0,60)))||!nullableText(input.filters.default_profile_id,80))return false;
  if(!object(input.actions)||typeof input.actions.enabled!=='boolean'||!Array.isArray(input.actions.actions)||input.actions.actions.length>32||!input.actions.actions.every(action=>object(action)&&typeof action.id==='string'&&action.id.length<=64&&typeof action.name==='string'&&action.name.length<=60&&textList(action.tags,5,35)&&typeof action.prompt==='string'&&action.prompt.length<=1200&&typeof action.enabled==='boolean'&&(action.prompts===undefined||object(action.prompts)&&Object.entries(action.prompts).length<=7&&Object.values(action.prompts).every(prompt=>typeof prompt==='string'&&prompt.length<=1200))&&(action.extra_prompt===undefined||typeof action.extra_prompt==='string'&&action.extra_prompt.length<=600)))return false;
  if(!object(input.chat)||typeof input.chat.enabled!=='boolean'||!object(input.chat.settings)||!validPersonaDonationSettings(input.chat.settings)||typeof input.chat.settings.model_id!=='string'||typeof input.chat.settings.language!=='string'||!finite(input.chat.settings.temperature,0,1.2)||!finite(input.chat.settings.max_tokens,32,512,true)||!nullableText(input.chat.persona_id,80)||!nullableText(input.chat.action_id,64)||typeof input.chat.extra_prompt!=='string'||input.chat.extra_prompt.length>2000||!object(input.review)||!['off','manual','llm'].includes(String(input.review.mode))||!nullableText(input.review.model_id,80)||!object(input.expression)||typeof input.expression.enabled!=='boolean'||typeof input.expression.model_id!=='string'||!['auto','manual'].includes(String(input.expression.model_selection))||!['auto','en','pl','de','fr','it','sv','es'].includes(String(input.expression.donation_language))||!finite(input.expression.max_segments,1,24,true)||!finite(input.expression.timeout_seconds,2,20,true))return false;
  if(input.chat.settings.current_facts!==undefined&&typeof input.chat.settings.current_facts!=='boolean')return false;
  if(input.chat.settings.custom_reply_language!=null&&(typeof input.chat.settings.custom_reply_language!=='string'||input.chat.settings.custom_reply_language.length>64))return false;
  if(!object(input.speech)||!['natural','automatic'].includes(String(input.speech.mode))||!['profile','fast','balanced'].includes(String(input.speech.quality))||!(input.speech.generation===null||validGeneration(input.speech.generation))||!(input.speech.speed===null||finite(input.speech.speed,.5,2)))return false;
  if((input.speech.mood!==undefined&&!isFishMood(input.speech.mood))||(input.speech.mood_intensity!==undefined&&!isFishMoodIntensity(input.speech.mood_intensity)))return false;
  const style=value.appearance;
  if(value.queue!==undefined&&(!object(value.queue)||!(value.queue.cooldown_seconds===null||finite(value.queue.cooldown_seconds,0,60))||!(value.queue.max_pending===null||finite(value.queue.max_pending,1,200,true))))return false;
  return object(style)&&validOverlayBlocks({...overlayBlockDefaults,...style})&&validMotionFields(style)&&typeof style.avatar==='string'&&typeof style.accent==='string'&&/^#[0-9a-f]{6}$/i.test(style.accent)&&['bars','circle','waveform','avatar'].includes(String(style.visualizer))&&['neon','comic','kinetic','matrix','glitch'].includes(String(style.typography))&&['left','center','right'].includes(String(style.align))&&finite(style.width,240,1920,true)&&(style.height===undefined||finite(style.height,240,1080,true))&&finite(style.font_size,12,96,true)&&textList(style.custom_assets,4,1400000)&&(style.custom_assets as string[]).every(asset=>/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/u.test(asset))&&typeof value.mapped_appearance==='boolean'&&finite(value.display_seconds,2,120);
}
export function sandboxProblem(input:SandboxInput,replyTokenLimit=512):string|null{
  if(input.kind!=='tts'&&input.chat.enabled&&input.chat.settings.custom_reply_language!=null){
    if(!validCustomReplyLanguage(input.chat.settings.custom_reply_language))return 'Enter the reply language in Persona & actions using letters, spaces, hyphens or apostrophes.';
    if(!input.chat.model_id&&(input.chat.settings.model_selection!=='manual'||!input.chat.settings.model_id))return 'Choose a downloaded reply model for this language in Persona & actions.';
  }
  if(!input.text.trim())return 'Enter a message to test.';
  if(input.text.length>1000)return 'Keep the test message within 1,000 characters.';
  if(!input.user.trim()||input.user.length>80)return 'Give the test viewer a name of up to 80 characters.';
  if(!Number.isFinite(input.amount)||input.amount<0||input.amount>1000000)return 'Use a donation amount from zero to 1,000,000.';
  if(input.tier.length>50)return 'Keep the viewer tier within 50 characters.';
  if(!/^[A-Z]{3}$/.test(input.currency))return 'Use a three-letter currency, such as GBP, PLN or EUR.';
  if(input.chat.enabled&&(!finite(input.chat.settings.temperature,0,1.2)||!finite(input.chat.settings.max_tokens,32,replyTokenLimit,true)))return `Use a reply temperature from 0 to 1.2 and a reply limit from 32 to ${replyTokenLimit} tokens.`;
  if(input.filters.patterns.filter(value=>value.trim()).length>30)return 'Keep at most 30 regex filter patterns.';
  const words=(input.filters.banned_words??[]).filter(value=>value.trim());
  if(words.length>100||words.some(value=>value.trim().length>80))return 'Use at most 100 banned words or phrases, each up to 80 characters.';
  if((input.filters.special_characters??'').length>256)return 'Keep the special-character list within 256 characters.';
  if(!Number.isInteger(input.expression.max_segments)||input.expression.max_segments<1||input.expression.max_segments>24||!Number.isInteger(input.expression.timeout_seconds)||input.expression.timeout_seconds<2||input.expression.timeout_seconds>20)return 'Use 1–24 phrase groups and a style-analysis time limit from 2 to 20 seconds.';
  if(input.expression.render_grouping!==undefined&&!['precise','fluent'].includes(input.expression.render_grouping))return 'Choose separate or fluent automatic phrasing.';
  if(input.speech.speed!==null&&(!Number.isFinite(input.speech.speed)||input.speech.speed<.5||input.speech.speed>2))return 'Use a speech speed from 0.5 to 2, or keep the saved profile speed.';
  if(input.speech.generation!==null&&!validGeneration(input.speech.generation))return 'Review the native speech settings before testing.';
  return null;
}
