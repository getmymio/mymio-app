import type {Checkpoint} from './api';
import {canonicalLanguageId} from './language-codes';

export const isReadyVoiceCheckpoint=(model:Checkpoint)=>model.model==='OmniVoice'&&model.status==='ready';

const languageNames:Record<string,string>={
  en:'english',pl:'polish',de:'german',fr:'french',it:'italian',sv:'swedish',es:'spanish',
};

export function preferredVoiceCheckpoint(models:Checkpoint[],language?:string|null){
  const target=canonicalLanguageId(language)?.toLowerCase();
  const installed=models.filter(model=>{
    if(!isReadyVoiceCheckpoint(model)||model.is_adapter)return false;
    const codes=model.language_codes??[];
    const names=model.languages??[];
    return !target||(!codes.length&&!names.length)||codes.some(code=>canonicalLanguageId(code)===target)
      ||names.some(name=>name.toLowerCase()===target||name.toLowerCase()===languageNames[target]);
  });
  return installed.find(model=>model.id==='omnivoice')
    ??installed.reduce<Checkpoint|undefined>((first,model)=>!first||model.id<first.id?model:first,undefined);
}
