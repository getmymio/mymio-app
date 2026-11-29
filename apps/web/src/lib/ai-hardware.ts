import type {Job} from './api';

export const AI_DEVICES_PATH='/api/settings/model-memory/ai-devices';
export const VULKAN_AI_INSTALL_PATH=`${AI_DEVICES_PATH}/install-vulkan`;
export const VULKAN_AI_JOB='chat:runtime-vulkan';

export type OptionalVulkan={
  supported:boolean;
  installable:boolean;
  installed:boolean;
  available:boolean;
  state:string;
  message:string;
  size_bytes:number|null;
  source_url:string|null;
  job:Job|null;
};
