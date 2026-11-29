import type {Tour,TourContext,TourStep,TourVisual} from './types';

// These are illustrated examples. Their values never come from a user's
// recordings, media links, messages, current profile or editing draft.
function scene(visual:TourVisual,title:string,instruction:string,action:string,before:string,after:string):TourStep {
  return {visual,title,instruction,from:before,to:after,demo:{action,before,after}};
}

const importZip=scene('storage','Bring in an existing voice','In Import / export ZIP, choose Import voices, select a Mymio ZIP and check the result under View imported voices.','Import selected ZIP','Voice ZIP','Voice in library');
const exportZip=scene('storage','Back up or share voices','Choose Export voices, select the profiles you want and choose where to save the ZIP. The package includes their recordings.','Choose location & export','2 profiles','Voice ZIP');
const videoSource=scene('timeline','Find a speaker in a longer clip','In Add a voice, choose YouTube / media. Paste a YouTube link or select a media file, then review the speakers found in the clip.','YouTube / media','Video clip','Speaker samples');
const librarySettings=scene('settings','Change one voice’s defaults','On its card, open Voice settings to adjust future readings. Choose Edit to change its name or main recording.','Open Voice settings','Saved voice','Voice defaults');
const handoff=scene('route','Use a saved voice in your work','Open More actions on a voice card to use it in Studio or set it up for Streamer.','Set up for Streamer','Voice card','Alert voice');
const micLevel=scene('capture','Set a comfortable recording level','Open Microphone volume before recording. If the input is too loud, lower it and record another short take.','Lower input level','1.5× input','1.0× input');
const uploadTake=scene('capture','Use a WAV you already have','Drop one WAV into Upload a WAV file, or use Choose WAV file. Play it back and enter the words you hear before saving.','Choose WAV file','Your recording.wav','Ready to check');
const clipBackup=scene('storage','Keep a copy of your take','After recording or choosing a WAV, use Download WAV for a copy. Discard draft lets you replace an unwanted take.','Download WAV','Recording draft','WAV file');
const simplePrompt=scene('edit','Use a short reading prompt','Under Record with microphone, open Need something to say?, choose a language and select Use this script.','Use this script','Polish','Reading prompt');
const styleCoach=scene('capture','Record a different delivery','Open Speaking styles and reading prompts. Pick the prompt language, emotion and speech type before recording your next take.','Choose speech type','Everyday','Whisper');
const mainReference=scene('play','Check the main take','Listen to the reference in the profile form. A new voice needs a clear Neutral, Normal recording for its Everyday fallback.','Choose reference recording','Saved clips','Everyday take');
const modelAndPace=scene('settings','Choose the model and pace','In the profile’s advanced controls, choose the voice language and an installed model. Set Speaking speed before saving.','Adjust speaking speed','1.00×','0.95×');
const pace=scene('settings','Try a slightly slower delivery','Adjust Speaking speed before saving the profile. Test a familiar line to hear the change.','Adjust speaking speed','1.00×','0.95×');
const extraTakes=scene('route','Give the voice extra performances','Under Voice samples, add another recording of the same speaker. Label its emotion and speech type for matching phrases.','Add sample','Everyday take','Everyday + excited');
const orderTakes=scene('queue','Set the fallback and sample order','Keep a dependable Everyday take as the default. Earlier and Later change which matching performance gets priority.','Move a take earlier','Two excited takes','Preferred take first');
const generation=scene('settings','Control how the model reads','Use the generation controls for this voice, save the profile, then compare a familiar sentence in the sandbox.','Test changed settings','Current reading','New reading');
const clipDetails=scene('inspect','Check the language and speaker','In Edit details, correct the recording language and listen for one consistent speaker before confirming the recording.','Set recording language','Unspecified','Polish');
const reviewContext=scene('wave','Compare the source and the result','When starting a review, you can include the cloning reference, the expected text and the original settings if you know them.','Add reference WAV','Generated reading','Reading + reference');
const reviewFlags=scene('inspect','Listen to an automatic flag','Choose Jump to flag to hear the area. Use as a listening note keeps a flag you can confirm by ear.','Jump to flag','Volume drop','Marked interval');
const reviewChecks=scene('wave','Inspect the difficult passage','Open Speech, words and background checks. Choose a marked interval or the available excerpt, then run the checks on demand.','Check marked interval','00:09–00:12','Speech evidence');
const reviewNotes=scene('timeline','Explain the correction','Search issue cards, choose severity and describe the sound you want. Play the marked interval with context before saving your notes.','Save timestamped note','Double breath','One short breath');
const reviewProposal=scene('settings','Review the proposed changes','Request a proposal when your notes are ready. If you choose local AI and its model is installed, it can explain and refine the proposal.','Suggest generation settings','Listening notes','Proposed values');
const blindListen=scene('wave','Compare without a loudness bias','In the review comparison, try blind or volume-matched listening. Hear the same interval in both takes before keeping a change.','Compare the two takes','Original take','Matching preview');
const mediaRange=scene('timeline','Choose the part worth analysing','Open Choose a different range, inspect the source and set a start and end. Try up to 90 seconds first, or extend to six minutes.','Set range','Entire recording','00:20–01:20');
const mediaTracks=scene('capture','Pick the clearest track','For sources with separate audio tracks, check the tracks and microphones. Listen before choosing the one with the clearest speech.','Check audio tracks','Mixed track','Microphone track');
const mediaAuto=scene('route','Decide who saves the voices','Leave automatic saving on to keep voices that pass the checks. Turn it off to review the candidate samples before creating profiles.','Turn off automatic saving','Automatic saving','Review first');
const mediaTools=scene('storage','Prepare the analysis tools','Check the local analysis tools and download sizes. If tools are missing, install the selected items before starting.','Install selected tools','Tools missing','Ready for analysis');
const mediaPrefs=scene('settings','Set the analysis language and speed','In Analysis preferences, leave language detection on or select a known source language. Choose the transcription model and analysis mode.','Choose source language','Automatic','Polish');
const mediaThresholds=scene('settings','Adjust difficult imports','Advanced preferences let you change speaker grouping, music sensitivity and target clip lengths. Compare results on the same range.','Adjust grouping threshold','First grouping','Revised groups');
const mediaHistory=scene('storage','Return to an earlier import','Open Saved imports on this computer and choose a previous import. Its activity and troubleshooting section shows what happened.','Open saved import','Saved import','Stage history');
const speakerRepair=scene('route','Correct a speaker group','Play the samples before using Rename or merge this speaker group. Keep different speakers in separate groups.','Rename speaker group','Persona 1','Host');
const clipRepair=scene('timeline','Refine a candidate clip','Open its editable details to correct the words, trim a boundary or assign the phrase to the right speaker.','Adjust clip boundary','00:16–00:24','00:17–00:24');
const mediaQuality=scene('wave','Compare a cleanup by ear','Where light cleanup is available, create a version and listen to it alongside the original before selecting the sample.','Create light-cleanup version','Original sample','Cleaned version');
const privateReference=scene('play','Audition a reference with new words','Use Optional private OmniVoice test to try a reviewed sample on a fresh sentence before creating the profile.','Generate private voice test','Source sample','New sentence');
const savedEvidence=scene('inspect','Find the other speech in a saved import','Expand View all results and unused speech. Play the original imported audio or inspect the samples that were left out.','View all results and unused speech','Saved voices','Source and unused clips');
const sourceExport=scene('storage','Keep the source report','Open all results for the saved import. Download diagnostic report saves its technical history without including voice recordings or transcript text.','Download diagnostic report','Import history','Diagnostic file');
const presetStep=scene('storage','Reuse your test options','Open Presets, or Examples & presets in Simple view. Load a preset or save your current processing settings. Your selected persona stays separate.','Load into test','Saved preset','Test options');
const language=scene('route','Use the voice’s language','Automatic uses the selected voice to choose the test language when its language is known. Choose a language yourself to compare.','Choose test language','Automatic','Polish');
const styles=scene('settings','Compare two deliveries','In Options under Voice & delivery, try Natural with the main recording or Automatic to match styles to shorter phrases. You can adjust test speed and quality here.','Choose Automatic','Main recording','Phrase matching');
const analyser=scene('timeline','Set the spacing between phrases','With Automatic delivery selected, open Automatic phrasing. Choose separate phrasing to keep each analysis pause or fluent phrasing to group matching takes.','Choose fluent phrasing','Separate phrases','Grouped reading');
const textCleanup=scene('edit','Hear repaired text','Under Text & pronunciation, try restoring missing accents or spaces. Custom pronunciations let you specify how a name should sound.','Restore missing spaces','Thanksfor the stream!','Thanks for the stream!');
const emotes=scene('play','Hear a reaction without reading the emoji','In Text & pronunciation, turn on Express reactions as sounds. A clear laugh can become a vocal sound while its emoji stays visible. Try an example under Examples & sounds.','Express reactions as sounds','Laughing emoji','Vocal reaction');
const filterPolicy=scene('inspect','Try the moderation rules','In Message filters, test a banned word or a symbol rule. Approval policy lets you rehearse what would wait for review.','Require review','Test donation','Would be held');
const readingReceipt=scene('inspect','Inspect the words that were used','Open the analysis after a run to see which wording changed, which checks ran and why a message was held.','View analysis','Received text','Prepared words');
const tuning=scene('settings','Refine a saved voice','Adjust voice settings opens the selected profile’s defaults. After generating audio, Review this audio takes a specific problem into My Voices.','Review this audio','Generated preview','Listening notes');
const outputOptions=scene('wave','Compare the performance','With a ready preview, compare it with the Everyday recording. Arrange a chant or crowd opens a separate mix based on that preview.','Compare recordings','Everyday reference','Generated reading');
const donor=scene('route','Test amount-based routing','Edit donation details to try a viewer, amount and currency. Run the test again and check which voice and design your rules selected.','Change amount','5 PLN','50 PLN');
const donorRules=scene('route','Rehearse a viewer-tier rule','Under Donation details, set the viewer tier and turn on Apply copied voice and overlay rules. Leave the voice profile on automatic to hear the rule’s choice.','Set viewer tier','Any viewer','Subscriber');
const personaAction=scene('edit','Give an action its own instructions','In Persona & actions, enable replies and leading tags. Open Customise action tags and prompts, then try your tag at the start of a test message.','Match leading tag','[q] How are you?','Question action');
const personaModel=scene('settings','Tune the private reply','In Persona & actions, choose an available reply model and adjust answer length or temperature before trying the question again.','Choose answer length','Fuller answer','Fast concise');
const overlayAppearance=scene('design','Try another alert design','Open Overlay appearance and turn off Use the appearance selected by voice rules. You can test another avatar, accent or visualizer here.','Choose visualizer','Reactive avatar','Voice bars');
const overlayMotion=scene('timeline','Change how the alert appears','Use the appearance controls to choose the text animation, enter and exit effects, alignment and display duration. Replay the preview after changing them.','Set display duration','8 seconds','12 seconds');
const overlaySize=scene('inspect','Check the full canvas','Inspect full size shows the overlay at its intended scale. Fit preview returns it to the preview window.','Inspect full size','Fitted preview','Full canvas');
const studioProject=scene('edit','Name and manage the project','Edit the project name to recognise your draft later. New project asks before replacing your current work.','Rename project','A new chapter','Opening scene');
const studioVideo=scene('timeline','Bring in the picture','Choose Add video to attach an MP4 or WebM, then use Preview & export to check where the voiceover lands.','Add video','Voiceover','Video + voiceover');
const studioCaptions=scene('timeline','Generate subtitles with speech','Turn on Include timed subtitles before Generate voiceover. The subtitle download appears with the generated audio.','Include timed subtitles','Voiceover','Voiceover + SRT');
const studioSplits=scene('edit','Control the caption boundaries','In Project settings, choose how to split the script and set the character limit. Inspect Subtitle blocks to check the result.','Change split method','Two sentences','Two captions');
const studioDelivery=scene('wave','Direct a particular line','Open Speaking styles to plan delivery for the script. Try the reading before compiling your final timeline.','Open Speaking styles','Script','Delivery choices');
const studioReuse=scene('storage','Render an edit efficiently','Project settings includes Reuse unchanged sentence audio. With reuse enabled, compile the timeline after changing a line.','Compile timeline','One line edited','Matching cues reused');
const studioSubtitles=scene('storage','Choose a subtitle format','From Preview & export, save WAV for the recording, SRT for subtitles or VTT for web captions. Compile first for speech-aligned timings.','Export VTT','Timed captions','WebVTT file');
const studioMix=scene('settings','Balance the video soundtrack','Under Finish your video, expand Adjust clip, background audio & subtitles to set boundaries, original sound level and burned-in captions.','Lower background audio','Original sound','Voice in front');
const studioRecovery=scene('queue','Check a pending video export','When a previous export is available, resume it or check its submission before creating another. Download the MP4 after it finishes.','Resume previous export','Pending export','Export status');

export function creationFeatures({advanced}: TourContext, tour: Tour): readonly TourStep[] {
  switch (tour.id) {
    case 'voices-first':
    case 'voices-saved-recording':
      return [videoSource, importZip, mainReference];
    case 'voices-library':
      return [
        scene('inspect','Find the right voice','Search voices by profile or model name. Profile details lets you check which recordings belong to the voice.','Search voices','Voice library','Storyteller'),
        librarySettings, handoff, importZip, exportZip, videoSource,
      ];
    case 'voices-capture':
      return [uploadTake, videoSource, advanced ? styleCoach : simplePrompt, micLevel, clipBackup, ...(advanced ? [extraTakes, modelAndPace] : [])];
    case 'voices-record-microphone':
      return [advanced?styleCoach:simplePrompt,micLevel,clipBackup];
    case 'voices-upload-wav':
      return [clipBackup];
    case 'voices-profile':
    case 'voices-edit':
      return [mainReference, ...(advanced ? [extraTakes, orderTakes, modelAndPace, generation] : [pace]), handoff];
    case 'voices-recordings':
      return [
        scene('inspect','Find a recording by its words','Search recordings by name or transcript. Open a matching card to check its duration and speaking-style labels.','Search recordings','Saved clips','“Welcome back”'),
        clipDetails,
        scene('wave','Listen before choosing the sample','For a prepared recording, compare the saved playback with Listen to original WAV when that link is available.','Listen to original WAV','Prepared sample','Original take'),
      ];
    case 'voices-review-upload':
    case 'voices-review-preview':
    case 'voices-audio-review':
      return [reviewContext, reviewFlags, reviewChecks, reviewNotes, reviewProposal, blindListen];
    case 'voices-media-youtube':
    case 'voices-media-upload':
    case 'voices-media':
      return [mediaRange, mediaTracks, mediaAuto, mediaTools, mediaPrefs, ...(advanced ? [mediaThresholds] : []), mediaHistory];
    case 'voices-media-review':
      return [speakerRepair, clipRepair, mediaQuality, privateReference, mediaHistory];
    case 'voices-media-saved':
      return [savedEvidence, sourceExport, mediaHistory, exportZip];
    case 'sandbox-voice':
      return [language, styles, ...(advanced ? [analyser] : []), textCleanup, emotes, presetStep, tuning, outputOptions];
    case 'sandbox-donation':
      return [donor, ...(advanced ? [donorRules] : []), textCleanup, emotes, filterPolicy, personaAction, readingReceipt, presetStep, overlayAppearance];
    case 'sandbox-persona':
      return [personaAction, personaModel, language, filterPolicy, readingReceipt, presetStep];
    case 'sandbox-overlay':
      return [overlayAppearance, overlayMotion, overlaySize];
    case 'sandbox-review-trial':
      return [
        blindListen,
        scene('route','Go back to an ordinary test','Return to audio review takes you to the comparison. Open my usual sandbox brings back your regular test draft.','Open my usual sandbox','Review trial','Usual test draft'),
      ];
    case 'studio-edit':
      return [studioProject, studioVideo, studioCaptions];
    case 'studio-edit-advanced':
    case 'studio-blocks':
      return [studioProject, studioVideo, studioSplits, studioDelivery, studioReuse];
    case 'studio-listen':
      return [studioVideo, studioCaptions, studioMix];
    case 'studio-timeline':
      return [studioVideo, studioSubtitles, studioMix];
    case 'studio-video-export':
      return [studioMix, studioRecovery, ...(advanced ? [studioSubtitles] : [])];
    default:
      return [];
  }
}
