import type { OverlayBlockAppearance } from './overlay-blocks';

const configuredOrigin = process.env.NEXT_PUBLIC_HEART_URL;
export const API = configuredOrigin ?? 'http://127.0.0.1:8765';
const desktopAliases = new Set(['https://mymio.local', 'http://mymio.localhost:8765']);

// Keep API stable for existing browser draft keys and prerendered pages.
export function heartOrigin(origin = typeof window === 'undefined' ? '' : window.location.origin) {
  return configuredOrigin ?? (desktopAliases.has(origin) ? origin : API);
}
export type ModelProfile = {
  parameter_count: number | null; parameter_label: string | null;
  parameter_source: 'config'|'tensor-header'|'model-card'|'architecture'|null;
  precision: string | null; training_step: number | null;
  speed_tier: 'lighter'|'standard'|'heavier'|'unknown';
  use_case: string | null; quality_notes: string | null; speed_notes: string | null;
  benchmarked: boolean; source_url: string | null;
};
export type Checkpoint = { id: string; name: string; languages: string[]; language_codes?: string[]; license: string; status: string; source_url: string | null; model: string; is_adapter?:boolean; base_checkpoint_id?:string|null; installation_space?:{remaining_bytes:number;free_bytes:number}; evaluation_sentence?:string|null; evaluation_language?:string|null; repo?: string | null; filename?: string | null; vocab_filename?: string | null; revision?: string | null; size_bytes?: number | null; availability?: 'ready'|'downloadable'|'unverified'|'unavailable'|'gated'|'unsupported'; downloadable?: boolean; reason?: string | null; requirements?: { architecture?: string; vocabulary?: string | null; vocoder?: string; config?: string }; model_profile?: ModelProfile | null };
export type VoiceEmotion = 'neutral'|'happy'|'sad'|'angry'|'excited'|'calm'|'tender';
export type SpeechType = 'normal'|'whisper'|'shout'|'narration'|'conversation'|'chant';
export type VoiceSample = { reference_id:string; emotion:VoiceEmotion; speech_type:SpeechType; label?:string; language_id?:string|null };
export type SpeechTraitLanguage = 'en'|'pl'|'de'|'fr'|'it'|'sv'|'es';
export type SpeechTraitKind = 'articulation'|'phonological'|'fluency'|'stuttering'|'cluttering'|'voice_quality'|'dysarthria'|'apraxia'|'lisping'|'rhotacism'|'lambdacism';
export type SpeechTraitRule = {kind:SpeechTraitKind;language:SpeechTraitLanguage;strength:number;amount?:number|null;event?:'repeat'|'pause'|null;find?:string|null;replacement?:string|null;reference_id?:string|null};
export type SpeechTraits = {version:1;rules:SpeechTraitRule[]};
export type GenerationOptions = {
  num_step:number;seed:number;denoise:boolean;guidance_scale:number;t_shift:number;
  position_temperature:number;class_temperature:number;layer_penalty_factor:number;
  preprocess_prompt:boolean;postprocess_output:boolean;pad_duration:number;fade_duration:number;
  audio_chunk_duration:number;audio_chunk_threshold:number;normalize_text:boolean;
  language_id?:string|null;instruct?:string|null;duration?:number|null;
  experimental_preset?:'cpu10'|null;
};
export type Reference = { preserve_performance?:boolean; package_import?:{version:number;transaction_id:string}; speaker_check?:{status:'single_speaker'|'uncertain'|'multiple_speakers'|'unavailable';can_compare?:boolean;speech_activity?:{status:'speech'|'no_speech'|'uncertain'}}; listening_confirmed?:boolean; id: string; name: string; transcript: string; duration: number; url: string; emotion?:VoiceEmotion; speech_type?:SpeechType; request_id?:string; language_id?:string|null; normalization?:{channel_selection?:{method:string;channel:number|null};changed:boolean;audition_gain_db?:number;max_makeup_db:number;true_peak_after_dbfs:number|null;original_preserved:true;stage:'clip-ingestion'}; original_audio_url?:string };
export type Profile = { speaker_confirmations?:string[];pending_speaker_references?:string[]; id: string; name: string; reference_id: string; checkpoint_id: string; speed: number; samples?:VoiceSample[]; generation?:GenerationOptions|null; speech_traits?:SpeechTraits|null; request_id?:string; import_completion?:import('./voice-completion').ImportedProfileCompletion };
export type Job = { id: string; kind: string; status: string; progress: number | null; message: string; eta_seconds: number | null; result: Record<string, unknown> | null; request_id?:string; source_url?:string; architecture?:string|null };
export type SpeechBackend = 'pytorch'|'vulkan'|'openvino';
export type Health = { status: string; engine_available: boolean; omnivoice_available?: boolean; fish_drama3_available?: boolean; device: string; training_available: boolean; training_message?: string|null; message?: string; version?: string; ffmpeg_available?: boolean; speech_backend_requested?:SpeechBackend };
export type WordTiming = { word: string; start: number; end: number };
import type { OverlayMotionFields } from './overlay-options';
export type OverlaySoundtrack = {intro_mode?:'inherit'|'custom'|'off';intro_id?:string|null;intro_volume?:number|null;background_id?:string|null;background_volume?:number;loop_background?:boolean;duck_background?:boolean};
export type Appearance = {soundtrack?:OverlaySoundtrack|null} & OverlayBlockAppearance & OverlayMotionFields & { avatar: string; visualizer: string; typography: string; accent: string; width: number; height?: number; align: 'left'|'center'|'right'; font_size: number; custom_assets: string[]; position_x?: number; position_y?: number; background_color?: string; background_opacity?: number; background_style?: 'solid'|'gradient'|'grid'|'dots'; background_asset?: string|null; background_fit?: 'cover'|'contain'; background_image_opacity?: number; border_style?: 'none'|'solid'|'glow'|'double'; border_radius?: number; font_family?: 'sans'|'serif'|'mono'; motion?: 'system'|'reduced'|'full'; enter_ms?: number; exit_ms?: number };
export type AppearancePreset = { id: string; name: string; appearance: Appearance };
export type Block = { id: string; text: string; start: number; end: number; words?: WordTiming[]; cache_hit?:boolean; cue_audio_url?:string };
export type Synthesis = { backend_requested?:string; backend_used?:string; backend_fallback_reason?:string|null; render_timings?:{load_seconds:number;preparation_seconds:number;inference_seconds:number;alignment_seconds:number;total_seconds:number}; id: string; audio_url: string; duration: number; sample_rate: number; words?: WordTiming[]; word_timing?: 'audio'|'approximate'; word_timing_warning?: string; speech_traits?:{applied:string[];skipped:string[];rewritten:boolean} };
export type Timeline = Synthesis & { blocks: Block[]; srt_url: string; vtt_url: string; cue_cache?:{enabled:boolean;hits:number;misses:number;total:number;forced:boolean} };
export type AlertSound = {id:string;name:string;duration:number;audio_url:string;volume?:number};
export type Rule = { min_amount: number; command: string | null; tier: string | null; profile_id: string|null; appearance_id?: string|null; sound_id?:string|null; sound_mode?:'default'|'none'|'custom'; display_seconds?:number|null; cooldown_seconds?:number|null };
export type LiveSettings = { filtering_enabled?: boolean; patterns: string[]; banned_words?: string[]; filter_mode: 'scrub' | 'reject'; special_char_mode?: 'allow_all'|'block_list'|'allow_list'; special_characters?: string; rules: Rule[]; default_profile_id: string | null; appearances?: AppearancePreset[]; default_appearance_id?: string|null; alert_sound_id?:string|null };
export type ModerationPreview = { text: string; changed: boolean; blocked: boolean; message: string | null };
export type Donation = { id: string; user: string; amount: number; text: string; profile_id: string | null; created_at: string; currency?: string; is_test?: boolean; source?: string; provider_event_id?: string|null; appearance_id?: string|null; appearance?: Appearance|null; alert_sound?:AlertSound|null; background_sound?:(AlertSound & {loop?:boolean;duck?:boolean})|null; kind?: 'donation'|'reply'; status?: string; display_seconds?: number; cooldown_seconds?: number; delivered_at?: string; expires_at?: string; next_at?: string;
  original_text?:string; spoken_text?:string; emotes?:import('./emotes').SevenTvEmote[];
  analysis?:{version:number;pending?:boolean;changed:boolean;warnings:string[];change_count:number;emote_count:number;repair?:{requested?:boolean;available?:boolean;applied?:boolean;model_id?:string|null;reason?:string|null}|null};
};
export type StreamGoal = { id: string; name: string; currency: string; target_amount: number; current_amount: number; created_at: string; active: boolean; include_test: boolean };
export type StreamGoalInput = Pick<StreamGoal, 'name'|'currency'|'target_amount'> & Partial<Pick<StreamGoal, 'active'|'include_test'>>;
export type StreamGoalPatch = Partial<StreamGoalInput>;
export type DonationTotal = { currency: string; amount: number; count: number };
export type StreamerDashboard = { period: 'retained_history'; include_test: boolean; donation_count: number; totals: DonationTotal[]; today_totals: DonationTotal[]; today_timezone: 'UTC'; today_date: string; recent: Donation[]; goals: StreamGoal[] };
const fieldNames:Record<string,string>={text:'Text',name:'Name',epochs:'Training epochs',checkpoint_id:'Speech model',reference_id:'Reference recording',profile_id:'Voice profile',transcript:'Exact transcript',amount:'Amount',target_amount:'Goal amount'};
function responseProblem(detail:unknown):string|null{
  if(typeof detail==='string')return detail.trim()||null;
  if(Array.isArray(detail)){
    const issues=detail.flatMap(item=>{
      if(!item||typeof item!=='object'||typeof item.msg!=='string')return [];
      const field=Array.isArray(item.loc)?item.loc.filter((part:unknown)=>typeof part==='string'&&!['body','query','path'].includes(part)).at(-1):null;
      const label=typeof field==='string'?(fieldNames[field]??field.replaceAll('_',' ')):'';
      return [`${label?`${label}: `:''}${item.msg.replace(/^Value error, /,'')}`];
    });
    return [...new Set(issues)].join(' ')||null;
  }
  if(detail&&typeof detail==='object'){
    const value=detail as {message?:unknown;reasons?:unknown};
    const parts=[value.message,...(Array.isArray(value.reasons)?value.reasons:[])].filter((part):part is string=>typeof part==='string'&&Boolean(part.trim()));
    return [...new Set(parts)].join(' ')||null;
  }
  return null;
}
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    const headers=new Headers(init?.headers);
    if(init?.body!=null&&!(init.body instanceof FormData)&&!headers.has('Content-Type'))headers.set('Content-Type','application/json');
    response = await fetch(`${heartOrigin()}${path}`, { ...init, headers });
  } catch (error) {
    if (init?.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error;
    throw new Error('Mymio Heart is unreachable. Start Mymio from the desktop launcher and try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const detail = responseProblem(data?.detail) ?? responseProblem(data?.message);
    const code=typeof data?.detail?.code==='string'?data.detail.code:undefined;
    throw Object.assign(new Error(detail || `Mymio could not complete this request (${response.status}). Please try again.`),{status:response.status,...(code?{code}:{})});
  }
  try{return await response.json();}
  catch(error){
    if(init?.signal?.aborted||(error instanceof DOMException&&error.name==='AbortError'))throw error;
    const explanation='Heart returned an incomplete response. Check saved data before trying this action again.';
    // Keep native error identity so save forms can distinguish an uncertain
    // committed response from a definite rejection and require reconciliation.
    if(error instanceof Error){error.message=explanation;throw error;}
    throw new SyntaxError(explanation);
  }
}
export function mediaUrl(path: string) { return path.startsWith('/') ? `${heartOrigin()}${path}` : path; }
export function websocket(path: string) { return `${heartOrigin().replace(/^http/, 'ws')}${path}`; }
export function saveFile(name: string, content: string, type = 'text/plain') { const url = URL.createObjectURL(new Blob([content], { type })); const a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
