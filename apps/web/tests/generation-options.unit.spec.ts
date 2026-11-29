import {test,expect} from '@playwright/test';
import {NATIVE_GENERATION_DEFAULTS,restoreGeneration} from '../src/components/omnivoice-controls';

test('partial native settings preserve migrated profile language and inherit omitted defaults',()=>{
  expect(restoreGeneration({num_step:32,seed:-1,language_id:'pl'})).toEqual({
    ...NATIVE_GENERATION_DEFAULTS,language_id:'pl',
  });
  expect(restoreGeneration({num_step:16,seed:42,language_id:'sv',guidance_scale:3,postprocess_output:false})).toEqual({
    ...NATIVE_GENERATION_DEFAULTS,num_step:16,seed:42,language_id:'sv',guidance_scale:3,postprocess_output:false,
  });
  expect(restoreGeneration({num_step:0,language_id:'pl'})).toBeNull();
  expect(restoreGeneration({num_step:32,language_id:'Polish'})).toBeNull();
  expect(restoreGeneration(null)).toBeNull();
  expect(restoreGeneration([])).toBeNull();
});

test('legacy rendering controls reset native defaults while preserving only a valid seed',()=>{
  expect(restoreGeneration({nfe_step:64,seed:17,num_step:64,language_id:'pl'})).toEqual({
    ...NATIVE_GENERATION_DEFAULTS,seed:17,
  });
});
