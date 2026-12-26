import type {TourStep} from '@/lib/tours/types';
import {creationSubtourDemo} from '@/lib/tours/creation-subtours';
import type {ScreenDemo} from './screen-demo-types';

// Every value belongs to this fictional session. Rendering a walkthrough
// never needs a voice profile, a microphone, a media URL or sandbox state.
const profile = 'Alex · Studio';
const take = 'Alex · Everyday';
const words = 'Rain is falling outside. We are staying home today.';
const preview = 'Hello, the next round is about to begin!';
const question = '[q] What are we playing after the break?';
const answer = 'Back to the game! Who is joining our team?';
const gift = 'Thanks for the great stream!';
const clip = 'conversation.mp4';
const sceneText = 'The sun is rising. The city is waking up.';

const voiceTabs = ['Voices', 'Add a voice', 'Recordings', 'Review generated audio'];
const studioTabs = ['Edit project', 'Preview & export'];
const sandboxTabs = ['Rehearsal', 'Voices', 'Personas'];
type Place = [surface:string, tabs:string[], selected:string];
const library: Place = ['My Voices',voiceTabs,'Voices'];
const capture: Place = ['My Voices',voiceTabs,'Add a voice'];
const editVoice: Place = ['My Voices',['Voices','Edit voice','Recordings','Review generated audio'],'Edit voice'];
const recordings: Place = ['My Voices',voiceTabs,'Recordings'];
const review: Place = ['My Voices',voiceTabs,'Review generated audio'];
const sourceTabs=['Record microphone','Upload WAV','YouTube / media'];
const media: Place = ['Add a voice',sourceTabs,'YouTube / media'];
const rehearsal: Place = ['Speech sandbox',sandboxTabs,'Rehearsal'];
const sandbox: Place = ['Speech sandbox',sandboxTabs,'Voices'];
const personas: Place = ['Speech sandbox',sandboxTabs,'Personas'];
const design: Place = ['Sandbox overlay preview',sandboxTabs,'Voices'];
const editor: Place = ['Studio',studioTabs,'Edit project'];
const output: Place = ['Studio',studioTabs,'Preview & export'];
const known = new Set([
  'voices-first','voices-saved-recording','voices-library','voices-capture','voices-profile','voices-edit',
  'voices-recordings','voices-audio-review','voices-media','voices-media-review','voices-media-saved',
  'sandbox-voice','sandbox-donation','sandbox-persona','sandbox-overlay','sandbox-review-trial',
  'greenroom-rehearsal',
  'studio-edit','studio-edit-advanced','studio-blocks','studio-listen','studio-timeline','studio-video-export',
]);
const withSharedChapters=new Set(['voices-record-microphone','voices-upload-wav','voices-media-upload','voices-media-youtube','voices-review-upload','voices-review-preview']);
type Field = [name:string, value:string];
type Kind = ScreenDemo['kind'];
function display(place:Place,kind:Kind,action:string,first:Field,second:Field,example:string,result:string):ScreenDemo {
  const [surface,tabs,activeTab] = place;
  return {
    surface,tabs,activeTab,kind,action,example,result,
    fields:[{label:first[0],value:first[1]},{label:second[0],value:second[1]}],
    frames:[`Check ${first[0].toLowerCase()}`,action,result],
  };
}

export function creationDemo(tourId:string,step:TourStep):ScreenDemo|null {
  if (!known.has(tourId)){
    const part=creationSubtourDemo(tourId,step);
    if(part||!withSharedChapters.has(tourId))return part;
  }
  const testing = tourId === 'sandbox-persona' ? personas : sandbox;
  const editing = tourId === 'voices-edit' ? editVoice : capture;
  const takeSource:Place=['Add a voice',sourceTabs,tourId==='voices-upload-wav'?'Upload WAV':'Record microphone'];
  switch (step.demo?.action ?? step.title) {
    case 'Start with one recording':
      return display(library,'list','Choose a voice source',['My Voices','No saved voices'],['Add a voice','Microphone, WAV or media'],'Choose a clip with one clear speaker.','Add a voice opens with recording selected');
    case 'Choose where your voice comes from':
      return display(['Add a voice',sourceTabs,'Record microphone'],'wave','Record your voice',['Microphone','Ready'],['Recording length','5.2 seconds'],words,'One take ready to check');
    case 'Choose WAV file':
      return display(['Add a voice',sourceTabs,'Upload WAV'],'wave','Choose WAV file',['Upload a WAV file','alex-morning.wav'],['Recording length','5.2 seconds'],words,'The WAV is ready to hear');
    case 'Lower input level':
      return display(takeSource,'meter','Lower input level',['Microphone volume','1.5× → 1.0×'],['Recording source','Microphone'],'Microphone check. One, two, three.','The meter settles below its peak');
    case 'Use this script':
      return display(takeSource,'form','Use this script',['Script language','English'],['Reading prompt','Everyday'],words,'The prompt fills the transcript');
    case 'Choose speech type':
      return display(takeSource,'wave','Choose speech type',['Emotion','Neutral'],['Speech type','Whisper'],'Quietly, let us try that again.','The next take uses Whisper');
    case 'Check what was said':
    case 'Correct the words':
      return display(step.title==='Correct the words'?recordings:capture,'wave',step.title==='Correct the words'?'Save recording changes':'Save recording',['Recording name','Morning'],['Exact transcript','Rain is falling outside.'],words,'The saved words match the take');
    case 'Download WAV':
      return display(takeSource,'wave','Download WAV',['Recording draft','Morning · 5.2 s'],['File','morning.wav'],words,'The WAV copy is ready');
    case 'Name this voice':
    case 'Give the voice a name':
      return display(capture,'form','Save voice profile',['Voice name',profile],['Reference recording',take],words,'Alex appears in My Voices');
    case 'Start with the clip you have':
      return display(library,'list','Use a saved recording',['Recordings','1 saved take'],['Recording',take],words,'The profile form opens');
    case 'Pick your recording':
    case 'Choose the main recording':
    case 'Check the current recording':
    case 'Choose reference recording':
      return display(editing,'wave','Choose a reference',['Reference recording',take],['Default recording','Neutral · Normal'],words,'Everyday is the main take');
    case 'Adjust speaking speed':
    case 'Adjust the voice':
      return display(editing,'meter','Adjust speaking speed',['Voice name',profile],['Speaking speed','1.00× → 0.95×'],preview,'The draft uses the slower pace');
    case 'Add sample':
      return display(editing,'list','Add sample',['Add a recording','Alex · Victory'],['Emotion','Excited'],'We won! What a finish!','The excited take joins Everyday');
    case 'Move a take earlier':
      return display(editing,'list','Earlier',['Voice samples','Excited A · Excited B'],['Default recording',take],'Excited B → Excited A','Take B gets first choice for excitement');
    case 'Open Voice settings':
      return display(library,'form','Voice settings',['Voice profile',profile],['Speaking speed','0.95×'],preview,'The profile’s generation controls open');
    case 'Test changed settings':
      return display(editing,'form',tourId==='voices-edit'?'Save profile changes':'Save voice profile',['Voice name',profile],['Generation settings','Custom'],preview,'The next test uses the saved settings');
    case 'Set up for Streamer':
      return display(library,'form','Set up for Streamer',['Voice profile',profile],['More actions','Set up for Streamer'],gift,'Streamer opens with Alex selected');
    case 'Pick the voice you want to hear':
    case 'Search voices':
      return display(library,'list','Search voices',['Search voices','Alex'],['Voice profile',profile],'Reference recording · Alex · Everyday','The matching voice card appears');
    case 'Search recordings':
    case 'Listen to the source':
      return display(recordings,'wave','Play recording',['Search recordings','rain'],['Recording name','Morning'],words,'The original speaker is heard');
    case 'Set recording language':
      return display(recordings,'form','Save recording changes',['Recording language','English'],['Recording name','Morning'],words,'The clip’s language is saved');
    case 'Listen to original WAV':
      return display(recordings,'wave','Listen to original WAV',['Prepared recording','Morning · 5.2 s'],['Original recording','morning.wav'],words,'The original take opens for comparison');
    case 'Use the checked clip':
      return display(capture,'list','Choose a reference',['Reference recording','Morning'],['Voice name',profile],words,'The checked source is ready to use');
    case 'Import selected ZIP':
      return display(library,'list','Import selected ZIP',['Voice ZIP file','alex-voices.zip'],['Import voices','1 voice · 2 recordings'],profile,'Import complete · View imported voices');
    case 'Choose location & export':
      return display(library,'list','Choose location & export…',['Export voices','Alex · Studio and Alex · Night'],['Save as','alex-voices.zip'],'2 profiles with their WAV recordings','The ZIP is saved');
    case 'Open the reading':
    case 'Add reference WAV':
      return display(review,'wave','Start audio review',['Generated WAV','alex-test.wav'],['Reference WAV','alex-morning.wav'],preview,'The two recordings are ready to check');
    case 'Mark what sounds wrong':
    case 'Save timestamped note':
      return display(review,'timeline','Save timestamped notes',['Start / end','00:09.10 → 00:09.85'],['Listening note','Two breaths in one pause'],'A single short breath sounds natural here.','The note stays on that interval');
    case 'Jump to flag':
      return display(review,'timeline','Jump to flag',['Automatic flag','Volume drop'],['Interval','00:02.80–00:03.45'],'The next round is about to begin!','The playhead moves to 00:02.80');
    case 'Check marked interval':
      return display(review,'wave','Check marked interval',['Selected interval','00:09–00:12'],['Expected words','the next round'],'Listen for the words underneath the background sound.','The listening evidence appears');
    case 'Suggest generation settings':
    case 'Compare a suggested change':
    case 'Bring a proposal here':
      return display(review,'form','Suggest generation settings',['Voice profile',profile],['Listening note','The last phrase rushes'],preview,'The proposed settings are ready to compare');
    case 'Compare the two takes':
    case 'Compare before saving':
      return display(review,'wave','Play marked interval with context',['Take A','Original · 1.00×'],['Take B','Trial · 0.95×'],preview,'Both takes play the same marked words');
    case 'YouTube / media':
      return display(media,'form','Upload audio or video',['Source',clip],['Suggested range','00:00–01:30'],'Two people are speaking in the studio.','The selected source is ready to analyse');
    case 'Choose the source':
      return display(['YouTube / media',['YouTube link','Upload audio or video'],'YouTube link'],'form','Paste video link',['Source','YouTube · One video'],['Link start time','00:20'],'00:20–01:50','The linked passage is ready to inspect');
    case 'Set range':
      return display(media,'timeline','Choose a different range',['Start','00:20'],['End','01:20'],'Skip the opening music and keep the conversation.','60 seconds of the source are selected');
    case 'Check audio tracks':
      return display(media,'wave','Check audio tracks and microphones',['Source',clip],['Audio track','2 · Microphone'],'Track 1 includes music. Track 2 carries the speaker.','The microphone track is selected');
    case 'Turn off automatic saving':
      return display(media,'form','Turn off automatic saving',['Source',clip],['Automatic saving','Off'],'Alex and a guest take turns in the clip.','New voices wait for review');
    case 'Install selected tools':
      return display(media,'meter','Install selected tools',['Transcription model','Base'],['Setup','Tools missing'],'Prepare the local tools for English speech.','Selected analysis tools are ready');
    case 'Choose source language':
      return display(media,'form','Choose source language',['Source language','English'],['Transcription model','Base'],words,'The import uses English');
    case 'Adjust grouping threshold':
      return display(media,'form','Adjust speaker grouping',['Speaker grouping threshold','Two similar voices'],['Analysis mode','Balanced'],'Listen to a turn from each speaker before regrouping.','The next analysis uses the new threshold');
    case 'Find clear speaking turns':
      return display(media,'timeline','Find voice samples',['Source',clip],['Range','00:20–01:20'],'00:22 Alex speaks · 00:31 guest replies','Clear turns appear in two groups');
    case 'Check what was saved':
    case 'Start with the result':
      return display(media,'list','Review samples',['Personas','2 speakers'],['Review status','1 sample needs review'],'Persona 1 · 00:22–00:28 · English','The sample awaiting review opens');
    case 'Check the speaker and words':
    case 'Rename speaker group':
      return display(media,'list','Rename speaker group',['Speaker group','Persona 1 → Alex'],['Candidate','00:22–00:28'],words,'Alex’s phrases share one speaker group');
    case 'Adjust clip boundary':
      return display(media,'timeline','Adjust clip boundary',['Start','00:16 → 00:17'],['End','00:24'],'The guest stops speaking one second before Alex starts.','The selection contains one voice');
    case 'Create light-cleanup version':
      return display(media,'wave','Create light-cleanup version',['Original','Alex · 6.0 s'],['Issue','Low background noise'],words,'Both versions are ready to hear');
    case 'Generate private voice test':
      return display(media,'wave','Generate private voice test',['Reference candidate','Alex · 00:22–00:28'],['Test language','English'],preview,'A fresh sentence is ready to play');
    case 'Keep the voices you want':
      return display(media,'list','Create selected voices',['Selected speaker','Alex'],['Reviewed sample','00:22–00:28'],words,'One voice is saved to My Voices');
    case 'Find the saved voice':
      return display(media,'list','Open in My Voices',['Saved voice',profile],['Source',clip],'1 accepted Everyday take','The saved profile card opens');
    case 'View all results and unused speech':
      return display(media,'timeline','View all results and unused speech',['Original imported audio',clip],['Unused sample','00:31–00:34 · overlap'],'Alex and her guest speak together here.','The unused phrase opens beside the source');
    case 'Download diagnostic report':
      return display(media,'list','Download diagnostic report',['Saved import',clip],['Processing history','Source → samples → profiles'],'The report lists processing stages.','The diagnostic file is ready');
    case 'Open saved import':
      return display(media,'list','Open saved import',['Saved imports on this computer',clip],['Import result','1 voice saved'],'00:20–01:20 · English','The earlier result and stage history open');
    default:
      return testAndStudioDemo(tourId,step,testing);
  }
}

function testAndStudioDemo(tourId:string,step:TourStep,testing:Place):ScreenDemo|null {
  const advancedStudio = ['studio-edit-advanced','studio-blocks','studio-timeline'].includes(tourId);
  switch (step.demo?.action ?? step.title) {
    case 'Check your scene and sound':
      return display(rehearsal,'list','Run OBS checks',['Program scene','Game night'],['Mic and game','Recording track 1'],'Both inputs are unmuted.','OBS audio routing is shown');
    case 'Record a quick rehearsal':
      return display(rehearsal,'meter','Start private recording',['OBS output','Off air'],['Length','30 seconds'],'Send a sample donation and speak into the mic.','Rehearsal in progress');
    case 'Review what came through':
      return display(rehearsal,'wave','Play recording',['Recording','Ready'],['Audio','Track 1'],'Listen for the mic, game, and alert.','Audio tracks can be switched without losing your place');
    case 'Try different words':
    case 'Save and try a sentence':
    case 'Try your new voice':
    case 'Check the updated sound':
    case 'Test a fresh sentence':
    case 'Write a short test':
      return display(sandbox,'form','Generate preview',['What would you like to test?','Text to speech'],['Voice profile',profile],preview,'The private preview starts generating');
    case 'Make the private recording':
      return display(sandbox,'meter','Generate preview',['Voice profile',profile],['Test language','English'],preview,'The generated reading is ready');
    case 'Listen to the new reading':
    case 'Play when ready':
      return display(sandbox,'wave','Play preview',['Voice profile',profile],['Preview','Ready'],preview,'The new sentence plays');
    case 'Compare recordings':
    case 'Check the result by ear':
      return display(sandbox,'wave','Compare with the Everyday recording',['Reference recording',take],['Generated preview',profile],preview,'Switch between the source and the new words');
    case 'Choose test language':
      return display(testing,'form','Choose test language',['Voice profile',profile],['Test language','Automatic → English'],preview,'The test uses English');
    case 'Choose Automatic':
      return display(sandbox,'list','Choose Automatic',['Speaking-style workflow','Automatic'],['Voice samples','Everyday · Excited'],'We are back from the break. Here we go!','The last phrase uses the excited take');
    case 'Choose fluent phrasing':
      return display(sandbox,'timeline','Choose fluent phrasing',['Speaking-style workflow','Automatic'],['Automatic phrasing','Fluent phrasing'],'We have time, take it easy, we will get there.','Three short phrases share one reading');
    case 'Restore missing spaces':
      return display(sandbox,'form','Restore missing spaces',['Text & pronunciation','Enabled'],['Received text','Thanksfor the stream!'],'Thanks for the stream!','The prepared text restores the missing space');
    case 'Express reactions as sounds':
      return display(sandbox,'form','Express reactions as sounds',['Received text','What a round! 😂'],['Text & pronunciation','Express reactions as sounds'],'What a round! [laughter]','The reaction becomes a vocal cue');
    case 'Load into test':
      return display(testing,'list','Load into test',['Processing presets','Game night'],['Saved options','Repair text · express reactions'],'Helloeveryone! 😂','The preset fills the test options');
    case 'Review this audio':
      return display(sandbox,'timeline','Review this audio',['Voice profile',profile],['Generated preview','alex-test.wav'],preview,'My Voices opens the generated WAV for review');
    case 'Enter a test donation':
    case 'Prepare a test result':
    case 'See how your rules handle it':
      return display(sandbox,'form','Test donation',['Test viewer','Lena'],['Amount','50 USD'],gift,'The private result shows the selected voice');
    case 'Change amount':
      return display(sandbox,'list','Test donation',['Amount','5 USD → 50 USD'],['Voice profile','Automatic'],gift,'The 50 USD alert rule is selected');
    case 'Set viewer tier':
      return display(sandbox,'list','Set viewer tier',['Viewer tier','Subscriber'],['Apply copied voice and overlay rules','On'],gift,'The subscriber rule matches');
    case 'Require review':
      return display(testing,'list','Test review policy',['Approval policy','Hold for a human'],['Message filters','Enabled'],'A message to check.','The test reports Held for review');
    case 'View analysis':
      return display(testing,'list','View analysis',['Received text','Thanksfor the stream'],['Prepared words','Thanks for the stream'],'Thanks for the stream','The repair appears in the analysis');
    case 'Choose who replies':
      return display(personas,'list','Choose a test persona',['Reply persona','Neutral test persona'],['Test language','English'],question,'The selected persona is ready to answer');
    case 'Match leading tag':
    case 'Ask a question':
      return display(testing,'form',step.title==='Ask a question'?'Generate reply':'Recognise leading action tags',['Leading tags','[q]'],['Action for this test','Question'],question,'The question action matches the leading tag');
    case 'Choose answer length':
      return display(personas,'form','Choose answer length',['Answer length','Fast concise'],['Test language','English'],question,answer);
    case 'Read the answer first':
      return display(personas,'form','Generate speech',['Reply persona','Neutral test persona'],['Voice profile',profile],answer,'The reply is available as private audio');
    case 'Try the picture or the voice':
    case 'Try the visual timing':
      return display(design,'overlay','Play visual preview',['Test viewer','Lena'],['Amount','50 USD'],gift,'The alert appears in the preview');
    case 'Try it with a voice':
      return display(design,'overlay','Play speech preview',['Preview speech','Ready'],['Visualizer','Reactive avatar'],gift,'The avatar reacts to the preview voice');
    case 'Choose visualizer':
      return display(design,'overlay','Choose visualizer',['Use appearance selected by voice rules','Off'],['Visualizer','Voice bars'],gift,'The bars move with the alert voice');
    case 'Set display duration':
      return display(design,'overlay','Play visual preview',['Preview display duration','8 s → 12 s'],['Text animation','Typewriter'],gift,'The alert stays on screen for 12 seconds');
    case 'Inspect full size':
      return display(design,'overlay','Inspect full size',['Overlay preview','Fit preview'],['Test viewer','Lena'],gift,'The alert is shown at its design size');
    case 'Generate the comparison':
      return display(sandbox,'wave','Generate comparison reading',['Review trial','Proposed settings'],['Voice profile',profile],preview,'The new take is linked to the review');
    case 'Open my usual sandbox':
      return display(sandbox,'form','Open my usual sandbox',['Current test','Review trial'],['Usual draft','Text to speech'],preview,'The usual private draft reopens');
    case 'Write what the voice should say':
      return display(editor,'form','Script editor',['Project name','City morning'],['Project voice',profile],sceneText,'Two sentences are in the script');
    case 'Choose the speaker':
      return display(editor,'list','Choose project voice',['Project name','City morning'],['Project voice',profile],sceneText,'Alex will read the script');
    case 'Make the reading':
    case 'Start with a generated reading':
      return display(editor,advancedStudio?'timeline':'wave',advancedStudio?'Compile timeline':'Generate voiceover',['Project voice',profile],['Script editor','2 sentences'],sceneText,'The voiceover is ready in Preview & export');
    case 'Rename project':
      return display(editor,'form','Rename project',['Project name','City morning'],['Project voice',profile],sceneText,'The draft uses the new project name');
    case 'Add video':
    case 'Prepare both parts':
      return display(editor,'timeline','Add video',['Video','morning.webm'],['Voiceover','Alex · 8.0 s'],sceneText,'The picture and voiceover share a timeline');
    case 'Include timed subtitles':
      return display(editor,'timeline','Generate voiceover',['Project voice',profile],['Include timed subtitles','On'],sceneText,'Voiceover and timed subtitles are ready');
    case 'Check how the script splits':
    case 'Change split method':
      return display(editor,'timeline','Subtitle blocks',['Split method','Punctuation'],['Script editor','2 sentences'],sceneText,'Two subtitle blocks appear');
    case 'Open Speaking styles':
      return display(editor,'wave','Speaking styles',['Project voice',profile],['Phrase','Here we go!'],'Good morning. Here we go!','The delivery plan marks the excited phrase');
    case 'Compile timeline':
      return display(editor,'timeline','Compile timeline',['Reuse unchanged sentence audio','On'],['Edited line','The city is already awake.'],'The sun is rising. The city is already awake.','The unchanged opening cue is reused');
    case 'Check the picture and words':
    case 'Check the reading':
      return display(output,'timeline',advancedStudio?'Play timeline':'Listen to voiceover',['Voiceover','Alex · 8.0 s'],['Playhead','00:04.0'],'The city is waking up.','The current caption follows the voice');
    case 'Export VTT':
      return display(output,'list','VTT',['Caption file','morning.vtt'],['Cue 2','00:03.8 → 00:08.0'],'The city is waking up.','The web captions are ready to save');
    case 'Download the files':
      return display(output,'list',advancedStudio?'WAV':'Download audio (WAV)',['Voiceover','morning.wav'],['Timed subtitles','morning.srt'],sceneText,'The project audio is downloaded');
    case 'Lower background audio':
      return display(output,'meter','Adjust clip, background audio & subtitles',['Original audio','65% → 20%'],['Voiceover',profile],sceneText,'The narration stands above the background');
    case 'Resume previous export':
      return display(output,'meter','Resume previous export',['Project','City morning'],['Video export','Pending'],'morning.mp4','The saved export status reopens');
    case 'Save the finished video':
      return display(output,'meter','Export voiceover video',['Video','morning.webm'],['Voiceover','morning.wav'],sceneText,'Download MP4 becomes available');
    default:
      return null;
  }
}
