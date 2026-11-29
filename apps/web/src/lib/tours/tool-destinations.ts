import type {Tour,TourVisual} from './types';

type Frame=[visual:TourVisual,title:string,instruction:string,action:string,label:string,value:string,result:string];
type Story={title:string;surface:string;tabs:string[];active:string;frames:readonly [Frame,Frame,Frame]};
const catalogTabs=['All weights','Ready choices','On this device','Ready to download','Needs review','Unavailable'];
const datasetTabs=['Record short clips','Upload WAV files','Import a long recording'];
const studioTabs=['Edit project','Preview & export'];
const catalog=(title:string,active:string,frames:Story['frames']):Story=>({title,surface:'Speech models',tabs:catalogTabs,active,frames});
const editor=(title:string,surface:string,active:string,frames:Story['frames']):Story=>({title,surface,tabs:studioTabs,active,frames});

// Fixed examples only. The guide can show an install, render, or file selection
// without accessing the actual library, project text, microphone or network.
export const toolStories:Record<string,Story>={
  'training-record':{title:'Record a clean training take',surface:'Your recordings',tabs:datasetTabs,active:'Record short clips',frames:[
    ['edit','Choose words in your language','Set Training language to the language you will speak. Read through a starter prompt before turning on the microphone.','Choose a prompt','Training language','English','Prompt ready to read'],
    ['capture','Record one complete prompt','Choose Record beside that prompt. Allow microphone access if asked, read the whole line once, then choose Stop.','Record, then Stop','Microphone level','One speaker','New recorded take'],
    ['wave','Check the exact words','Listen to the take and edit its transcript if you said different words. Add the recording, then use another prompt for variety.','Add recording','Transcript','We are starting earlier today.','One transcribed take'],
  ]},
  'training-upload':{title:'Build a dataset from short WAV files',surface:'Your recordings',tabs:datasetTabs,active:'Upload WAV files',frames:[
    ['capture','Choose the clips','Choose individual WAV files or a folder of short clips from the same speaker. Set Training language to the language spoken.','Choose folder','Folder','Alex / English','alex-01.wav · alex-02.wav'],
    ['edit','Match text to each take','A text file with the same filename supplies the transcript. Listen to the take and correct its exact words before adding it.','Review transcript','alex-01.txt','We will return here tomorrow.','alex-01.wav + matching text'],
    ['queue','Select the saved clips','Add the transcribed samples, select the recordings you want and check the readiness message before continuing.','Choose recordings','Selection','3 transcribed clips','Training setup'],
  ]},
  'training-aligned-import':{title:'Slice a recording at its transcript times',surface:'Import an aligned recording',tabs:datasetTabs,active:'Import a long recording',frames:[
    ['capture','Choose the long recording','Give the session a name and select its uncompressed PCM WAV. Choose the training language above.','Select WAV','Recording','morning.wav','Morning reading · English'],
    ['timeline','Pair the timed words','Choose Aligned SRT or JSON manifest. Each time range needs to contain one complete spoken phrase and its exact transcript.','Add timed transcript','morning.srt','00:04–00:10 · Hello everyone.','Clip boundaries supplied'],
    ['wave','Listen to the slices','Import the training recording, then open its clips under Imported datasets and review each boundary before using the dataset.','Review clips','Selected clip','00:04–00:10','Hello everyone.'],
  ]},
  'models-availability-all':catalog('Compare every weight in your search','All weights',[
    ['inspect','Show every availability state','All weights includes installed, downloadable and unverified variants. A language or repository search still narrows this list.','Choose All weights','Language','Polish','All matching Polish variants'],
    ['storage','Compare the individual weights','Read each weight’s status and size. Open Model details to check the filename, required files and evidence for that particular variant.','Open Model details','Listing','One repository · multiple weights','Individual package details'],
    ['route','Narrow the list when ready','Choose On this device for a local model or Ready to download for an installable package. Your language and search stay selected.','Choose On this device','Availability','Installed matches','Local packages in this search'],
  ]),
  'models-availability-usable':catalog('Choose an available speech weight','Ready choices',[
    ['inspect','Find a usable match','Ready choices groups installed models and weights that are ready to download. Use the language field to narrow the list.','Choose Ready choices','Language','Polish','Usable Polish matches'],
    ['storage','Read the install state','On-device weights already have their files. For a download, check its size and required files in Model details.','Read model status','OmniVoice','On this device','Local package ready'],
    ['route','Continue with a usable weight','Use an installed package for a voice, or finish its download before opening My Voices.','Open My Voices','Local package','OmniVoice','Voice setup'],
  ]),
  'models-availability-installed':catalog('Use a model already on this computer','On this device',[
    ['storage','Find local weights','On this device displays packages marked as installed. The language and search choices still apply.','Choose On this device','Availability','Installed','Local speech packages'],
    ['inspect','Open the installed package','Open Model details to identify the selected weight, its licence and its listed language coverage.','Open Model details','Package','OmniVoice','Installed package details'],
    ['play','Hear the voice locally','Select an installed package when creating a voice and test a short sentence in the sandbox.','Test a voice','Sample sentence','We will be right back.','Private voice preview'],
  ]),
  'models-availability-downloadable':catalog('Prepare a downloadable package','Ready to download',[
    ['inspect','Choose a verified package','Ready to download lists compatible packages available for installation. Check that your chosen language appears in the listing.','Choose Ready to download','Language','Polish','Compatible packages'],
    ['storage','Inspect the download','Open Model details for the files, size, revision and licence. Compare the size with your available disk space.','Review required files','Package contents','Weights + tokenizers','Required files identified'],
    ['queue','Follow the installation','Choose Download on the desired weight and follow its status until the package is installed.','Download weight','Installation','Waiting to download','Installed on this device'],
  ]),
  'models-availability-review':catalog('Check a weight that needs review','Needs review',[
    ['inspect','Read the review reason','Open a weight that needs review. Read its compatibility result to find missing evidence, files or access requirements.','Open Model details','Weight status','Needs review','Compatibility checklist'],
    ['connect','Check compatible files','When Check compatibility is available, run it to inspect the source configuration and tokenizer information.','Check compatibility','Source metadata','Configuration and tokenizer','File evidence returned'],
    ['route','Choose the next action','A verified match can become downloadable. For a remaining issue, read the reason or choose another ready weight.','Review result','Example outcome','Tokenizer still missing','Choose a ready alternative'],
  ]),
  'models-availability-unavailable':catalog('Understand an unavailable weight','Unavailable',[
    ['inspect','Locate the exact weight','The Unavailable filter lists weights the local engine cannot currently use. Open the details for the specific file.','Open Model details','Weight status','Unavailable','Reason for this weight'],
    ['connect','Compare the requirements','Read the architecture and required files. The model card explains what runtime the author intended.','Inspect requirements','Example architecture','Different speech engine','Local runtime mismatch'],
    ['route','Return to usable choices','Keep the language filter, then choose Ready choices to find an installed or downloadable alternative.','Choose Ready choices','Language','Polish','Compatible alternatives'],
  ]),
  'models-browse-languages':{title:'Find weights by spoken language',surface:'Browse languages',tabs:['Your seven favorites','All indexed languages'],active:'All indexed languages',frames:[
    ['inspect','Find a language','Search by language name or code. Your seven favorites stay together above the wider index.','Search languages','Search','pl','Polish · PL'],
    ['settings','Explore the index','Browse all languages reveals the other indexed entries. Each language count refers to listed variants.','Browse all languages','Language index','Search by name or code','Matching languages'],
    ['route','Use the selection','Choose a language to close the picker and show matching weights. Read each individual weight’s availability.','Choose Polish','Selected language','Polish','Filtered catalog'],
  ]},
  'models-add-link':{title:'Add a weight from Hugging Face',surface:'Add a model from a link',tabs:['Add model'],active:'Add model',frames:[
    ['connect','Paste the model link','Paste the Hugging Face repository or a supported weight link into the model link field.','Enter model link','Hugging Face','k2-fsa/OmniVoice','Source selected'],
    ['inspect','Find the files','Choose Find model weights to examine the repository. Read the task status or retry if the source cannot be checked.','Find model weights','Source','Weights and configuration','Source check complete'],
    ['storage','Review the matches','The library focuses the matching variants. Review availability and size before starting a download.','Review matched weights','Focused listing','OmniVoice','Weight details'],
  ]},
  'models-catalog-tools':{title:'Refresh and verify the model catalog',surface:'Catalog tools',tabs:['Catalog tools'],active:'Catalog tools',frames:[
    ['connect','Refresh indexed sources','Refresh model list checks the model sources. A partial run can offer Continue discovery.','Refresh model list','Saved index','Last source page checked','Updated source index'],
    ['inspect','Check matching weights','In Advanced view, Check matching weights examines unchecked variants for the current language and search.','Check matching weights','Matching sources','Unchecked variants','Compatibility evidence'],
    ['queue','Read the index result','View Model index activity and source status when a run is available. A partial result lists sources that need another check.','Read source status','Example status','One source pending','Continue discovery'],
  ]},
  'models-weight-details':{title:'Inspect a specific speech weight',surface:'Model details',tabs:['Model details'],active:'Model details',frames:[
    ['inspect','Identify the file','Check the filename, size, language coverage and licence for this exact variant.','Inspect selected weight','Model','OmniVoice','Package details'],
    ['storage','Check required files','Expand Required files and compatibility to see the architecture, text tokenizer, audio decoder, configuration and revision.','Open required files','Text tokenizer','tokenizer.json','Package requirements'],
    ['connect','Read the source evidence','Follow Model card for the publisher’s language and licensing details. Return to the library to install an eligible weight.','Open model card','Publisher','k2-fsa/OmniVoice','Source information'],
  ]},
  'studio-script-editor':{title:'Write the words for your voiceover',surface:'Script editor',tabs:['Script editor','Subtitle blocks'],active:'Script editor',frames:[
    ['edit','Write the narration','Enter the exact words the project voice should say. Include names and punctuation as you want them read.','Write script','Script','The city is waking up.','First line of narration'],
    ['timeline','Shape a phrase','Read the draft aloud and adjust a sentence break or comma. Advanced view lets you inspect the resulting subtitle blocks.','Edit the sentence','Text','Good morning, everyone!','Revised script'],
    ['route','Take the draft to your narrator','Choose Next: choose your voice. Your script stays in the project while you select the speaker.','Choose your voice','Saved draft','Good morning, everyone!','Project voice'],
  ]},
  'studio-choose-project-voice':editor('Choose the speaker for this project','Project voice','Edit project',[
    ['route','Pick a saved voice','Choose the voice profile that should read this script. Its saved recording and preferences are applied to this project.','Choose saved voice','Voice profile','Alex · Everyday','Alex selected'],
    ['wave','Check your reference','If a recording or transcript needs attention, follow the message to My Voices, then return to the project.','Check reference','Reference','alex-01.wav','Reference with exact words'],
    ['play','Preview the narrator','Use the project’s generation control to hear the current script with the selected voice.','Generate a preview','Script','The city is waking up.','Alex’s voiceover'],
  ]),
  'studio-quick-test':editor('Audition the script as one clip','Quick test','Edit project',[
    ['edit','Choose a short passage','Use Quick test for a script within the displayed limit of 5,000 characters. Choose the voice before starting.','Check passage','Script','We are about to begin!','Short script ready'],
    ['play','Render one reading','Quick test generates one recording from the current project and voice choices.','Quick test','Voice profile','Alex','Generated clip'],
    ['wave','Listen to the result','Open Preview & export and listen for pronunciation and pace. Return to the script to correct any words.','Play timeline','Preview clip','We are about to begin!','Private voice check'],
  ]),
  'studio-generate-voiceover':editor('Generate the project voiceover','Generate your voiceover','Edit project',[
    ['edit','Review the script and speaker','Check the script and pick a saved voice. Resolve any setup message shown before generating.','Choose voice','Project voice','Alex','Narrator ready'],
    ['timeline','Choose timed subtitles','Select Include timed subtitles if you want caption timing from the generated speech.','Include timed subtitles','Script','The sun is rising. The city is waking up.','Two caption cues'],
    ['play','Generate and listen','Choose Generate voiceover. The finished reading opens in Preview & export for playback and download.','Generate voiceover','Project narration','The sun is rising. The city is waking up.','Voiceover ready'],
  ]),
  'studio-compile-timeline':editor('Compile speech-aligned subtitle blocks','Compile timeline','Edit project',[
    ['edit','Check the caption breaks','Inspect Subtitle blocks and use Project settings if the words split in the wrong places.','Review subtitle blocks','Script','Good morning. Let us begin!','Two blocks'],
    ['timeline','Render the blocks','Compile timeline generates speech and places each subtitle against the duration of its reading.','Compile timeline','Next block','Let us begin!','Speech-aligned cues'],
    ['wave','Check the finished track','Play the result in Preview & export. Use Export SRT or VTT when the timing is right.','Play timeline','Playhead','Second cue','Let us begin!'],
  ]),
  'studio-picture-preview':editor('Check the voice against the picture','Video preview','Preview & export',[
    ['capture','Add the picture','Attach a video to preview it alongside the narration. Generate a voiceover if you want to check synchronization.','Add video','Source','morning.webm','Picture loaded'],
    ['timeline','Play the shared timeline','Play and seek with the project timeline. The video follows the generated audio playhead.','Play timeline','Cue','The city is waking up.','Picture and narration together'],
    ['storage','Finish the video','Open the video export controls, adjust the clip or audio mix, then export and download the finished MP4.','Export voiceover video','Output','morning.mp4','Download MP4'],
  ]),
  'studio-project-settings':editor('Set subtitle breaks and project voice overrides','Project settings','Edit project',[
    ['edit','Choose how the text splits','Select the split method and maximum block length. Inspect the resulting subtitle blocks after closing settings.','Choose split method','Split by','Punctuation','Sentence-sized blocks'],
    ['route','Adjust this project’s voice','Choose a reference recording, speech model and pace when you need project-specific voice settings.','Choose reference','Recording','alex-01.wav','Project reference'],
    ['timeline','Reuse matching cues','In Advanced view, Reuse unchanged sentence audio lets compilation reuse compatible cues when only some words have changed.','Reuse unchanged audio','Edited sentence','The city is already waking up.','One changed cue'],
  ]),
  'studio-speaking-styles':editor('Plan how the narrator delivers each phrase','Speaking styles','Edit project',[
    ['wave','Choose a voice with style recordings','Select a saved voice profile. Its available takes determine which recorded styles can be used.','Choose profile','Recorded takes','Everyday · Excited','Style references available'],
    ['edit','Plan the delivery','Use the speaking-style controls to prepare the current script, then review which phrases get each delivery.','Review phrases','Script','Really? That is great!','Question and excited phrase'],
    ['play','Listen before exporting','Preview the delivery with the project voice. After editing the words, prepare the style plan again for the updated script.','Preview delivery','Updated script','That is great!','Private listening check'],
  ]),
};

export function toolDestinationTour(id:string|null):Tour|null{
  if(!id||!Object.hasOwn(toolStories,id))return null;
  const story=toolStories[id];
  const step=([visual,title,instruction,action,label,value,result]:Frame)=>({
    visual,title,instruction,from:label,to:result,demo:{action,before:value,after:result},
  });
  return {id,title:story.title,steps:[step(story.frames[0]),step(story.frames[1]),step(story.frames[2])]};
}
