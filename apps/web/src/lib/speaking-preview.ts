import type {DeliveryPlan} from './speech-expression';
import {readDeliveryDraft,type DeliveryDraft} from './expressive-speech';
import {API} from './api';

const key='mymio:private-speaking-preview:v1';
const draftKey=`mymio:private-style-draft:v1:${API}`;
export function keepReplyPreview(plan:DeliveryPlan){
  const text=plan.segments.map(section=>section.text).join('');
  if(!text.trim()||text.length>5000)throw new Error('This reply is too long for a private speech preview. Copy a shorter part into Speaking styles in Settings.');
  const draft:DeliveryDraft={mode:'manual',language:['en','pl','de','fr','it','sv','es'].includes(plan.language)?plan.language as DeliveryDraft['language']:'auto',
    text,prepared:true,segments:plan.segments.map(section=>({text:section.text,emotion:section.emotion,speech_type:section.speech_type,pace:section.pace??'normal',...(section.intonation!==undefined?{intonation:section.intonation}:{}),...(section.pause_after_ms!==undefined?{pause_after_ms:section.pause_after_ms}:{})})),
    analysis:{source:plan.source,reason:plan.reason,model_id:plan.model_id,...(plan.planner_version!==undefined?{planner_version:plan.planner_version}:{})}};
  if(!readDeliveryDraft(draft))throw new Error('This reply has an unavailable delivery plan. Copy the text into the private preview instead.');
  sessionStorage.setItem(key,JSON.stringify({version:1,created_at:Date.now(),draft}));
}
export function takeReplyPreview():DeliveryDraft|null{
  const raw=sessionStorage.getItem(key);
  if(!raw)return null;
  sessionStorage.removeItem(key);
  if(raw.length>20000)return null;
  const value=JSON.parse(raw);
  if(value.version!==1||typeof value.created_at!=='number'||!Number.isFinite(value.created_at)||Date.now()-value.created_at>3600000||value.created_at>Date.now()+60000)return null;
  const draft=readDeliveryDraft(value.draft);
  return draft&&draft.text.length<=5000?draft:null;
}

export function keepStylePreview(text:string,profileId:string,draft:DeliveryDraft){
  if(text.length>5000||!readDeliveryDraft(draft))throw new Error('This private preview cannot be kept as a browser draft.');
  const raw=JSON.stringify({version:1,updated_at:Date.now(),text,profileId,draft});
  if(raw.length>30000)throw new Error('This private preview is too large for a browser draft.');
  sessionStorage.setItem(draftKey,raw);
}
export function restoreStylePreview():{text:string;profileId:string;draft:DeliveryDraft}|null{
  const raw=sessionStorage.getItem(draftKey);
  if(!raw)return null;
  if(raw.length>30000)return null;
  const value=JSON.parse(raw),draft=readDeliveryDraft(value.draft);
  if(value.version!==1||typeof value.text!=='string'||value.text.length>5000||typeof value.profileId!=='string'||!/^([a-zA-Z0-9_-]{1,80})?$/.test(value.profileId)||!draft||typeof value.updated_at!=='number'||!Number.isFinite(value.updated_at)||Date.now()-value.updated_at>7*86400000||value.updated_at>Date.now()+60000)return null;
  return {text:value.text,profileId:value.profileId,draft};
}
