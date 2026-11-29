import {test,expect} from '@playwright/test';
import type {Profile} from '../src/lib/api';
import {canonicalLanguageId} from '../src/lib/language-codes';
import {matchedDeliverySample} from '../src/lib/expressive-speech';
import {sampleFor} from '../src/lib/voice-samples';
import {reference} from './heart-fixture';
import {restoreGeneration} from '../src/components/omnivoice-controls';

for(const [language,alias,locale] of [['en','ENG','en-GB'],['pl','POL','pl-PL'],['de','DEU','de-DE'],['fr','FRA','fr-FR'],['it','ITA','it-IT'],['sv','SWE','sv-SE'],['es','SPA','es-ES']]){
  test(`${language}: locale and imported aliases keep the selected recording language`,()=>{
    for(const supplied of [language.toUpperCase(),alias,locale]){
      expect(canonicalLanguageId(supplied)).toBe(language);
      expect(restoreGeneration({language_id:supplied})?.language_id).toBe(language);
      const profile:Profile={id:'voice',name:'Multilingual',checkpoint_id:'omnivoice',reference_id:'primary',speed:1,samples:[
        {reference_id:'primary',emotion:'neutral',speech_type:'normal',language_id:'en'},
        {reference_id:'selected',emotion:'happy',speech_type:'normal',language_id:supplied},
      ]};
      expect(matchedDeliverySample(profile,'happy','normal',language).sample.reference_id).toBe('selected');
      expect(matchedDeliverySample(profile,'happy','normal',supplied).sample.reference_id).toBe('selected');
    }
  });
}

test('adding a recorded sample keeps its known language before the profile is saved',()=>{
  expect(sampleFor({...reference,language_id:'pl'})).toMatchObject({reference_id:reference.id,language_id:'pl'});
  expect(sampleFor(reference)).not.toHaveProperty('language_id');
});

test('unknown native language codes are preserved rather than guessed from their letters',()=>{
  expect(canonicalLanguageId('xyz')).toBe('xyz');
  expect(canonicalLanguageId('English')).toBe('English');
  expect(canonicalLanguageId(null)).toBeNull();
});
