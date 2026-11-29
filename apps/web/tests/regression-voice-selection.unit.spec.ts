import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import type {Profile,VoiceEmotion,SpeechType} from '../src/lib/api';
import {matchedDeliverySample} from '../src/lib/expressive-speech';

type SelectionCase={name:string;language:string;emotion:VoiceEmotion;speech_type:SpeechType;reference_id:string;fallback:boolean;profile?:Profile;natural?:boolean};
const contract=JSON.parse(readFileSync(path.resolve('../../core/tests/fixtures/voice_selection_contract.json'),'utf8')) as {profile:Profile;cases:SelectionCase[]};

for(const scenario of contract.cases)test(`recording selection contract: ${scenario.name}`,()=>{
  const profile=structuredClone(scenario.profile??contract.profile),before=structuredClone(profile);
  const result=matchedDeliverySample(profile,scenario.emotion,scenario.speech_type,scenario.language,scenario.natural);
  expect(result.sample.reference_id).toBe(scenario.reference_id);
  expect(result.fallback).toBe(scenario.fallback);
  expect(profile).toEqual(before);
});
