import type {Checkpoint,Health} from './api';
import {canonicalLanguageId} from './language-codes';

export const FISH_DRAMA3_CHECKPOINT='fish-drama3';
export const isVoiceCheckpoint=(model:Checkpoint)=>model.model==='OmniVoice'||model.id===FISH_DRAMA3_CHECKPOINT;
export const isReadyVoiceCheckpoint=(model:Checkpoint)=>isVoiceCheckpoint(model)&&model.status==='ready';

export function speechRuntimeAvailable(health:Health|null, models:readonly Checkpoint[], checkpointId?:string) {
  if(!health||health.ffmpeg_available===false)return false;
  const fishReady=health.fish_drama3_available??models.some(model=>model.id===FISH_DRAMA3_CHECKPOINT&&isReadyVoiceCheckpoint(model));
  if(checkpointId===FISH_DRAMA3_CHECKPOINT)return fishReady;
  return (health.omnivoice_available??health.engine_available)||(!checkpointId&&fishReady);
}

export function runnableVoiceCheckpoints(health:Health|null, models:Checkpoint[]) {
  return models.filter(model=>isReadyVoiceCheckpoint(model)&&speechRuntimeAvailable(health,models,model.id));
}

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
    ??installed.filter(model=>model.model==='OmniVoice').reduce<Checkpoint|undefined>((first,model)=>!first||model.id<first.id?model:first,undefined)
    ??installed.find(model=>model.id===FISH_DRAMA3_CHECKPOINT);
}
