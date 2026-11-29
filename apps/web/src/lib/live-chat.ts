import type {ChatActionMatch} from './chat-actions';
import type {DeliveryPlan} from './speech-expression';
import type {PersonaCharacterSettings} from '@/components/persona-character-controls';
import type {SavedSpeakingGuide} from './persona-questionnaire';
export type ChatLanguage={id:string;name:string};
export type PersonaQuestion={id:string;text:string;hint:string};
export type Persona={id:string;name:string;language:string;answers:Record<string,string>;answer_languages?:Record<string,string>;character_controls?:PersonaCharacterSettings;speaking_guide?:SavedSpeakingGuide;created_at:string;updated_at:string;personalization:'prompt';is_ai:true};
export type ChatModelSelection='recommended'|'per_language'|'manual';
export type PersonaDonationMode='impersonator'|'commentator'|'answerer';
export type PersonaDonationFallback='read'|'impersonator'|'commentator';
export type PersonaDonationRoute=PersonaDonationFallback|'answerer'|'action';
export type PersonaDonationSettings={donation_mode?:PersonaDonationMode|null;donation_fallback?:PersonaDonationFallback};
export type ChatSettings=PersonaDonationSettings & {enabled:boolean;model_id:string;persona_id:string|null;language:string;custom_reply_language?:string|null;temperature:number;max_tokens:number;model_selection?:ChatModelSelection;model_by_language?:Record<string,string|null>;reply_mode?:'fast'|'quality';fallback_model_id?:string|null;content_mode?:'standard'|'open';current_facts?:boolean};
export type ChatModel={id:string;name:string;parameters:string;quantization:string;size_bytes:number;license:string;languages:string[];language_codes?:string[];language_focus?:'specialist'|'multilingual';chat_format?:string;source_url:string;status:'ready'|'available';speed_hint:string;recommended:boolean;recommended_for?:string[];persona_preferred?:boolean;persona_preferred_for?:string[];persona_fast_for?:string[];experimental?:boolean;verification?:string;user_import?:boolean;content_style?:'reduced-refusal';content_notes?:string;updated_at?:string;downloadable?:boolean;source_kind?:'file'|'huggingface';audio_settings_adviser?:boolean;automatic_selection_allowed?:boolean;task_scope?:string};
export type ModelResolution={language:string;requested_model_id:string|null;selected_model_id:string|null;fallback_used:boolean;reason:string|null};

/** The audio-review adviser is reserved for explicitly requested settings advice. */
export function isGeneralChatModel(model:{audio_settings_adviser?:boolean;automatic_selection_allowed?:boolean;task_scope?:string}):boolean{
  return !model.audio_settings_adviser&&model.automatic_selection_allowed!==false&&model.task_scope!=='audio-review';
}
export type ReplyNewsProvider='bing_news'|'google_news'|'youtube'|'x'|'wikipedia';
export type ChannelFactMatch={id:string;title:string};
export type ChatRuntime={persona_speaking_guide_available?:boolean;model_selection?:ChatSettings['model_selection'];custom_reply_language?:string|null;runtime_available:boolean;runtime_version:string|null;installation_available:boolean;runtime_download_bytes?:number|null;message:string|null;busy:boolean;available?:boolean;personalization:'prompt';weight_finetuning_available:boolean;weight_finetuning_reason:string;model_resolution?:ModelResolution;language_status?:Record<string,unknown>;current_facts_available?:boolean;private_current_facts_override_available?:boolean;current_facts_provider?:ReplyNewsProvider;live_current_facts_provider?:ReplyNewsProvider;live_current_facts_fallbacks?:ReplyNewsProvider[];current_facts_public_references?:boolean;current_facts_video_search?:boolean;current_facts_wikipedia?:boolean;reply_token_limit?:number};
export type ReplyFacts={
  status:'off'|'not_requested'|'skipped'|'unavailable'|'matched'|'no_sources';
  kind?:'background';
  checked_at?:string|null;
  provider?:ReplyNewsProvider|null;
  attempted_providers?:ReplyNewsProvider[];
  lookup_ms?:number;
  answer_method?:'persona_grounded'|'persona_reaction'|'source_selection'|'headline_digest'|'no_evidence';
  analysis_model_id?:string;
  sources_used?:number[];
  sources:{title:string;url:string;publisher?:string;published_at?:string|null;provider?:ReplyNewsProvider|null;excerpt?:string|null}[];
};
export type ChatReply={context_used?:{stream:boolean;viewer_memory:boolean;recent_messages:number;viewer_label:string|null};id:string;text:string;is_ai:true;private_test?:boolean;language:string;custom_reply_language?:string|null;persona_id:string;model_id:string;moderation:{decision:'allow'|'hold'|'block'|'unreviewed';reason:string|null;available:boolean};content_mode?:'standard'|'open';queue_item?:{id:string;status:string;review_reason?:string|null};model_resolution?:ModelResolution;timings?:{load_seconds?:number;generation_seconds?:number;decode_seconds?:number;review_seconds?:number;expression_seconds?:number;total_seconds?:number;inference_seconds?:number};usage?:{prompt_tokens:number;completion_tokens:number;total_tokens:number};reused_model?:boolean;action?:ChatActionMatch|null;delivery_plan?:DeliveryPlan;finish_reason?:'stop'|'length'|null;completion_warning?:string|null;current_facts?:ReplyFacts;channel_knowledge?:ChannelFactMatch[];channel_answer_fallback?:boolean;reply_origin?:'news'};

/** Older explicit choices remain manual/full; only server-created settings choose new defaults. */
export function normalizeChatSettings(settings:ChatSettings):ChatSettings{
  return {...settings,model_selection:settings.model_selection??'manual',model_by_language:{...(settings.model_by_language??{})},reply_mode:settings.reply_mode??'quality',fallback_model_id:settings.fallback_model_id??null,content_mode:settings.content_mode??'standard'};
}

export const personaDonationLabels:Record<PersonaDonationRoute,string>={
  impersonator:'Impersonator',
  commentator:'Commentator',
  answerer:'Answerer',
  read:'Standard reading',
  action:'Tagged action',
};

export function validPersonaDonationSettings(settings:Record<string,unknown>):boolean{
  const {donation_mode,donation_fallback}=settings;
  return (donation_mode===undefined||donation_mode===null||donation_mode==='impersonator'||donation_mode==='commentator'||donation_mode==='answerer')&&
    (donation_fallback===undefined||donation_fallback==='read'||donation_fallback==='impersonator'||donation_fallback==='commentator');
}
export function chatModelSupports(model:ChatModel|undefined,language:string,languages:ChatLanguage[]):boolean{
  if(!model||!isGeneralChatModel(model))return false;const code=language.toLowerCase();
  if(model.language_codes)return model.language_codes.some(value=>value.toLowerCase()===code);
  const name=languages.find(item=>item.id.toLowerCase()===code)?.name.toLowerCase();
  return model.languages.some(value=>value.toLowerCase()===code||value.toLowerCase()===name);
}
export function chatPersonaPriority(model:ChatModel,language:string):number{
  return model.persona_preferred_for?.includes(language)?2:model.persona_preferred?1:0;
}

export const validCustomReplyLanguage=(value:string)=>value.trim().length<=64&&/^\p{L}[\p{L}\p{M} '\u2019-]*$/u.test(value.trim());

export function chatFastPriority(model:ChatModel,language:string):number{
  return model.persona_fast_for?.includes(language)?2:model.recommended_for?.includes(language)?1:0;
}

export function chatRequestedModel(settings:ChatSettings,models:ChatModel[]=[],languages:ChatLanguage[]=[]):string|null{
  if(settings.model_selection==='recommended'){
    const compatible=models.filter(model=>chatModelSupports(model,settings.language,languages));
    if(settings.reply_mode!=='fast'){
      const preferred=compatible.find(model=>chatPersonaPriority(model,settings.language)===2)??compatible.find(model=>model.persona_preferred);
      if(preferred)return preferred.id;
    }
    const lightweight=compatible.find(model=>chatFastPriority(model,settings.language)===2)??compatible.find(model=>chatFastPriority(model,settings.language)===1);
    if(lightweight)return lightweight.id;
  }
  return settings.model_selection==='per_language'||settings.model_selection==='recommended'?
    settings.model_by_language?.[settings.language]??null:settings.model_id;
}
