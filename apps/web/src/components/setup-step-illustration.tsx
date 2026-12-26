import {ChevronRight, PanelTop} from 'lucide-react';
import {SetupStepArtwork, type SetupArtVariant} from './setup-step-artwork';
import './setup-step-illustration.css';

export type {SetupArtVariant} from './setup-step-artwork';

const titles=[
  'Choose your setup', 'Check the local speech engine', 'Prepare the speech model',
  'Choose a model for replies', 'Prepare video voice import', 'Prepare the speech review adviser',
  'Prepare word timing', 'Check fine-tuning support', 'Choose your next step',
] as const;

function direction(step:number,variant:SetupArtVariant,extras:boolean) {
  switch(step){
    case 0:
      if(extras)return 'Choose your main language, then select Next to review speech and optional tools. You choose which downloads to start.';
      if(variant==='ready')return 'Choose your main language for speech and AI. Your speech tools are installed and ready to use.';
      return 'Choose your main language, then select Next to check the tools needed to make speech.';
    case 1:
      return variant==='needs-attention'?'Read the engine status below and use the repair action if one is available.':'The speech engine generates the voice. The audio tools prepare the recording. Setup checks both on this computer.';
    case 2:
      if(variant==='ready')return 'The model files are installed. Choose Next to reuse them.';
      if(variant==='working')return 'Your download is running. Read its installation progress below.';
      if(variant==='needs-attention')return 'Read the model status below. It identifies the space or installation issue to resolve.';
      return 'Setup looks for a local speech model. Download OmniVoice here or set up Fish Audio Drama 3 from Models & training.';
    case 3:
      if(variant==='needs-attention')return 'Check the local AI engine and model status below before assigning a model to replies.';
      return 'Install the local AI engine, then choose a reply model. Download and assign it if needed. The conversation shown here is an example.';
    case 4:
      return 'The import tools find speech and group clips by speaker. In Add a voice, turn off automatic saving to listen to every suggested clip before saving.';
    case 5:
      return 'In Review generated audio, save a listening note. Turn on the Qwen option and select Suggest generation settings to request AI advice.';
    case 6:
      return 'Word timing links each caption to its place in the recording so the overlay can highlight the word as it is spoken.';
    case 7:
      return variant==='needs-attention'?'Check training support below. Voice cloning from a recording is available with the essential tools.':'Fine-tuning uses transcribed samples and NVIDIA CUDA to train an adapter. The training runs separately after setup.';
    default:
      switch(variant){
        case 'test':return 'Follow the suggested action to Speech sandbox. Try your saved voice privately with a new sentence.';
        case 'record':return 'Open Add a voice and choose Record microphone, Upload WAV, or YouTube / media.';
        case 'profile':return 'Choose your transcribed recording in My Voices and give the new voice a name.';
        case 'review':return 'Follow the suggested action below to check the saved voice or finish its recording.';
        case 'checking':return 'Mymio is checking the speech tools and looking for a saved voice or recording you can use.';
        case 'needs-attention':return 'Open the suggested setup step below to finish preparing the required speech tools.';
        default:return 'Open My Voices to check which voices and recordings are available.';
      }
  }
}

/** The diagram illustrates one step. The wizard below it owns the real controls and job progress. */
export function SetupStepIllustration({step,playing,variant='choose',extras=false,alternateSpeech=false}:{
  step:number;playing:boolean;variant?:SetupArtVariant;extras?:boolean;alternateSpeech?:boolean;
}) {
  const title=titles[step],detail=direction(step,variant,extras);
  return <figure className="setup-step-illustration" data-setup-art={step} data-playing={playing}
    lang="en" translate="no" role="img" aria-label={title} aria-description={detail}>
    <figcaption aria-hidden="true"><PanelTop size={16}/><strong>{title}</strong><span>Illustrated example</span></figcaption>
    <div className="sa-stage" aria-hidden="true">
      <SetupStepArtwork step={step} variant={variant} extras={extras} alternateSpeech={alternateSpeech}/>
    </div>
    <div className="sa-caption" aria-hidden="true"><ChevronRight size={16}/><span>{detail}</span></div>
  </figure>;
}
