import type {Tour,TourStep,TourVisual} from './types';
import type {ScreenDemo} from '@/components/tours/screen-demo-types';

// Each chapter pairs an actual control with a fictional input and an illustrated result.
// The lightweight navigation resolver imports none of this data.
type Frame=readonly [visual:TourVisual,title:string,instruction:string,action:string,input:string,value:string,result:string,example:string];
type Story={title:string;surface:string;tabs:string[];active:string;frames:readonly [Frame,Frame,Frame]};
const options=['Voice & delivery','Text & pronunciation','Message filters','Persona & actions','Approval policy','Donation details'];
const story=(title:string,surface:string,tabs:string[],active:string,...frames:[Frame,Frame,Frame]):Story=>({title,surface,tabs,active,frames});
const option=(title:string,active:string,...frames:[Frame,Frame,Frame])=>story(title,'Private test options',options.filter(item=>item===active||!['Donation details','Persona & actions'].includes(item)),active,...frames);
const packageModes=['Export voices','Import voices'];
const chantModes=['Repeat the lead','Double one voice','Crowd in unison','Leader and response'];
const chant=(title:string,mode:string,...frames:[Frame,Frame,Frame])=>story(title,'Arrange a chant or crowd',chantModes,mode,...frames);
const stories:Record<string,Story>={
  'sandbox-chant-repeat':chant('Repeat a chant on the beat','Repeat the lead',
    ['wave','Hear the original phrase','Play Dry lead. Choose a short phrase with a clear ending so you can hear the repeat.','Play dry lead','Lead phrase','One more time!','Original phrase','One more time!'],
    ['timeline','Time the repeat','Set Pulse (BPM). A lower pulse spaces the beats farther apart. The repeat starts on the next beat after the lead finishes.','Set pulse','Pulse (BPM)','100','Next beat','One more time! · One more time!'],
    ['play','Keep the repeated performance','Choose Prepare mix, play Arranged mix, then download the stereo WAV if the timing works.','Download stereo WAV','Arranged mix','Two phrases','Stereo file','mymio-repeat.wav']),
  'sandbox-chant-double':chant('Widen one performance','Double one voice',
    ['wave','Start with one steady take','Play Dry lead and listen to its centre. Double one voice builds from that single performance.','Play dry lead','Lead','Together!','Centred voice','Together!'],
    ['route','Hear the two layers','Select Double one voice and choose Prepare mix. Two quieter copies enter slightly apart on the left and right.','Prepare mix','Centred lead','Together!','Stereo layers','Left double · lead · right double'],
    ['play','Compare the width','Alternate Dry lead and Arranged mix. Use Download stereo WAV to keep the wider reading.','Play arranged mix','Compare','Dry lead / stereo','Wider performance','mymio-double.wav']),
  'sandbox-chant-unison':chant('Bring several voices in together','Crowd in unison',
    ['capture','Gather matching takes','Choose one to three WAV or MP3 performances of the same words at a similar pace. Trim leading silence on each file before importing.','Choose backing voices','Backing voices','alex.wav · casey.wav','Two independent takes','We play together!'],
    ['route','Place the crowd around the lead','Prepare the mix. The lead stays centred while backing voices join it across the stereo field.','Prepare mix','Phrase','We play together!','Together in stereo','Alex · lead · Casey'],
    ['wave','Check the entrances','Listen to the first syllable of Arranged mix. If a voice comes in late, adjust its source take and prepare the mix again. Download the take you prefer.','Download stereo WAV','Arranged mix','Three voices together','Crowd file','mymio-unison.wav']),
  'sandbox-chant-response':chant('Build a call and response','Leader and response',
    ['capture','Prepare the answering line','Use a dry lead that asks or calls. Choose one to three backing WAV or MP3 takes that answer the call.','Choose backing voices','Leader','Who is with us?','Crowd answer','We are!'],
    ['timeline','Leave space for the answer','Set the pulse. The lead finishes first and the backing voices answer together on the next beat.','Set pulse','Pulse (BPM)','110','Call then answer','Who is with us? · We are!'],
    ['play','Check and save the exchange','Choose Prepare mix and play Arranged mix. Adjust the pulse if needed, then download the stereo WAV.','Download stereo WAV','Arrangement','Leader and response','Finished exchange','mymio-response.wav']),
  'voices-import-listening-check':story('Confirm an imported voice by ear','Listening check',['Imported voice'],'Imported voice',
    ['wave','Check the source against its words','Play Reference recording and follow the exact transcript. Listen for one intended speaker and check that the language is correct.','Play reference','Transcript','Hi, here we go!','Reference heard','English · One speaker'],
    ['play','Test an unfamiliar sentence','Open a new speech test in another tab, generate a fresh sentence and listen. Return to this dialog and compare the voice.','Open a new speech test','Fresh sentence','We will play later.','New reading','We will play later.'],
    ['inspect','Record your listening decision','Tick each check you verified. Confirm this voice is ready records the approval. Choose Keep pending if anything still needs attention.','Confirm this voice is ready','Listening checks','Voice · words · language','Listening approved','Ready to use']),
  'voices-media-youtube':story('Choose a passage from YouTube','YouTube / media',['YouTube link','Upload audio or video'],'YouTube link',
    ['connect','Paste one video link','Paste a YouTube video or Short into YouTube video link. A timestamp in the shared link selects the starting point.','Paste video link','Start at','00:20','Linked recording','Conversation begins at 00:20'],
    ['timeline','Keep the passage focused','Open Choose a different range when needed. Select up to 90 seconds for a first pass, or up to six minutes for a longer conversation.','Choose a different range','Source range','00:20–01:20','One-minute passage','Two speaking turns'],
    ['inspect','Check the extracted speakers','Start the import and wait for Check results. Play each suggested recording and test saved voices with a fresh sentence.','Check results','Speaker group','Persona 1','Suggested recording','One speaker · English']),
  'voices-review-upload':story('Review a generated WAV file','Review generated audio',['Upload generated WAV','Use ready sandbox preview'],'Upload generated WAV',
    ['storage','Choose the generated reading','Use Generated speech WAV to choose the exact file where you heard the problem. Add the original cloning reference WAV if you have it.','Choose generated WAV','Generated reading','reading.wav','Optional comparison','everyday.wav'],
    ['edit','Give the reading context','Set the language and enter the text you expected to hear. Choose the corresponding saved voice when you want to test a settings proposal later.','Enter expected text','Language','English','Expected sentence','Hello everyone!'],
    ['timeline','Open the listening review','Choose Start audio review. Play the recording and mark the interval where the sound differs from what you expected.','Start audio review','Interval','00:03.10–00:04.00','Listening note','Long pause before “everyone”']),
  'sandbox-options-voice':option('Try a different delivery','Voice & delivery',
    ['route','Pick the recording workflow','Natural uses the primary recording. Automatic can match phrases to additional recorded styles.','Choose Automatic','Speaking-style workflow','Automatic','Two phrases to analyse','Really? That is brilliant!'],
    ['settings','Try a pace and quality','Override the saved speaking speed for this test. Set Speech quality to compare a fast preview with the balanced reading.','Set test speaking speed','Test speaking speed','0.95×','Private speed override','Fast preview · 16 steps'],
    ['wave','Listen to the draft','Choose Done, generate the speech and compare this reading with the same words at the original speed.','Generate preview','Message','Really? That is brilliant!','Private voice reading','Really? That is brilliant!']),
  'sandbox-options-reading':option('Repair writing before speech','Text & pronunciation',
    ['edit','Restore spelling and spaces','Turn on Prepare text before speech. Enable missing language characters and missing spaces for the selected language.','Restore missing spaces','Received text','Helloeveryone!','Prepared message','Hello everyone!'],
    ['route','Choose how symbols sound','Choose whether punctuation sets pauses or is read aloud. Emoticons can also be kept, skipped or expressed in speech.','Use for pauses and delivery','Punctuation','Really? Well done!','Question then emphasis','Really? Well done!'],
    ['inspect','Check a pronunciation','Under Custom pronunciations, enter the written term and the spoken replacement. Run a private test and inspect the prepared words.','Add pronunciation','Written term','GG','Spoken replacement','gee gee']),
  'sandbox-options-filters':option('Test the message filters','Message filters',
    ['edit','Enter the words to filter','Enable Apply message filters. Enter a banned word, then choose whether a match removes the wording or blocks the whole message.','Remove the matching wording','Banned word','spoiler','Matching word removed','Thanks for the stream!'],
    ['settings','Check selected symbols','Choose Block listed symbols or Allow only listed symbols, then enter the symbols for that rule.','Block listed symbols','Filtered symbols','#','Symbol rule set','#'],
    ['inspect','Read the private result','Close options and try a message containing the word or symbol. Check the result before deciding whether to keep these rules.','Test donation','Received text','spoiler Thanks for the stream!','Prepared message','Thanks for the stream!']),
  'sandbox-options-persona':option('Direct a private persona reply','Persona & actions',
    ['route','Enable the test persona','Turn on Generate an AI reply in this test. Choose a persona and an available reply model, or keep the language assignment.','Select a persona','Test persona','Neutral test persona','Reply model assigned','English · Fast concise'],
    ['edit','Give a tag its own instruction','Enable leading action tags. Under Customise action tags and prompts, select the action and edit its tag or extra instructions.','Edit action prompt','Action tag','[q]','Question instruction','Answer in one short sentence.'],
    ['play','Ask the tagged question','Choose Done and start the message with the tag. Generate a reply, read it, then choose Generate speech if you want to hear it.','Generate reply','Question','[q] What are we playing?','Private answer','Today we play together!']),
  'sandbox-options-review':option('Rehearse an approval decision','Approval policy',
    ['settings','Choose who checks a message','Select Off, Hold for a human or Local AI review with human fallback. This policy applies to the current test.','Hold for a human','Review policy','Hold for a human','Review before playback','Alex · 10 USD'],
    ['connect','Choose an available reviewer','With Local AI review selected, choose a ready model or use the automatic reviewer for the test language.','Select review model','Review model','Automatic reviewer for this language','Review route selected','English donation'],
    ['queue','See the decision','Use Done and run a test. A result marked Would wait for human approval shows how the message would be handled live.','Test donation','Result','Would wait for human approval','Review reason visible','Waiting for a human decision']),
  'sandbox-options-donor':option('Test who sent the donation','Donation details',
    ['edit','Create a test contribution','Enter a viewer name, amount and currency. The same message can behave differently on either side of an amount rule.','Set amount','Amount','10.00','Test contribution','Alex · 10 USD'],
    ['route','Try the rule boundary','Test once below your threshold and once at it. In Advanced view, Viewer tier lets you rehearse rules for a particular audience group.','Compare amounts','Donation rule','10 USD','Two sides of the threshold','9.99 USD / 10.00 USD'],
    ['design','See which alert wins','Choose Done and Test donation. Check the selected voice and open the overlay preview to see the matching appearance.','Open overlay preview','Viewer','Alex · 10 USD','Matched alert','Thanks for the stream!']),
  'voices-media-upload':story('Find speakers in a local file','YouTube / media',['YouTube link','Upload audio or video'],'Upload audio or video',
    ['storage','Choose the local recording','Use the audio or video file picker. Check the displayed filename before starting analysis.','Choose file','Media file','conversation.mp4','Local media selected','conversation.mp4'],
    ['timeline','Select the useful passage','Inspect the recording to choose its audio track and range. The first 90 seconds are the default. A selection can run up to six minutes.','Choose a different range','Range','00:20–01:20','Conversation selected','00:20–01:20'],
    ['wave','Check each voice','Start the import. Listen to the grouped samples and check each transcript. Ready voices can be opened from the result.','Find voice samples','Speakers','Persona 1 · Persona 2','Two speaker groups','Alex speaks · guest replies']),
  'voices-record-microphone':story('Record a microphone take','Add a voice',['Record microphone','Upload WAV','YouTube / media'],'Record microphone',
    ['capture','Start a quiet take','Choose Record your voice. Allow microphone access if asked, then speak one short sentence in your normal voice.','Record your voice','Microphone','Ready','Recording started','Hello, we are starting a new round.'],
    ['wave','Finish and listen','Choose Stop recording after the sentence. Play the clip and check it contains one clear voice from beginning to end.','Stop recording','Recording','5.2 seconds','Complete take','Hello, we are starting a new round.'],
    ['storage','Save its words','Enter exactly what you said, choose the language, name the take and save it. Continue to voice profile to use it.','Save recording','Recording name','Alex · Everyday','Saved recording','Hello, we are starting a new round.']),
  'voices-upload-wav':story('Use a WAV as your recording','Add a voice',['Record microphone','Upload WAV','YouTube / media'],'Upload WAV',
    ['capture','Choose one WAV','Drag a WAV file into the upload box or choose it from disk. A clean 3–10 second clip of one person is a good starting point.','Choose WAV file','File','alex-everyday.wav','One take loaded','alex-everyday.wav'],
    ['edit','Match the transcript','Listen to the file and enter the exact words spoken, including any repetitions. Set the recording language.','Enter the exact words','Transcript','Hello, welcome to the channel!','English transcript','Hello, welcome to the channel!'],
    ['storage','Keep the take','Name the recording and save it. Choose Continue to voice profile to select it as the reference.','Save recording','Recording name','Alex · Everyday','Recording available','alex-everyday.wav']),
  'voices-review-preview':story('Review a ready preview','Review generated audio',['Upload generated WAV','Ready preview'],'Ready preview',
    ['wave','Bring in the existing take','Use the ready sandbox preview or persona take. The review brings across its generated audio and available generation context.','Use ready preview','Generated preview','alex-preview.wav','Preview linked','Hello, welcome to the channel!'],
    ['inspect','Check the original context','Review the script, language and voice before starting. Add an original cloning reference if you have one.','Start audio review','Expected text','Hello, welcome to the channel!','Signal checks','alex-preview.wav'],
    ['timeline','Mark the problem you heard','Listen to the generated audio and save a timestamped issue. Compare the proposal privately before using it for a voice.','Save timestamped notes','Issue interval','00:04.20–00:04.85','Listening note saved','The final word gets too quiet.']),
  'voices-package-export':story('Export voices to a ZIP','Voice packages',packageModes,'Export voices',
    ['inspect','Choose the profiles to include','Tick each saved voice you want to share. Each profile brings its references, transcripts, speaking styles and generation settings.','Select voices','Voices selected','Alex · Host','Export selection','2 profiles · 3 recordings'],
    ['storage','Choose where the ZIP goes','Choose the export action. Where supported, the Save dialog lets you pick a folder and name. Otherwise use the browser download.','Export selected voices','Package name','show-voices.zip','ZIP prepared','Voice settings and WAV files'],
    ['inspect','Check delivery','Wait for the export status. If the local ZIP was prepared but saving was interrupted, use the offered save or download action.','Save ZIP','Export status','Prepared','Saved copy','show-voices.zip']),
  'voices-package-import':story('Bring voices back from a ZIP','Voice packages',packageModes,'Import voices',
    ['storage','Choose a Mymio voice package','Select the ZIP that contains Mymio voice settings and their WAV recordings.','Choose voice ZIP','File','show-voices.zip','Package selected','show-voices.zip'],
    ['route','Import the profiles','Start the import and follow the status while the package is checked. Read the result before retrying a failed transfer.','Import selected ZIP','Package contents','2 voice profiles','Import result','2 voices available'],
    ['play','Listen to an imported voice','Choose View imported voices. Open its reference recording or Test voice to check the new library entry.','View imported voices','Imported voice','Alex · Host','Library entry','Hello, welcome to the channel!']),
  'sandbox-character-browser':story('Choose a character for a private reply','Sandbox characters',['Personas'],'Personas',
    ['inspect','Find a character','Search by name or vibe, then select a card to read its strengths and rough edges.','Search test personas','Search','competitive','Matching characters','Competitive commentary'],
    ['edit','Check the personality in your language','Expand Inspect the translated prompt and choose a language. This previews how the character is described.','Preview prompt language','Language','English','Translated prompt','Keep it short and playful.'],
    ['route','Use it in your next question','Choose Use on the character card. Back in Personas, type a question and generate a private reply.','Use character','Private question','[q] What are we playing?','Test persona chosen','Back to the game!']),
  'sandbox-message-examples':story('Try a sample message or vocal sound','Examples & vocal sounds',['Message examples'],'Message examples',
    ['edit','Start with a familiar sentence','Use a sample sentence to fill the message in the test language. Edit it before running the test.','Use a sample sentence','Language','English','Message filled','Hello everyone!'],
    ['edit','Exercise text repair','Choose Typos & emotes or Words & symbols to try a message with a deliberate spelling or filtering challenge.','Typos & emotes','Test example','Helloeveryone! :)','Repair example','Hello everyone!'],
    ['wave','Hear an expressive example','Choose Expressive speech. Edit the sample, then generate a private reading to hear the expression.','Expressive speech','Language','English','Expressive example','That was brilliant!']),
  'sandbox-overlay-appearance':story('Design the private overlay preview','Overlay appearance',['Overlay preview'],'Overlay preview',
    ['design','Choose the design source','Keep the appearance selected by voice rules, or turn it off to edit a separate design for this preview.','Use a custom appearance','Appearance','Private preview','Editable design','Alex · 10 USD'],
    ['design','Stage the message','Pick a visualizer, avatar and typography. Change the entry, text and exit animations to see how the alert reads.','Choose text animation','Typography','Kinetic reveal','Word reveal','Thanks for the stream!'],
    ['timeline','Set its time on screen','Set the preview display duration, choose Done and play the visual preview. Listen with preview speech to check the timing.','Play visual preview','Display duration','8 seconds','Timed overlay','Thanks for the stream!']),
  'sandbox-analysis-receipt':story('Read the private speech analysis','Speech analysis',['Speech sandbox'],'Speech sandbox',
    ['inspect','Check the outcome','Read the test status and speech readiness. A held result identifies the review rule that would apply on stream.','Read result','Received','Helloeveryone!','Analysis complete','English · Private test'],
    ['edit','Compare the wording','Expand Analysis & delivery details to compare what arrived, what appears on screen and what is sent to speech.','Compare prepared words','Received text','Helloeveryone!','Words sent to speech','Hello everyone!'],
    ['storage','Keep the test evidence','Use Download test report inside the details to keep the report, then close the dialog to return to the same test.','Download test report','Private analysis','Completed','Report saved','Test stages and prepared words']),
  'sandbox-processing-presets':story('Reuse processing options in a private test','Processing presets',['Speech sandbox','Presets'],'Presets',
    ['inspect','Choose a saved preset','Select a preset and inspect its saved options. Check the voice, text repair, moderation and overlay choices before loading.','View every saved option','Preset','Game night','Settings revealed','English · Typo repair on'],
    ['settings','Load it into this test','Use the load action to copy those settings into the current sandbox draft. Test the same message to compare the result.','Load into sandbox','Current test','Donation','Preset in draft','Hello everyone!'],
    ['storage','Keep a reusable setup','Save current options as a new named preset to use it again. Applying the preset to Live is a separate action in Streamer.','Save preset','Preset name','Game night','Reusable preset','Game night']),
  'voices-generation-defaults':story('Adjust a saved voice’s generation defaults','Voice settings',['Voice settings'],'Voice settings',
    ['settings','Make one audible change','Set speaking speed or change a generation option. Listen for the effect of that change on familiar words.','Set speaking speed','Speaking speed','0.95×','Draft updated','Alex · Everyday'],
    ['wave','Compare readings','Use the comparison controls to audition the same words privately. Check both the sound of the voice and the pronunciation.','Generate comparison','Script','Are we ready?','Comparison readings','Are we ready?'],
    ['storage','Keep the version you prefer','Save settings to use the new defaults for future speech. Restore defaults in draft lets you review a reset before saving.','Save settings','Saved voice','Alex','Voice defaults saved','Alex · 0.95×']),
};

const presetEditor=(
  mode:'create'|'edit'|'rename',title:string,action:string,first:Frame,second:Frame,
)=>story(title,'Processing preset',['Presets'], 'Presets',first,second,
  ['storage','Save the definition','Save the preset, then load it into a sandbox test or apply it in Streamer when you are ready.',action,'Preset name','Game night','Saved preset',mode==='rename'?'Updated name in library':'Option set available in the library']);
stories['processing-preset-create']=presetEditor('create','Save a new processing preset','Save preset',
  ['edit','Name this setup','Choose a short name that identifies the language or type of alert, then add a description.','Name preset','Preset name','Game night','New preset','English donations with text repair'],
  ['settings','Review the options it contains','Open the option groups for voice, processing and overlay delivery. Check the copied settings before saving.','Review options','Language','English','Settings included','Restore missing language characters']);
stories['processing-preset-edit']=presetEditor('edit','Edit a processing preset','Save preset changes',
  ['inspect','Find the option to update','Read the name and description to confirm the selected preset. Expand the group containing the setting you want to change.','Review preset','Selected preset','Game night','Existing options','Text processing'],
  ['settings','Change the saved rule','Adjust the setting in the editor. Use the same test message after loading to hear or see the difference.','Adjust processing option','Missing spaces','Enabled','Edited option','Hello everyone!']);
stories['processing-preset-rename']=presetEditor('rename','Rename a saved preset','Save name',
  ['inspect','Check the selected preset','Read the current name to make sure you have the preset intended for this stream.','Check preset','Current name','English v2','Selected preset','English v2'],
  ['edit','Give it a useful name','Enter a name that describes when to use these options. The description can include the voice or language.','Edit preset name','New name','Game night','Updated label','Game night']);

// These IDs come from the audio review issue catalog. Use the real category
// and card labels in the demo, with a different example of the sound to hear.
const reviewCases=[
  ['timing','Gaps, timing and joins','Gap is too long','00:03.10–00:04.00','There is a long gap inside the phrase.','Keep the pause after the comma.','timeline'],
  ['words','Words, pronunciation and language','Missing words or syllables','00:06.30–00:07.60','The word “together” disappears.','Say “play together” in full.','edit'],
  ['artifacts','Artifacts and distortion','Click or pop','00:02.36–00:02.52','There is a click at the join.','Join the two words smoothly.','wave'],
  ['tone','Tone, pitch and intonation','Too flat or monotonous','00:03.00–00:05.00','The question stays on one pitch.','Lift the pitch on “really?”.','wave'],
  ['expression','Emotion and expression','Wrong emotion','00:05.20–00:06.80','The celebration sounds indifferent.','Sound excited on “brilliant!”.','wave'],
  ['loudness','Volume, clipping and channels','Audio is too quiet','00:07.10–00:08.20','The last phrase drops away.','Keep its level close to the previous phrase.','inspect'],
  ['background','Background sounds and other voices','Possible background music','00:00.30–00:02.00','Music is audible beneath the words.','Keep only the speaker in this passage.','wave'],
  ['reactions','Breaths, laughter and emotes','Double breath','00:09.10–00:09.85','Two breaths surround one pause.','Keep one natural breath.','timeline'],
  ['identity','Reference and voice consistency','Voice identity drifts','00:04.70–00:06.40','The speaker changes halfway through the line.','Match the Everyday reference throughout.','wave'],
] as const;
for(const [id,category,issue,time,heard,wanted,visual] of reviewCases){
  stories['voices-review-'+id]=story('Mark '+category.toLowerCase(),'Review generated audio',[category],category,
    [visual,'Listen for '+issue.toLowerCase(),'Play the generated WAV. Listen to the passage in context, then mark the start and end of the part you want to discuss.','Mark the interval','Interval',time,'Selected passage',heard],
    ['inspect','Choose the matching issue','In '+category+', select '+issue+'. Set how noticeable the issue is in this particular passage.','Select issue','Issue',issue,'Issue selected',time],
    ['edit','Save what you want to hear','Describe the expected sound in Your listening note and choose Save timestamped notes. The note becomes evidence for a settings proposal.','Save timestamped notes','Listening note',wanted,'Saved listening note',wanted]);
}

const kind:Record<TourVisual,ScreenDemo['kind']>={capture:'wave',wave:'wave',edit:'form',route:'list',queue:'list',
  design:'overlay',connect:'form',inspect:'list',timeline:'timeline',storage:'list',play:'wave',settings:'form'};
function toStep([visual,title,instruction,action,input,value,result]:Frame):TourStep {
  return {visual,title,instruction,from:input,to:result,demo:{action,before:value,after:result}};
}
export function creationSubtour(id:string|null):Tour|null{
  const data=id&&stories[id];
  if(!data||!id)return null;
  return {id,title:data.title,steps:[toStep(data.frames[0]),toStep(data.frames[1]),toStep(data.frames[2])]};
}
export function creationSubtourDemo(id:string,step:TourStep):ScreenDemo|null{
  const data=stories[id];
  const frame=data?.frames.find(item=>item[1]===step.title);
  if(!frame)return null;
  const [visual,title,,action,label,value,result,example]=frame;
  return {surface:data.surface,tabs:data.tabs,activeTab:data.active,kind:kind[visual],fields:[{label,value}],action,result,example,
    frames:[title,action,result]};
}
