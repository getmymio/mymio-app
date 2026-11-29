import type {Tour,TourContext,TourStep,TourVisual} from './types';

function scene(visual:TourVisual,title:string,instruction:string,action:string,before:string,after:string):TourStep{
  return {title,instruction,visual,from:before,to:after,demo:{action,before,after}};
}

export function workspaceFeatures(ctx:TourContext,tour:Tour):readonly TourStep[]{
  switch(tour.id){
    case 'settings-status':return [
      scene('settings','Set your guide preference','Turn automatic guides on or off for this browser. Show me how opens the current guide in either mode.','Toggle guides','First visit','Manual replay'),
      ...(ctx.advanced?[scene('connect','Inspect the local connection','Expand Technical connection details to find the local engine address and its API reference.','Expand details','Local engine','API reference')]:[]),
      scene('inspect','Find setup help','Open Setup help for the launcher and repair instructions if the local speech tools need attention.','Open Setup help','Missing tool','Repair steps')];
    case 'settings-processor':return [
      ...(ctx.advanced?[scene('settings','Compare available devices','Use Processing device to see which processor choices are available. Automatic selects a supported device.','Choose device','CPU only','Automatic')]:[]),
      scene('inspect','Check a pending change','Refresh processing settings to read the current status. Discard an unsaved draft to return to the saved choice.','Discard draft','Unsaved choice','Saved choice')];
    case 'settings-memory':return [
      ...(ctx.advanced?[scene('settings','Set the idle timeout','With automatic memory management, choose how many idle minutes to wait before unloading.','Set timeout','Model idle','Unload later'),
        scene('settings','Tune CPU usage','Advanced speech CPU options and Advanced AI CPU options control their respective runtimes. Test one change at a time.','Open CPU options','Speech CPU','AI threads')]:[]),
      scene('inspect','Check the saved state','Use the model memory controls to check the saved settings, or discard an unsaved edit.','Check settings','Unsaved draft','Saved mode')];
    case 'settings-backend':return [
      scene('inspect','Check Vulkan','The Vulkan section reports graphics runtime readiness. Install or recheck it using the action offered on this computer.','Check readiness','Graphics runtime','Availability'),
      scene('storage','Choose an optimized CPU model','Under OpenVINO, select a prepared model or prepare one from a completed local trial.','Select model','Completed trial','Prepared model')];
    case 'settings-experiment':return [
      scene('edit','Choose calibration material','Review the starter calibration prompts separately from the comparison sentence used for listening.','Set prompts','Calibration text','Listening text'),
      scene('queue','Follow the run','After starting the trial, check progress. Use the cancel control or the retained trial logs when available.','View trial logs','Running trial','Stage history')];
    case 'settings-expression':return [
      scene('settings','Choose the reading language','Donation language controls how the message is interpreted. Use a private example to hear how your voice handles it.','Set language','Automatic','Polish'),
      ...(ctx.advanced?[scene('route','Group phrases by delivery','In Advanced delivery settings, review the delivery model, phrase limits and how matching sections are grouped.','Group phrases','Two phrases','One delivery'),
        scene('timeline','Explore word timing','Open Word timing for the optional model that matches overlay captions to generated speech.','Open word timing','Spoken phrase','Timed words')]:[])];
    case 'settings-data':return ctx.advanced?[scene('storage','Manage retained Live audio','Follow Live audio and queue settings to review retention for generated streaming audio.','Open retention','Live recordings','Retention settings')]:[];
    case 'settings-logs':return [
      scene('queue','Use the live drawer','With the viewer enabled, open the bottom log bar or the corner log icon while working on another screen.','Open log drawer','Workspace','Live activity'),
      scene('inspect','Search past events','Open Observability to filter retained entries or export the events currently displayed.','Open Observability','Saved history','Filtered events')];
    case 'observability':return [
      scene('settings','Choose a level or category','Filter by warnings, errors or a category. Clear log filters to restore all matches.','Apply filters','All levels','Warnings'),
      scene('queue','Read earlier entries','Load older entries to inspect history. Resume live to return to incoming activity.','Load older entries','Live tail','Earlier events'),
      scene('connect','Recover a stale feed','Use Reconnect live for the stream or Refresh history to fetch the saved list again.','Refresh history','Last loaded list','Current history')];
    case 'speech-models':return [
      scene('inspect','Find compatible weights','Choose a language or search by model name. Check compatibility when the listing offers that action.','Filter language','Model list','Polish weights'),
      ...(ctx.advanced?[scene('connect','Add a model link','Open Add model to check a Hugging Face link. Review the identified weights and required files before downloading.','Check link','Model URL','Weight variants'),
        scene('settings','Manage the catalog','Use Catalog tools to refresh the model index and inspect source status. Availability filters narrow the saved results.','Filter catalog','All variants','On your device')]:[])];
    case 'word-timing':return [scene('settings','Enable audio-based timing','Once timing is available, use Audio-based word timing for overlays that reveal words during speech.','Enable timing','Approximate reveal','Timed reveal')];
    case 'training-recordings':return [
      scene('edit','Verify every transcript','Listen to each recording and correct its text. Use Recording advice and data preparation for clean sample guidance.','Check transcript','Spoken sentence','Matching text'),
      scene('timeline','Import a longer recording','Supply timed SRT or JSON segments to import a long recording. Review the resulting clips before selecting a dataset.','Import segments','Long recording','Timed clips')];
    case 'training-setup':return [
      scene('settings','Set the training length','Training epochs controls how many times the trainer reads the set. Check the clip count and total duration.','Set epochs','Training clips','Planned passes'),
      scene('settings','Tune the adapter','Expand Advanced LoRA settings to edit adapter parameters or restore defaults. Reserve a sentence to evaluate later.','Reserve sentence','Training set','Listening sample')];
    case 'training-sessions':return [scene('inspect','Read a session result','Inspect the status and progress of your selected session. A completed adapter becomes available for a listening comparison.','Check session','Training update','Adapter status')];
    case 'training-evaluate':return [
      scene('inspect','Compare the spoken words','Enter what you heard for each reading, then choose Compare spoken words to check omissions, additions and substitutions.','Compare words','Heard transcript','Text differences'),
      scene('settings','Keep your listening notes','Rate resemblance and naturalness, choose your preferred reading and keep the comparison with the evaluation report.','Choose a voice','Two readings','Preferred voice')];
    default:return [];
  }
}
