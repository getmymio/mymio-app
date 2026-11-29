import {API,type GenerationOptions,type Profile,type SpeechTraits} from './api';
import {sameReviewGeneration,type ReviewContext,type ReviewPreview,type ReviewSession} from './audio-generation-review';
import {validGeneration} from '../components/omnivoice-controls';
import type {DeliveryPlan,DeliverySegment} from './speech-expression';

export const reviewPreviewKey=`mymio:review-preview:v1:${API}`;
export function savedReviewPreview():ReviewPreview|null{
  try{
    const raw=sessionStorage.getItem(reviewPreviewKey);
    if(!raw||raw.length>20000)return null;
    const value=JSON.parse(raw);
    return value&&typeof value.id==='string'&&typeof value.text==='string'&&
      typeof value.audio_url==='string'&&/^\/api\/audio\/[a-zA-Z0-9_-]+\.wav$/.test(value.audio_url)&&
      Number.isFinite(value.duration)?value:null;
  }catch{return null;}
}
const sourceKey=`mymio:review-source:v1:${API}`;
const trialKey=`mymio:review-audition:v1:${API}`;
type Phrase=Pick<DeliverySegment,'text'|'reference_id'|'emotion'|'speech_type'|'speed'|'intonation'|'pause_after_ms'>;
type Delivery={profileId:string;referenceId:string;checkpointId:string;speed:number;phrases:Phrase[];traits?:SpeechTraits};
type Settings={generation:GenerationOptions;speed?:number};
export type ReviewAudition={reviewId:string;revision?:number;profileId:string;text:string;language?:string;settings:Settings;delivery?:Delivery;result?:ReviewPreview};

export function keepReviewSource(preview:ReviewPreview,plan:DeliveryPlan|null){
  let delivery:Delivery|undefined;
  if(plan?.profile_id&&plan.profile_id===preview.profile_id&&plan.reference_id&&plan.checkpoint_id&&plan.speed&&plan.render_segments?.length&&
    plan.render_segments.every(s=>s.reference_id)&&plan.render_segments.map(s=>s.text).join('')===preview.text){
    delivery={profileId:plan.profile_id,referenceId:plan.reference_id,checkpointId:plan.checkpoint_id,speed:plan.speed,traits:plan.speech_traits,
      phrases:plan.render_segments.map(({text,reference_id,emotion,speech_type,speed,intonation,pause_after_ms})=>({text,reference_id,emotion,speech_type,speed,intonation,pause_after_ms}))};
  }
  sessionStorage.setItem(sourceKey,JSON.stringify({id:preview.id,text:preview.text,delivery}));
  sessionStorage.setItem(reviewPreviewKey,JSON.stringify(preview));
}

export function stageReviewAudition(settings:Settings,context:ReviewContext,reviewId:string,revision?:number,sourceId?:string){
  if(!context.profile_id||!context.expected_text?.trim()||!validGeneration(settings.generation))
    throw new Error('Choose a saved voice and enter the words spoken in the original recording to prepare a private test.');
  const trial:ReviewAudition={reviewId,revision,profileId:context.profile_id,text:context.expected_text,language:context.language,settings};
  const sourceRaw=sessionStorage.getItem(sourceKey);
  if(sourceId&&sourceRaw){
    const source=JSON.parse(sourceRaw);
    if(source.id===sourceId&&source.text===trial.text&&source.delivery?.profileId===trial.profileId)trial.delivery=source.delivery;
  }
  sessionStorage.setItem(trialKey,JSON.stringify(trial));
}

export function readReviewAudition():ReviewAudition|null{
  const raw=sessionStorage.getItem(trialKey);
  if(!raw||raw.length>100000)return null;
  const trial:ReviewAudition=JSON.parse(raw);
  return trial&&typeof trial.reviewId==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(trial.reviewId)&&
    typeof trial.profileId==='string'&&typeof trial.text==='string'&&trial.text.trim()&&trial.text.length<=5000&&
    validGeneration(trial.settings?.generation)?trial:null;
}

export function currentReviewProposal(trial:ReviewAudition,session:ReviewSession){
  const proposal=session.recommendation;
  if(!proposal||session.id!==trial.reviewId||proposal.stale||
    (trial.revision!==undefined&&session.revision!==trial.revision)||
    (proposal.based_on_revision!=null&&proposal.based_on_revision!==session.revision)||
    session.context.expected_text!==trial.text||(session.context.profile_id&&session.context.profile_id!==trial.profileId))return false;
  return sameReviewGeneration(trial.settings.generation,proposal.generation,trial.language)&&
    (trial.settings.speed===undefined||trial.settings.speed===proposal.speed);
}

export function auditionRequest(trial:ReviewAudition,profile:Profile){
  const {delivery}=trial;
  const speed=trial.settings.speed??delivery?.speed??profile.speed;
  const generation={...trial.settings.generation};
  if(!generation.language_id&&trial.language)generation.language_id=trial.language;
  return {profile_id:profile.id,text:trial.text,reference_id:delivery?.referenceId??profile.reference_id,
    checkpoint_id:delivery?.checkpointId??profile.checkpoint_id,speed,generation,align_words:false,
    speech_traits:delivery?.traits??profile.speech_traits??{version:1,rules:[]},
    ...(delivery?{segments:delivery.phrases.map(phrase=>({...phrase,
      speed:Math.max(.5,Math.min(2,(phrase.speed??delivery.speed)*speed/delivery.speed))}))}:{})};
}

export function keepReviewAudition(trial:ReviewAudition,result:ReviewPreview){
  sessionStorage.setItem(trialKey,JSON.stringify({...trial,result}));
  sessionStorage.setItem(reviewPreviewKey,JSON.stringify(result));
}
