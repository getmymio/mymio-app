import type {SpeechBackend} from './api';

export type SpeechBackendWorker={running:boolean;loaded:boolean;pid?:number|null;requests_completed:number};
type StartupMemory={available_memory_bytes?:number|null;recommended_start_memory_bytes?:number|null};
export type VulkanRuntimeStatus=StartupMemory&{installed:boolean;available:boolean;supported_platform:boolean;hardware_available:boolean|null;state:string;message:string;provisioning?:boolean;version?:string;source_url?:string;worker?:SpeechBackendWorker;requested_device?:number|null;effective_device?:number|null;devices?:{index:number;description:string;type?:string}[]};
export type OpenVinoVariant={variant_id:string;model_id:string;profile_name?:string;languages:string[];calibration_language:string;source_trial_id:string;prepared_at?:string|number;state:'ready'|'invalid';reason?:string|null;source_commit?:string;ir_bytes?:number;human_listening_required?:boolean};
export type OpenVinoCandidate={trial_id:string;profile_name:string;language:string;created_at?:string|number;state:string;prepared_variant_id:string|null};
export type OpenVinoRuntimeStatus=StartupMemory&{prepared:boolean;available:boolean;selected_variant_id:string|null;variants:OpenVinoVariant[];candidates:OpenVinoCandidate[];message:string;provisioning?:boolean;state?:string;source_url?:string;worker?:SpeechBackendWorker};
export type SpeechBackendStatus=VulkanRuntimeStatus&{requested:SpeechBackend;runtimes?:{vulkan?:VulkanRuntimeStatus;openvino?:OpenVinoRuntimeStatus}};

const record=(value:unknown):value is Record<string,unknown>=>Boolean(value&&typeof value==='object'&&!Array.isArray(value));
const worker=(value:unknown)=>value===undefined||record(value)&&typeof value.running==='boolean'&&typeof value.loaded==='boolean'&&Number.isFinite(value.requests_completed)&&Number(value.requests_completed)>=0;
const identifier=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,80}$/u.test(value);
export const memoryBytes=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
export const memoryGiB=(bytes:number)=>`${Number((bytes/(1024**3)).toFixed(1))} GiB`;
function validVulkan(value:unknown):value is VulkanRuntimeStatus{
  return record(value)&&typeof value.installed==='boolean'&&typeof value.available==='boolean'&&typeof value.supported_platform==='boolean'&&typeof value.message==='string'&&worker(value.worker);
}
export function validOpenVinoRuntime(value:unknown):value is OpenVinoRuntimeStatus{
  if(!record(value)||typeof value.prepared!=='boolean'||typeof value.available!=='boolean'||typeof value.message!=='string'||!(value.selected_variant_id===null||identifier(value.selected_variant_id))||!Array.isArray(value.variants)||!Array.isArray(value.candidates)||!worker(value.worker))return false;
  return value.variants.every(row=>record(row)&&identifier(row.variant_id)&&identifier(row.model_id)&&(row.profile_name===undefined||typeof row.profile_name==='string')&&(row.reason==null||typeof row.reason==='string')&&typeof row.calibration_language==='string'&&identifier(row.source_trial_id)&&Array.isArray(row.languages)&&row.languages.every(code=>typeof code==='string')&&['ready','invalid'].includes(String(row.state)))
    &&value.candidates.every(row=>record(row)&&identifier(row.trial_id)&&typeof row.profile_name==='string'&&typeof row.language==='string'&&typeof row.state==='string'&&(row.prepared_variant_id===null||identifier(row.prepared_variant_id)));
}
export function checkedSpeechBackendStatus(value:unknown):SpeechBackendStatus{
  if(!validVulkan(value)||!['pytorch','vulkan','openvino'].includes(String((value as SpeechBackendStatus).requested)))throw Error('Heart returned incomplete speech-runtime status. Check the runtime again.');
  const data=value as SpeechBackendStatus;
  if(data.runtimes&&(!record(data.runtimes)||data.runtimes.vulkan&&!validVulkan(data.runtimes.vulkan)||data.runtimes.openvino&&!validOpenVinoRuntime(data.runtimes.openvino)))throw Error('Heart returned incomplete optional-backend readiness. Check the runtime again.');
  return data;
}
export const vulkanRuntime=(value:SpeechBackendStatus):VulkanRuntimeStatus=>value.runtimes?.vulkan??value;
export const openvinoRuntime=(value:SpeechBackendStatus):OpenVinoRuntimeStatus=>value.runtimes?.openvino??{
  prepared:false,available:false,selected_variant_id:null,variants:[],candidates:[],
  message:'OpenVINO readiness is not reported by this Heart version. Restart Heart after updating to use this backend.',
};
export function backendReady(value:SpeechBackendStatus,backend:SpeechBackend):boolean{
  if(backend==='pytorch')return true;
  if(backend==='vulkan'){
    const runtime=vulkanRuntime(value);
    return runtime.available||Boolean(runtime.installed&&runtime.devices?.length);
  }
  const runtime=openvinoRuntime(value);
  return runtime.prepared&&runtime.available&&runtime.variants.some(row=>row.variant_id===runtime.selected_variant_id&&row.state==='ready');
}
