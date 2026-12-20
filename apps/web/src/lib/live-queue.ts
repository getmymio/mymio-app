import type { Donation } from './api';
export type QueueSettings={paused:boolean;display_seconds:number;cooldown_seconds:number;review_mode:'llm'|'manual'|'off';review_model_id?:string|null;max_pending:number;prepare_next?:boolean;caption_timing?:'precise'|'fast';audio_retention_days?:0|1|7|30;generation_paused?:boolean;generate_while_paused?:boolean};
export type QueueGeneration={active_id:string|null;ready_ids:string[];waiting_count:number;waiting_ids?:string[];deferred_ids?:string[];buffer_full?:boolean};
export type AlertStatus='reviewing'|'held'|'queued'|'delivering'|'rejected'|'delivered'|'failed';
export type QueueAlert=Omit<Donation,'kind'>&{kind:'donation'|'reply'|'avatar_interaction';status:AlertStatus;review_reason:string|null;reviewed_by:'llm'|'human'|null;display_seconds:number;cooldown_seconds:number;audio_status?:'ready'|'visual_only'|'failed';delivery_phase?:'preparing'|'waiting_scene'|'displaying'|'cooldown'|'finished'|'skipped';_received_text?:string;_analysis_pending?:boolean};
export type AlertQueue={scene?:{paused:boolean;message:string|null};settings:QueueSettings;active:QueueAlert|null;items:QueueAlert[];counts:Record<AlertStatus,number>;classifier:{available:boolean;message:string|null;model_id?:string|null;language?:string}};
type Preparation={delivery_phase?:QueueAlert['delivery_phase'];preparation_started_at?:string};
export type QueueSummary=Pick<AlertQueue,'counts'|'scene'>&{settings:Pick<QueueSettings,'paused'>;active:(Pick<QueueAlert,'audio_status'>&Preparation)|null;message?:string|null;voice_failure_count?:number};
export type SourcePlayback = {state:'unconfirmed'|'blocked'|'playing'|'ended'|'failed';muted?:boolean;at?:string;reason?:'expired'|'stalled'|'media_error'|'interrupted';intro_skipped?:boolean};
export type LiveAudioTiming={
  preparation_seconds:number; render_service_seconds:number; audio_seconds:number; prepared_ahead?:boolean;
  queue_wait_seconds?:number; slot_preparation_seconds?:number; engine_admission_seconds?:number;
  backend_requested?:string; backend_used?:string; backend_variant?:string; backend_fallback_reason?:string;
  num_step?:number; native_passages?:number; word_timing?:string; word_alignment_requested?:boolean;
  render_timings?:{load_seconds?:number; preparation_seconds?:number; inference_seconds?:number; alignment_seconds?:number; total_seconds:number}
};
export type OperatorAlert=Pick<QueueAlert,'id'|'kind'|'user'|'text'|'original_text'|'spoken_text'|'analysis'|'status'|'audio_status'|'review_reason'|'reviewed_by'|'_received_text'|'_analysis_pending'>&Partial<Pick<Donation,'is_test'|'amount'|'currency'|'created_at'>>&Preparation&{playback?:SourcePlayback;audio_error?:string;audio_timing?:LiveAudioTiming};
export type OperatorQueue=Omit<AlertQueue,'active'|'items'|'classifier'>&{active:OperatorAlert|null;items:OperatorAlert[];message?:string|null;classifier:AlertQueue['classifier']|null;generation?:QueueGeneration;muted?:boolean};

export function elapsedPreparation(active:Preparation|null|undefined){
  if(active?.delivery_phase!=='preparing'||!active.preparation_started_at)return null;
  const seconds=Math.floor((Date.now()-Date.parse(active.preparation_started_at))/1000);
  if(!Number.isFinite(seconds)||seconds<3)return null;
  return seconds>=60?`${Math.floor(seconds/60)}m ${seconds%60}s elapsed`:`${seconds}s elapsed`;
}
