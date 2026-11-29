import {test,expect} from '@playwright/test';
import {canOfferCpu10,cpu10Preset,standardFromCpu10,updateGeneration} from '../src/lib/experimental-generation';
import {NATIVE_GENERATION_DEFAULTS,validGeneration,restoreGeneration} from '../src/components/omnivoice-controls';
import type {Health} from '../src/lib/api';
const cpu:Health={status:'ok',engine_available:true,device:'cpu',training_available:false};

test('CPU10 requires an explicit compatible CPU choice and leaves defaults unchanged',()=>{
  expect(canOfferCpu10(cpu)).toBe(true);
  for(const health of [null,{...cpu,device:'cuda'},{...cpu,device:'mps'},{...cpu,engine_available:false},{...cpu,speech_backend_requested:'vulkan' as const},{...cpu,speech_backend_requested:'openvino' as const}])expect(canOfferCpu10(health)).toBe(false);
  expect(NATIVE_GENERATION_DEFAULTS.num_step).toBe(32);expect(NATIVE_GENERATION_DEFAULTS.experimental_preset).toBeUndefined();
});

test('CPU10 and its Standard escape preserve language, reference conditioning and fixed seed',()=>{
  const current={...NATIVE_GENERATION_DEFAULTS,seed:42,language_id:'pl',postprocess_output:false};
  const selected=cpu10Preset(current);expect(selected).toMatchObject({num_step:10,guidance_scale:2.5,experimental_preset:'cpu10',seed:42,language_id:'pl',postprocess_output:false});
  expect(current.num_step).toBe(32);expect(validGeneration(selected)).toBe(true);expect(restoreGeneration(JSON.parse(JSON.stringify(selected)))).toEqual(selected);
  expect(standardFromCpu10(selected)).toMatchObject({num_step:32,guidance_scale:2,experimental_preset:null,seed:42,language_id:'pl',postprocess_output:false});
});

test('manual changes clear the named experiment while harmless controls retain CPU routing',()=>{
  const selected=cpu10Preset(NATIVE_GENERATION_DEFAULTS);
  expect(updateGeneration(selected,{seed:99}).experimental_preset).toBe('cpu10');
  expect(updateGeneration(selected,{num_step:16}).experimental_preset).toBeNull();
  expect(updateGeneration(selected,{guidance_scale:2}).experimental_preset).toBeNull();
  expect(validGeneration({...selected,num_step:16})).toBe(false);
});
