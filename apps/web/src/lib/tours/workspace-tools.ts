import type {Tour, TourContext, TourStep, TourVisual} from './types';
import {toolsDialogGuideId,toolsVisit} from './tools-navigation';
import {toolDestinationTour} from './tool-destinations';

function step(title:string, instruction:string, visual:TourVisual, from:string, to:string):TourStep {
  return {title,instruction,visual,from,to};
}
function guide(id:string,title:string,...steps:Tour['steps']):Tour {
  return {id,title,steps};
}

const appearance=guide('settings-appearance','Choose a workspace color scheme',
  step('Compare the three schemes','Open Appearance in Settings or use the palette in the top bar. Each waveform shows the colors you’ll see in the app.','design','Color scheme','Three previews'),
  step('Try a lighter workspace','Select Light desk to switch immediately. The check mark shows which scheme is active. Your OBS overlays keep their own colors.','settings','Audio console','Light desk'),
  step('Take the look into Studio','Open Studio in the same browser. Live and Studio share the choice, even after a refresh. Change it from either window.','connect','Live','Studio'));

const status=guide('settings-status','Check your setup',
  step('Check the connection','Choose Check connection to see whether Yap! can reach the local speech engine.','connect','This computer','Speech engine'),
  step('Read the results','Look under Speech runtime, Speech models and Audio tools to find what is ready or missing.','inspect','Installed tools','Status'),
  step('Continue or repair','Follow Your next step when the tools are ready. Open Setup help if a component needs repair.','route','Status','Next step'));
const processor=guide('settings-processor','Choose how speech runs',
  step('Check the active processor','Read Processing and training to see what this computer supports.','inspect','Computer','Processor'),
  step('Choose acceleration','GPU acceleration uses compatible hardware when available. CPU works for speech too.','settings','CPU','GPU'),
  step('Apply your choice','Choose Save processing choice after making a change. If a job is running, wait for it to finish.','storage','Your choice','Saved setting'));
const memory=guide('settings-memory','Balance speed and memory',
  step('Choose a model','Use Speech model memory for voices or AI model memory for text processing.','settings','Speech','AI text'),
  step('Choose how long it stays loaded','Hot keeps a model ready for repeat use. Cold frees memory between uses.','storage','Next request','Model memory'),
  step('Save and try it','Choose Save model memory. Try two previews in the sandbox to feel the difference on your computer.','play','Saved choice','Private test'));
const backend=guide('settings-backend','Choose a speech backend',
  step('Check readiness','Open Speech backend in Advanced view and check which engines are ready on this computer.','inspect','This computer','Ready engines'),
  step('Select a prepared engine','Read the requirements for the engine you want before changing the selection.','route','Engines','Selection'),
  step('Try the result','Save speech backend, then generate a familiar sentence in the sandbox.','play','Saved backend','Private preview'));
const trial=guide('settings-experiment','Compare an experimental engine',
  step('Check your computer','Use Refresh OpenVINO readiness and check available space before preparing a trial.','inspect','Computer','Readiness'),
  step('Prepare a fair comparison','Choose a saved voice and review the calibration and comparison sentences.','edit','Same voice','Same text'),
  step('Compare the trial','Start the local trial when ready. Use the results to compare timing and sound.','wave','Original','Trial'));
const expression=guide('settings-expression','Set how messages are spoken',
  step('Check speaking styles','Read the status under Automatic speaking styles to see how Yap! can interpret a message.','inspect','Message','Style cues'),
  step('Choose when to use them','Set whether to analyse donations and AI replies. Your voice recordings supply the available styles.','settings','Style cues','Voice'),
  step('Test a sentence','Save voice expression after a change. Try the same sentence in Speech sandbox and listen.','wave','Sentence','Preview'));
const privacy=guide('settings-data','Find your saved work',
  step('Find workspace files','Your local data explains where Yap! keeps saved recordings, generated audio and models.','storage','Workspace','Local files'),
  step('Identify browser drafts','Unfinished My Voices recordings stay in this browser for up to seven days.','inspect','Browser','Draft'),
  step('Keep a recording','Save the recording in My Voices or download its WAV while the draft is available.','capture','Draft','Saved recording'));
const logs=guide('settings-logs','Choose how to follow activity',
  step('Show the log viewer','Turn on Show live log viewer if you want to follow activity while you work.','settings','Workspace','Log viewer'),
  step('Choose whether to keep history','Save log history on this computer lets you look up past events later.','storage','New events','History'),
  step('Save and open','Choose Save logging preferences, then use the log icon to open the drawer.','inspect','Log icon','Recent events'));
const history=guide('observability','Find out what happened',
  step('Find the operation','Operations and progress shows what Yap! is working on and which stage it has reached.','queue','Operations','Current stage'),
  step('Narrow the history','Enter a search term or select a log level, then choose Apply filters.','inspect','All events','Matches'),
  step('Keep the evidence','Use Pause live to read an entry. Download displayed logs saves the filtered entries for later.','storage','Matches','Saved log'));
const models=guide('speech-models','Prepare a speech model',
  step('Find the model','Look for OmniVoice in Speech models. An installed model can be used straight away.','inspect','Model list','OmniVoice'),
  step('Check the files','Open Model details to see compatibility and download information.','inspect','Model details','Required files'),
  step('Use it with a voice','If a download is needed, start it and wait for readiness. Follow the voice setup link to try it.','play','Ready model','Voice preview'));
const wordTiming=guide('word-timing','Match captions to speech',
  step('Check word timing','In Advanced view, find Words that follow your voice and check the timing model status.','inspect','Speech','Timing model'),
  step('Prepare the model','Download word timing if offered. Wait for the installation to finish.','storage','Download','Local model'),
  step('Try a timed overlay','Test a donation with a word-reveal overlay to see how text follows the audio.','timeline','Spoken words','Overlay text'));
const trainingSteps=[
  guide('training-recordings','Prepare training recordings',
    step('Choose the language','In Advanced view, choose Training language for the speech you plan to record.','settings','Speech','Language'),
    step('Add clean samples','Record short clips or upload WAVs of one person. Enter the exact words spoken for each clip.','capture','One speaker','WAV clips'),
    step('Choose the recordings','Select the samples for this voice, then open Training setup to check readiness.','queue','Samples','Training set')),
  guide('training-setup','Check before starting training',
    step('Choose a base model','Choose an installed base model and give the new adapter a name.','settings','Base model','Adapter'),
    step('Review the checks','Check before training lists sample or hardware issues to resolve before starting.','inspect','Recordings','Readiness'),
    step('Start when ready','Start training with a supported setup, then follow the job in Training sessions.','queue','Training job','Sessions')),
  guide('training-sessions','Follow a training session',
    step('Find the run','Open Training sessions and locate the job for your adapter.','queue','Sessions','Your run'),
    step('Check its status','Read the progress or error for that run before starting another.','inspect','Job','Status'),
    step('Listen after completion','Once the adapter is ready, open Evaluate voice to compare it with the base model.','wave','Base','Adapter')),
  guide('training-evaluate','Listen to the trained voice',
    step('Choose the comparison','Select a trained adapter and its original voice for the listening test.','route','Voice','Adapter'),
    step('Use the same words','Use a reserved sentence or enter new text. Choose Generate both voices.','edit','One sentence','Two versions'),
    step('Compare the sound','Listen to both versions, add listening notes and download the evaluation report if needed.','wave','Base','Adapter'))
];

export function workspaceToolsTour(ctx:TourContext):Tour|null {
  const {view,url,root,advanced}=ctx;
  if(view==='models'||view==='training'){
    const destination=ctx.dialogId?toolsDialogGuideId(ctx.dialogId,root):toolsVisit(ctx);
    const tour=toolDestinationTour(destination);
    if(tour)return tour;
  }
  if(view==='observability')return history;
  if(view==='settings'){
    const section=root.querySelector('#settings-sections [aria-current]')?.getAttribute('href');
    if(section==='#appearance')return appearance;
    if(section==='#processing'){
      const panel=root.querySelector('[aria-label="Performance controls"] [aria-current]')?.getAttribute('href');
      return panel==='#model-memory'?memory:panel==='#speech-backend'?backend:panel==='#runtime-experiments'?trial:processor;
    }
    if(section==='#voice-expression')return expression;
    if(section==='#local-data')return privacy;
    if(section==='#observability-settings')return logs;
    return status;
  }
  if(view==='models'||view==='training'){
    const selected=root.querySelector('#voice-model-tab-training')?.getAttribute('aria-selected');
    if(selected==='true'||(selected==null&&view==='training')){
      if(!advanced)return guide('training-intro','Choose how to make your voice',
        step('Start with a recording','Open My Voices to make a voice from a short recording and its exact words.','capture','Recording','My Voices'),
        step('Try a private preview','Save your voice and test a sentence in Speech sandbox to hear how it sounds.','play','Sentence','Private preview'),
        step('Explore training if you need it','For a separate trained adapter, switch to Advanced on the Fine-tuning screen and check this computer’s training readiness.','settings','Advanced','Fine-tuning'));
      const buttons=Array.from(root.querySelectorAll('[aria-label="Fine-tuning steps"] button'));
      return trainingSteps[Math.max(0,buttons.findIndex(button=>button.getAttribute('aria-current')==='step'))]??trainingSteps[0];
    }
    return url.hash==='#word-timing'?wordTiming:models;
  }
  return null;
}
