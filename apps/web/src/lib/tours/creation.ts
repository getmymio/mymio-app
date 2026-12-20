import type {Tour, TourContext, TourStep, TourVisual} from './types';
import {activeAddVoiceSource,creationDialogGuideId,creationNavigationId} from './creation-navigation';
import {creationSubtour} from './creation-subtours';

function step(visual:TourVisual, from:string, to:string, title:string, instruction:string):TourStep {
  return {visual,from,to,title,instruction};
}

const collectClip=step('capture','Add a voice','Recording source','Choose where your voice comes from','Record with a microphone, upload a clean WAV, or open YouTube / media to find a speaker in a longer clip.');
const checkWords=step('wave','Voice clip','“Hello, chat!”','Check what was said','Listen to the clip. Enter the exact words you hear, give the recording a name and choose Save recording.');
const keepVoice=step('storage','Recording','Voice profile','Give the voice a name','Continue to voice profile, choose the recording and select Save voice profile. Test this voice opens a private preview.');

const library:Tour={
  id:'voices-library',title:'Find and try a saved voice',steps:[
    step('inspect','Voices','Voice card','Pick the voice you want to hear','Find its name in Voices. Open Reference recording on its card to listen to the original clip.'),
    step('edit','Voice card','New sentence','Try different words','Select Test voice on a ready card. In the sandbox, type a sentence you did not use in the original clip.'),
    step('play','Generate preview','Play preview','Listen to the new reading','Choose Generate preview. When the audio is ready, choose Play preview.'),
  ],
};
const firstVoice:Tour={
  id:'voices-first',title:'Create your first voice',steps:[
    step('capture','My Voices','Add a voice','Start with one recording','Select Choose a voice source. Record a short clip, upload a clean WAV, or use YouTube / media to find a speaker in a longer conversation.'),
    checkWords,keepVoice,
  ],
};
const capture:Tour={id:'voices-capture',title:'Turn a recording into a voice',steps:[collectClip,checkWords,keepVoice]};
const profile:Tour={
  id:'voices-profile',title:'Finish a voice profile',steps:[
    step('edit','Profile','Voice name','Name this voice','Enter a name you will recognise when choosing a voice in the sandbox.'),
    step('route','Saved clip','Reference recording','Choose the main recording','Select the saved clip with the right speaker and transcript under Reference recording.'),
    step('storage','Save profile','Private test','Save and try a sentence','Save the profile, then choose Test this voice when it is ready.'),
  ],
};
const reuseRecording:Tour={
  id:'voices-saved-recording',title:'Make a voice from a saved clip',steps:[
    step('storage','My Voices','Saved recording','Start with the clip you have','Choose Use a saved recording. Mymio opens the voice profile form.'),
    step('route','Reference recording','Voice name','Pick your recording','Check the speaker under Reference recording, then enter a name for this voice.'),
    step('play','Save profile','Private test','Try your new voice','Choose Save voice profile. When the voice is ready, select Test this voice and enter new words.'),
  ],
};
const editVoice:Tour={
  id:'voices-edit',title:'Update a saved voice',steps:[
    step('inspect','Saved voice','Reference recording','Check the current recording','In the profile form, check that Reference recording points to the speaker you want to use.'),
    step('settings','Voice profile','Speaking speed','Adjust the voice','Change the name, reference or speaking speed. The current draft is kept until you save or cancel.'),
    step('play','Save changes','Test voice','Check the updated sound','Choose Save profile changes. Use the saved voice in a private test and play the new reading.'),
  ],
};
const recordings:Tour={
  id:'voices-recordings',title:'Check a saved recording',steps:[
    step('play','Recordings','Original clip','Listen to the source','Find a recording by name and use its audio player to check the speaker and words.'),
    step('edit','Edit details','Exact transcript','Correct the words','Choose Edit details on the recording. Enter exactly what the speaker said, including words they repeated.'),
    step('storage','Save changes','Reference recording','Use the checked clip','Choose Save recording changes. In Add a voice, this clip is available under Reference recording.'),
  ],
};
const audioReview:Tour={
  id:'voices-audio-review',title:'Review a generated reading',steps:[
    step('wave','Generated WAV','Audio review','Open the reading','Choose your generated WAV or a ready sandbox preview, then select Start audio review.'),
    step('timeline','Playhead','Listening note','Mark what sounds wrong','Listen, mark the start and end of the problem, choose an issue card and save your timestamped note.'),
    step('settings','Saved notes','Private comparison','Compare a suggested change','Choose Suggest generation settings. With a saved voice, you can try the proposal in a private listening test.'),
  ],
};
const mediaImport:Tour={
  id:'voices-media',title:'Find voices in a video or audio file',steps:[
    step('connect','YouTube link','Speech sample','Choose the source','Copy the share link for one YouTube video or Short and paste it into YouTube video link. A timestamp in the link can set the starting point.'),
    step('route','Clear speech','Speaker groups','Find clear speaking turns','Start the import. Mymio looks for usable speech and groups it by speaker. A short, clear passage is easiest to check.'),
    step('inspect','Import result','My Voices','Check what was saved','Open a saved voice to test it. If a sample needs review, listen to the speaker and check the words first.'),
  ],
};
const mediaReview:Tour={
  id:'voices-media-review',title:'Review extracted speaker samples',steps:[
    step('inspect','Import outcome','Sample','Start with the result','Check the count of ready samples. If a sample needs your attention, open it from the review inbox.'),
    step('wave','Speaker group','One speaker','Check the speaker and words','Play a sample. Keep a clear turn with one voice, correct its transcript and save any review changes.'),
    step('storage','Selected samples','My Voices','Keep the voices you want','Choose the usable samples and name their speakers before creating voices. If none are usable, try another passage.'),
  ],
};
const savedImport:Tour={
  id:'voices-media-saved',title:'Try a voice from your import',steps:[
    step('storage','Import result','Saved voices','Find the saved voice','The result lists the voices created from your media. Choose the speaker you want to hear.'),
    step('edit','Saved voice','New sentence','Test a fresh sentence','Open its private speech test. Type a new line in the speaker’s language and generate the preview.'),
    step('play','New reading','Source sample','Check the result by ear','Play the preview. Compare with the Everyday recording to hear how closely the new words match the speaker.'),
  ],
};
const preview:Tour={
  id:'sandbox-voice',title:'Hear your voice say new words',steps:[
    step('edit','“Welcome back!”','Your message','Write a short test','In Voices, select Text to speech. Type a sentence and choose a saved Voice profile.'),
    step('wave','Generate preview','Speech','Make the private recording','Choose Generate preview. Mymio checks the message and makes the audio on this computer.'),
    step('play','Play preview','Listen','Play when ready','Choose Play preview. Change a word and generate again to hear a different reading.'),
  ],
};
const rehearsal:Tour={
  id:'greenroom-rehearsal',title:'Watch a private OBS rehearsal',steps:[
    step('inspect','OBS connection','Current scene','Check your scene and sound','Open your stream scene in OBS and choose Run OBS checks to review its audio routing.'),
    step('capture','30 or 60 seconds','Local recording','Record a quick rehearsal','Start while OBS is off air. Speak into your mic or send cues from the dedicated rehearsal source.'),
    step('play','Play recording','Recorded audio tracks','Review what came through','Replay the recording, switch audio tracks, and check whether the expected sources made it into the capture.'),
  ],
};
const donation:Tour={
  id:'sandbox-donation',title:'Rehearse a donation',steps:[
    step('edit','“Great stream!”','Test donation','Enter a test donation','Write a message. Use Edit donation details if you want to test a particular donor or amount.'),
    step('route','Donation','Persona mode','Try the persona on a donation','Open Test persona behavior. Try how the persona impersonates, comments, or answers an opening [q] tag.'),
    step('inspect','Test donation','Result','See how your rules handle it','Choose Test donation. Read the result to see what would be spoken, held for review or blocked.'),
    step('design','Checked message','Overlay preview','Try the picture or the voice','For an allowed result, open the overlay preview to test the visuals, or choose Generate speech to hear a saved voice.'),
  ],
};
const persona:Tour={
  id:'sandbox-persona',title:'Try a persona reply',steps:[
    step('route','Test persona','Reply style','Choose who replies','Choose a test persona or keep the neutral one. Use Options to change reply settings for this test.'),
    step('edit','[q] What’s next?','Generate reply','Ask a question','Type a question. If testing an action tag, put it first. Choose Generate reply.'),
    step('inspect','Result','Private audio','Read the answer first','Read the result. With a saved voice you can choose Generate speech to hear it. If a reply was skipped, open Check reply options.'),
  ],
};
const overlayPreview:Tour={
  id:'sandbox-overlay',title:'Preview an alert in the sandbox',steps:[
    step('edit','Donation','Test donation','Prepare a test result','Use the donation form to test a message. The overlay uses the text and design selected by your rules.'),
    step('design','Prepared result','Visual preview','Try the visual timing','Choose Play visual preview to watch the text and artwork appear in the preview.'),
    step('wave','Preview speech','Talking overlay','Try it with a voice','With a ready voice, choose Generate preview speech and then Play speech preview to see sound-reactive motion.'),
  ],
};
const comparison:Tour={
  id:'sandbox-review-trial',title:'Listen to proposed voice settings',steps:[
    step('settings','Audio review','Proposed settings','Bring a proposal here','In My Voices, open a settings proposal and prepare its private listening test.'),
    step('wave','Same words','New reading','Generate the comparison','Choose Generate comparison reading. When ready, use its player to hear the same words with the proposed settings.'),
    step('inspect','Return to review','Compare takes','Compare before saving','Choose Return to audio review. Compare the original and the new take at the timestamps you marked.'),
  ],
};

function studioTour({advanced,root,url}:TourContext):Tour {
  const room=root.querySelector('.studio-room-tabs')?.getAttribute('data-room');
  if(room==='video')return {id:'studio-video-cut',title:'Find and edit a stream highlight',steps:[
    step('capture','Recording','Source monitor','Find your first cut','Open a recording or capture a replay from OBS. Play it, mark the in and out points, then choose Add to edit.'),
    step('inspect','Picture and sound','Suggested cuts','Ask Studio for a draft','Choose Make an edit draft to find highlights or tighten speech. Review the suggested cuts and preview each one before using it.'),
    step('timeline','Cuts','Saved version','Keep a second version','Reorder the cuts and choose Preview edit. Save a named version before trying a shorter sequence or a different crop.'),
    step('storage','Export framing','MP4 files','Make the clip and the Short','Choose the landscape and vertical pair to export both sizes. Switch previews to check the crop, or save the current frame as a cover.'),
  ]};
  if(room==='sources')return {id:'studio-stream-sources',title:'Bring a stream into Studio',steps:[
    step('capture','OBS Replay Buffer','Recent footage','Save what just happened','With OBS connected, start Replay Buffer before the moment. Choose Save replay to Studio, then Edit replay.'),
    step('route','Twitch or Kick','Clip or marker','Bring in a channel moment','Open a Twitch clip to edit its video. Twitch markers and Kick broadcast marks give you a time to find in your own recording.'),
    step('timeline','Broadcast clock','Recording time','Match the clocks','Choose the matching recording. If its clock starts at a different time, match one known moment, preview the range and add it to your edit.'),
  ]};
  const selection=root.querySelector('[aria-label="Studio tasks"] [aria-selected="true"]')?.id;
  const exporting=selection ? selection==='studio-task-output' : ['#studio-listen-download','#studio-project-output','#studio-video-preview'].includes(url.hash);
  if(exporting&&root.querySelector('#studio-video-preview video'))return {
    id:'studio-video-export',title:'Put the voiceover on your video',steps:[
      step('route','Video clip','Voiceover','Prepare both parts',advanced?'Keep your video attached and generate the reading in Edit project. Use Compile timeline if you need aligned captions.':'Keep your video attached. In Edit project, generate your voiceover and include timed subtitles if you want captions.'),
      step('timeline','Video preview','Finished scene','Check the picture and words','In Preview & export, play the voiceover with the picture. Check the export options under Finish your video.'),
      step('storage','Export video','Download MP4','Save the finished video','Choose Export voiceover video. Keep Mymio open until the export finishes, then choose Download MP4.'),
    ],
  };
  if(exporting)return {
    id:advanced?'studio-timeline':'studio-listen',title:advanced?'Check the timeline and export':'Listen and download',steps:[
      step('route','Edit project','Voiceover','Start with a generated reading',advanced?'In Edit project, choose a voice and Compile timeline for speech-aligned captions.':'In Edit project, choose a saved voice and select Generate voiceover. Include timed subtitles if you need captions.'),
      step('timeline','Preview & export','Playback','Check the reading',advanced?'Use Play timeline and the playhead to check each section against the subtitle and video tracks.':'Open Preview & export and choose Listen to voiceover. If a word needs changing, return to Edit project.'),
      step('storage','Voiceover','WAV file','Download the files',advanced?'Use WAV for audio and Export SRT for captions. Compiled captions follow the generated speech.':'Choose Download audio (WAV). If you generated timed subtitles, Download subtitles (SRT) appears too.'),
    ],
  };
  const blocks=advanced&&Boolean(root.querySelector('.script-panel [data-advanced][aria-pressed="true"]'));
  return {id:blocks?'studio-blocks':advanced?'studio-edit-advanced':'studio-edit', title:blocks?'Time the subtitle blocks':'Make a voiceover for your project',steps:[
    blocks?step('timeline','Script','Subtitle blocks','Check how the script splits','Subtitle blocks shows one caption per section. Edit the words in Script editor or adjust splitting in Project settings.')
      :step('edit','Script editor','Your script','Write what the voice should say','Enter your words in Script editor. Add a video if you want to match the reading to a picture.'),
    step('route','Saved voice','Project voice','Choose the speaker','Under Project voice, choose a saved voice profile. Its recordings will guide the new reading.'),
    step('play','Generate audio','Preview & export','Make the reading',advanced?'Choose Quick test for one audio clip, or Compile timeline for timed captions. Listen in Preview & export.':'Choose Generate voiceover. Then open Preview & export to listen and download the audio.'),
  ]};
}

export function creationTour(ctx:TourContext):Tour|null {
  const {view,root,url}=ctx;
  const media=view==='voices'&&activeAddVoiceSource(root)==='media';
  if(!ctx.dialogId&&media&&root.querySelector('.voice-import-outcome')){
    return root.querySelector('.voice-import-outcome.has-saved')?savedImport:mediaReview;
  }
  const sub=creationSubtour(ctx.dialogId?creationDialogGuideId(ctx.dialogId,root):creationNavigationId(ctx));
  if(sub||ctx.dialogId)return sub;
  if(view==='studio')return studioTour(ctx);
  if(view==='voices'){
    if(media)return mediaImport;
    const selected=root.querySelector('[aria-label="My Voices tasks"] [aria-selected="true"]')?.id.replace('voice-library-tab-','');
    const fragment=url.hash;
    let fallback=url.searchParams.get('section');
    if(fragment==='#reference-recordings'||fragment.startsWith('#reference-recording-'))fallback='recordings';
    else if(fragment.startsWith('#voice-profile-'))fallback='voices';
    else if(['#your-voice','#voice-record-source','#voice-upload-source','#create-voice-profile'].includes(fragment)||url.searchParams.has('checkpoint'))fallback='create';
    switch(selected??fallback){
      case 'recordings':return recordings;
      case 'review':return audioReview;
      case 'create':
        if(root.querySelector('#voice-library-tab-create')?.textContent?.startsWith('Edit voice'))return editVoice;
        return fragment==='#create-voice-profile'?profile:capture;
      default:
        if(root.querySelector('.voice-first-start a[href="#create-voice-profile"]'))return reuseRecording;
        if(root.querySelector('#first-voice-title'))return firstVoice;
        return library;
    }
  }
  if(view==='sandbox'){
    if(url.searchParams.get('trial')==='review')return comparison;
    if(root.querySelector('#sandbox-section-rehearsal[aria-selected="true"]'))return rehearsal;
    if(root.querySelector('#sandbox-overlay-panel:not([hidden])'))return overlayPreview;
    if(root.querySelector('#sandbox-section-personas[aria-selected="true"]'))return persona;
    const kind=root.querySelector<HTMLSelectElement>('#sandbox-test-kind')?.value??url.searchParams.get('tab');
    if(kind==='overlay')return overlayPreview;
    if(kind==='review'||kind==='audio-review')return audioReview;
    if(kind==='donation'||kind==='donations')return donation;
    if(kind==='question'||kind==='personas'||kind==='persona')return persona;
    return preview;
  }
  return null;
}
