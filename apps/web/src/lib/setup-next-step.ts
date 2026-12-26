import type {Checkpoint,Profile,Reference} from './api';
import {FISH_DRAMA3_CHECKPOINT,isReadyVoiceCheckpoint} from './voice-checkpoint';

export type VoiceNextStep = {message:string;label:string;href?:string;recordingId?:string;offline?:boolean};

function unsuitableRecording(reference:Reference) {
  return reference.speaker_check?.status==='multiple_speakers'||reference.speaker_check?.speech_activity?.status==='no_speech';
}

export function isEverydayRecording(reference:Reference) {
  return !unsuitableRecording(reference)&&(reference.emotion??'neutral')==='neutral'&&(reference.speech_type??'normal')==='normal';
}

export function savedVoiceIssue(profile:Profile,primary:Reference|undefined,checkpoints:Checkpoint[]):VoiceNextStep|null {
  if(!checkpoints.some(model=>model.id===profile.checkpoint_id&&isReadyVoiceCheckpoint(model)))return {message:'This voice needs its speech model installed.',label:'Find the required model',href:profile.checkpoint_id===FISH_DRAMA3_CHECKPOINT?'/models/#fish-drama3':'/models/'};
  if(profile.checkpoint_id===FISH_DRAMA3_CHECKPOINT&&profile.generation?.duration!=null)return {message:'Fish Audio Drama 3 needs natural speech length for this voice.',label:'Review speech length'};
  if(!primary)return {message:'The default recording is missing. Choose a saved recording or add a new one.',label:'Choose a recording'};
  if(unsuitableRecording(primary))return {message:'The default recording needs one person speaking clearly. Choose another take.',label:'Change default recording'};
  if(!primary.transcript.trim())return {message:`Add the words spoken in “${primary.name}” so this voice can read a new message.`,label:'Add recording transcript',recordingId:primary.id};
  return null;
}

export function nextVoiceStep(profiles:Profile[],references:Reference[],checkpoints:Checkpoint[],libraryError:string|null,readyModels=checkpoints.filter(isReadyVoiceCheckpoint)) {
  const byId=new Map(references.map(recording=>[recording.id,recording]));
  const readyIds=new Set(readyModels.map(model=>model.id));
  const choices=profiles.map(profile=>({profile,issue:savedVoiceIssue(profile,byId.get(profile.reference_id),checkpoints)
    ??(readyIds.has(profile.checkpoint_id)?null:{message:'This voice’s speech runtime needs setup.'})}));
  const ready=choices.filter(choice=>!choice.issue);
  if(ready.length) {
    const query=new URLSearchParams({tab:'tts'});
    // An unqualified sandbox link can restore a previously selected incomplete voice.
    const suggested=ready.length===1||ready.length<profiles.length?ready[0].profile:null;
    if(suggested)query.set('voice',suggested.id);
    return {href:'/sandbox/?'+query, label:'Test a saved voice privately',
      message:suggested?`Hear ${suggested.name} in Speech sandbox before using it live.`:'Choose a saved voice in Speech sandbox to hear a private test.'};
  }
  if(libraryError)return {href:'/voices/',label:'Open My Voices',message:'Open My Voices to check your saved recordings and profiles.'};
  const repair=choices[0];
  if(repair?.issue)return {href:`/voices/#voice-profile-${encodeURIComponent(repair.profile.id)}`,label:'Review saved voice',
    message:`${repair.profile.name} needs attention. ${repair.issue.message}`};
  const usable=references.filter(isEverydayRecording);
  if(usable.some(item=>item.transcript?.trim()))return {href:'/voices/#create-voice-profile',label:'Create your first voice',
    message:'You already have a transcribed recording. Choose it and name your first voice.'};
  if(usable.length)return {href:`/voices/#reference-recording-${encodeURIComponent(usable[0].id)}`,label:'Review your recording',
    message:`Listen to “${usable[0].name}” and add the words you spoke to create your first voice.`};
  if(references.some(item=>!unsuitableRecording(item)))return {href:'/voices/#your-voice',label:'Create your first voice',
    message:'Start with a neutral, everyday recording. You can add your saved speaking styles as extra takes.'};
  return {href:'/voices/#your-voice',label:'Create your first voice',message:'In Add a voice, record a short sample, upload a WAV, or find a speaker in YouTube or local media.'};
}
