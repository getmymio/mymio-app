import {test,expect} from '@playwright/test';
import {backendReady,checkedSpeechBackendStatus,openvinoRuntime,vulkanRuntime,type SpeechBackendStatus} from '../src/lib/speech-backends';

const legacy=():SpeechBackendStatus=>({requested:'pytorch',installed:true,available:true,supported_platform:true,hardware_available:true,state:'ready',message:'Vulkan ready.'});
const ready=():SpeechBackendStatus=>({...legacy(),runtimes:{openvino:{prepared:true,available:true,selected_variant_id:'variant-polish',message:'Optimized CPU model is ready.',
  variants:[{variant_id:'variant-polish',model_id:'omnivoice',languages:['pl'],calibration_language:'pl',source_trial_id:'trial-polish',state:'ready'}],
  candidates:[{trial_id:'trial-polish',profile_name:'My Polish voice',language:'pl',state:'completed_trial',prepared_variant_id:'variant-polish'}]}}});

test('legacy Vulkan status remains readable without advertising an unavailable OpenVINO backend',()=>{
  const value=checkedSpeechBackendStatus(legacy());
  expect(vulkanRuntime(value).available).toBe(true);expect(backendReady(value,'pytorch')).toBe(true);expect(backendReady(value,'vulkan')).toBe(true);
  expect(backendReady(value,'openvino')).toBe(false);expect(openvinoRuntime(value).message).toContain('Restart Heart');
});

test('OpenVINO activation requires its actual selected ready variant',()=>{
  const value=checkedSpeechBackendStatus({...ready(),requested:'openvino'});
  expect(backendReady(value,'openvino')).toBe(true);
  for(const patch of [{prepared:false},{available:false},{selected_variant_id:'missing'},{variants:[{...openvinoRuntime(value).variants[0],state:'invalid' as const}]}]){
    expect(backendReady({...value,runtimes:{openvino:{...openvinoRuntime(value),...patch}}},'openvino')).toBe(false);
  }
});

test('readiness rejects malformed shared/backend rows before enabling activation',()=>{
  expect(()=>checkedSpeechBackendStatus({...legacy(),requested:'remote'})).toThrow();
  for(const patch of [{available:'yes'},{selected_variant_id:'../../model'},{variants:[{...openvinoRuntime(ready()).variants[0],variant_id:'bad/path'}]},{candidates:[{trial_id:'trial',profile_name:'name',language:'pl',state:'completed_trial'}]},{worker:{running:true,loaded:true,requests_completed:-1}}]){
    expect(()=>checkedSpeechBackendStatus({...ready(),runtimes:{openvino:{...openvinoRuntime(ready()),...patch}}})).toThrow();
  }
});
