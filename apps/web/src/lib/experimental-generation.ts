import type {GenerationOptions,Health} from './api';

export function canOfferCpu10(health:Health|null):boolean{
  return Boolean((health?.omnivoice_available??health?.engine_available)&&health?.device==='cpu'&&(health.speech_backend_requested??'pytorch')==='pytorch');
}

export function cpu10Preset(current:GenerationOptions):GenerationOptions{
  return {...current,num_step:10,guidance_scale:2.5,experimental_preset:'cpu10'};
}

export function standardFromCpu10(current:GenerationOptions):GenerationOptions{
  return {...current,num_step:32,guidance_scale:2,experimental_preset:null};
}

export function updateGeneration(current:GenerationOptions,patch:Partial<GenerationOptions>):GenerationOptions{
  const next={...current,...patch};
  if(next.experimental_preset==='cpu10'&&(next.num_step!==10||next.guidance_scale!==2.5))next.experimental_preset=null;
  return next;
}
