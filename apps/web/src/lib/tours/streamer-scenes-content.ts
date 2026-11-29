import {advancedScene, beat, panel, scene, story, type StreamerStory} from './streamer-story';

// All example answers and messages belong to the illustration. The guide never
// needs the viewer's saved questionnaire, chat history, or chosen speech language.
const questionGroups = [
  {title:'Voice and energy', answers:[['Personality','Curious, calm, playful'],['Energy','Lively banter'],['Humour','Gentle wordplay'],['Welcome','Pull up a chair, friend!']]},
  {title:'Thanks and reactions', answers:[['Thank a donor','You just made my day!'],['Small win','That one goes on the fridge!'],['After a setback','Deep breath. We go again.'],['Reply length','One quick sentence']]},
  {title:'Words and topics', answers:[['Wording','Casual, like chatting with a friend'],['Catchphrase','Back to the board!'],['Favourite topics','Puzzles and music'],['Topics to avoid','Personal gossip']]},
  {title:'Community and boundaries', answers:[['Teasing','Joke about the game'],['Disagreement','Ask what they would try'],['Community values','Patience and curiosity'],['Encouragement','One move at a time.']]},
  {title:'Language and example reply', answers:[['Emoji','An occasional smile'],['Language style','Everyday English'],['AI introduction','I am the stream’s AI companion.'],['Example reply','One more puzzle? Pull up a chair!']]},
] as const;

function questionnaireStory(index:number):StreamerStory {
  const group=questionGroups[index], first=index*4+1, last=index===questionGroups.length-1;
  const [a,b,c,d]=group.answers;
  const sheet=(items:Parameters<typeof panel>[3])=>panel('answers',`Questions ${first}–${first+3}`,'form',items);
  return story(group.title,scene('questionnaire','Fill in '+group.title.toLowerCase(),'board',
    beat(3.5,`Start at question ${first}. Give a specific answer you would enjoy hearing on stream.`,sheet([[a[0],a[1],'active'],[b[0],'Awaiting your answer']])),
    beat(4,'Keep the language of each answer with the words you wrote.',sheet([[a[0],a[1]],[b[0],b[1],'active']]),panel('language','Answer language','card',[['Selected','English','good']])),
    beat(4,'Use short examples for the other two questions.',sheet([[c[0],c[1]],[d[0],d[1],'active']])),
    beat(4,last?'Choose Save AI persona, then try your saved personality in a private test.':'Choose Next questions. Previous questions brings you back to these answers.',
      sheet([[d[0],d[1],'good']]),panel('next',last?'Saved persona':'Next questions','card',[[last?'Next step':'Next group',last?'Test persona':questionGroups[index+1].title,'active']]))),
    ...(index===0?[importAnswers]:last?[improveAnswers]:[]));
}

const importAnswers=scene('answer-file','Bring back a saved questionnaire','board',
  beat(3,'Choose Import answers JSON and open your saved questionnaire.',panel('file','Answer file','card',[['File','board-buddy.json','active']])),
  beat(4,'The preview lists each answered question and its original language.',panel('file','Imported questionnaire','list',[['Welcome · English','Pull up a chair, friend!'],['Humour · English','Gentle wordplay']])),
  beat(4,'Choose Use imported answers to put them in the editor. You can edit, save the persona, or export an answers JSON file.',panel('file','Questionnaire draft','form',[['Welcome','Pull up a chair, friend!','good'],['Available action','Export answers JSON']])));
const improveAnswers=scene('review-suggestions','Compare suggestions with your own words','compare',
  beat(3,'Open the AI improvement option from your questionnaire. It uses the answers you have supplied.',panel('before','Current answer','text',[['Encouragement','We can try again.']])),
  beat(4,'Choose the local model, or copy the prompt and bring back the other assistant’s JSON response.',panel('method','Answer improvement','list',[['Local generation','Gemma 3 4B'],['External assistant','Copy AI prompt']])),
  beat(4,'Read your wording beside the suggestion and choose which answer to keep.',panel('before','Current answer','text',[['Encouragement','We can try again.']]),panel('suggestion','AI suggestion','text',[['Encouragement','Take a breath. We have another move.','active']])),
  beat(4,'Apply the suggestions you picked. Review your draft before choosing Save AI persona.',panel('draft','Questionnaire draft','form',[['Encouragement','Take a breath. We have another move.','good'],['Next step','Save AI persona']])));

const privateRequest=panel('request','Viewer message','text',[['Question','What are we playing next?']]);
const privateReply=panel('reply','Private reply','card',[['Board Buddy','One more puzzle! Pull up a chair.','good']]);
const privateDelivery=panel('delivery','Delivery','list',[['Destination','Private test'],['Live queue','No alert added']]);
const testPersona=scene('private-test','Try one private reply','route',
  beat(3,'Choose Question and enter a viewer message.',privateRequest,panel('reply','Private reply','card',[['Answer','Waiting for your test','wait']])),
  beat(4,'Leave live delivery off and choose Generate reply.',privateRequest,panel('reply','Private reply','card',[['Board Buddy','Generating a reply','active']]),privateDelivery),
  beat(4,'Read the answer and decide whether it sounds like your persona.',privateReply,privateDelivery));

const chooseModel=scene('selection','Select a model for the reply language','board',
  beat(3,'Choose the language your companion should use.',panel('model','Reply model','form',[['Reply language','English','active'],['Selected model','None']])),
  beat(4,'Select a compatible model to see its local status and download size.',panel('model','Reply model','form',[['Reply language','English'],['Small model','Selected','active']]),panel('files','Model files','card',[['Local status','Download needed','wait']])),
  beat(4,'Choose Download selected model if its files are missing. Browsing alone leaves it on the list.',panel('model','Reply model','form',[['Small model','Download selected model','active']]),panel('files','Model files','meter',[['Download','In progress','active']],{level:55})),
  beat(4,'When the model is ready, save your model choice.',panel('files','Model files','card',[['Local status','Ready','good']]),panel('saved-model','Reply settings','list',[['English','Selected model saved','good']])));

const setupEngine=scene('engine','Prepare the local repair engine','route',
  beat(3,'Open the engine setup from text repair readiness.',panel('engine','Local chat engine','card',[['Status','Installation needed','wait']])),
  beat(4,'Choose Install local chat engine and follow the setup progress.',panel('engine','Local chat engine','meter',[['Status','Preparing local engine','active']],{level:60})),
  beat(4,'Once the engine is ready, continue to Donation analysis to prepare its repair model.',panel('engine','Local chat engine','card',[['Status','Ready','good']]),panel('next','Next step','form',[['Donation analysis','Prepare text repair model','active'],['AI companion','Can stay off']])));

const chatStories:Record<string,StreamerStory>={
  'streamer-persona':story('Shape and test your chat persona',
    scene('personality','Give the companion its own voice','board',
      beat(3,'Open the persona editor and give the personality a name.',panel('identity','Persona questionnaire','form',[['Name','Board Buddy','active'],['Personality','Awaiting your answer']])),
      beat(4,'Write an example of how you would welcome a viewer. Keep the answer language with the text.',panel('identity','Persona questionnaire','form',[['Name','Board Buddy'],['Welcome','Pull up a chair, friend!','active'],['Answer language','English']])),
      beat(4,'Save the persona. Choose an installed reply model before you test it.',panel('identity','Saved persona','card',[['Board Buddy','Ready to test','good']]),panel('model','Reply model','card',[['Language','English'],['Model','Ready locally','good']]))),
    testPersona,
    scene('live-switch','Choose what the persona does with donations','route',
      beat(4,'Keep the companion off while you rehearse privately.',privateReply,panel('power','AI companion','form',[['Live companion','Off'],['Destination','Private test']])),
      beat(4,'Open Set donation mode. For example, choose Answerer to respond to donations that start with [q].',
        panel('mode','Persona for donations','form',[['Donation mode','Answerer','active'],['Opening tag','[q]']])),
      beat(4,'Choose what happens to other donations, save the mode, then turn on the companion when you are ready.',
        panel('mode','Persona for donations','form',[['Other donations','Standard reading'],['Save donation mode','Saved','good']]),
        panel('power','AI companion','form',[['Live companion','On','active']])),
      beat(4,'To send a test on stream, explicitly select the overlay and voice queue before generating it.',panel('power','Test persona','form',[['Send the reply to the overlay and voice queue','On','active']]),panel('delivery','Live delivery','list',[['Generated reply','Follows queue settings','wait']])))),
  'streamer-donation-mode':story('Choose how the persona handles donations',
    scene('role','Choose a role for your persona','route',
      beat(4,'Choose Impersonator to hear each donation told in the persona’s style, with the viewer’s meaning intact.',
        panel('source','Incoming donation','text',[['Viewer','I stayed for the last round.']]),
        panel('result','Impersonator','card',[['Persona reading','I stuck around for that final round.','active']])),
      beat(4,'Choose Commentator to play the original donation and then queue an in-character comment.',
        panel('source','Original reading','text',[['Viewer','I stayed for the last round.','good']]),
        panel('result','Commentator','card',[['AI comment','You picked the right round.','active']])),
      beat(4,'Choose Answerer for donations that begin with the Question tag, [q] by default.',
        panel('source','Viewer’s question','text',[['Message','[q] What are we playing next?','active']]),
        panel('result','Answerer','card',[['Persona reply','One more round, then we switch.','good']])),
      beat(4,'Set what happens to other donations, save, and turn on the AI companion when you are ready.',
        panel('mode','Persona for donations','form',[['Other donations','Standard reading'],['Save donation mode','Saved','good']]),
        panel('power','AI companion','form',[['Live companion','On','active']])))),
  'streamer-text-repair-setup':story('Prepare the engine for donation repair',setupEngine),
  'streamer-reply-model':story('Choose your reply model',chooseModel,
    advancedScene('speed','Choose the reply length','compare',
      beat(3,'Open Reply style for the selected language.',panel('styles','Reply style','list',[['Fast concise','Short answer'],['Fuller answers','More detail']])),
      beat(4,'Choose Fast concise for short chat replies.',panel('styles','Reply style','list',[['Fast concise','Selected','active']]),panel('sample','Example reply','text',[['Board Buddy','One more puzzle!']])),
      beat(4,'Save AI reply settings to use the selected style.',panel('styles','Saved reply style','card',[['English','Fast concise','good']])))),
  'streamer-persona-test':story('Rehearse a persona reply',testPersona),
  'streamer-actions':story('Match an opening tag to an action',scene('opening-tag','Check an opening tag','route',
    beat(3,'Enable Question, then enter a message beginning with its tag.',panel('source','Message to check','text',[['Message','[q] What should we play?','active']]),panel('rule','Action tags','list',[['[q]','Question · On'],['[f]','Flirt · Off']])),
    beat(4,'Choose Check tag. The opening tag picks the action before a model is used.',panel('source','Message to check','text',[['Opening tag','[q]','active']]),panel('match','Tag preview','card',[['Matched action','Question','good']])),
    beat(4,'Open View action instructions to see the prompt that would accompany the remaining words.',panel('match','Tag preview','card',[['Viewer text','What should we play?'],['Instructions','Answer the viewer’s question briefly.']])),
    beat(4,'Move the tag into the middle and check again. The message takes the normal conversation path.',panel('source','Message to check','text',[['Message','Hi [q] what should we play?']]),panel('match','Tag preview','card',[['Result','Normal conversation','good']])))),
  'streamer-action-editor':story('Write an action and its prompt',scene('define','Build a custom opening tag','route',
    beat(3,'Give the action a name and a distinct opening tag.',panel('edit','Edit action','form',[['Action name','Good luck'],['Tags and patterns','[luck]','active']])),
    beat(4,'Choose the prompt language and describe the reply you want.',panel('edit','Edit action','form',[['Prompt language','English'],['Model instructions','Wish the viewer luck in one warm sentence.','active'],['Additional instructions','Use their name when given.']])),
    beat(4,'Enable the action, save it and check a matching message.',panel('edit','Edit action','form',[['Enable this action','On','good']]),panel('check','Check a tag','text',[['Message','[luck] Alex','active']])),
    beat(3.5,'The tag selects Good luck. The model would receive Alex as the viewer text.',panel('check','Tag preview','list',[['Matched action','Good luck','good'],['Viewer text','Alex']])))),
  'streamer-stream-context':story('Give replies the context of this stream',scene('background','Save the topic for future replies','route',
    beat(4,'Turn on Use stream context in AI replies and enter today’s game or topic.',panel('context','Stream context','form',[['Use stream context','On'],['Current game','Chess'],['Topic','Solving endgame puzzles','active']])),
    beat(4,'Choose whether recent delivered messages should also be included.',panel('context','Stream context','form',[['Topic','Solving endgame puzzles'],['Recent messages','Include two','active']])),
    beat(4,'Save the context, then preview the saved reply background.',panel('preview','Saved reply background','list',[['This stream','Chess · Solving endgame puzzles','good'],['Recent conversation','Up to two delivered messages']])))),
  'streamer-viewer-memory':story('Keep a useful note for a returning viewer',scene('viewer','Attach a note to the right viewer','board',
    beat(3,'Enable viewer memory and save the memory settings.',panel('memory','Viewer memory','form',[['Enabled','On','active']])),
    beat(4,'Find the viewer and check the donation provider before changing the note.',panel('viewer','Saved viewer','list',[['Name','Jamie'],['Provider','Streamlabs','active']])),
    beat(4,'Enter a useful preference, choose whether replies can use it, then save viewer notes.',panel('viewer','Viewer notes','form',[['Jamie','Enjoys endgame puzzles','active'],['Use this viewer’s memory','On']])),
    beat(4,'Preview the saved background for this viewer to check the result.',panel('viewer','Viewer context','card',[['Jamie · Streamlabs','Enjoys endgame puzzles','good']])))),
};

const original=panel('original','Original donation','text',[['Jamie','Thanksfor the stream!']]);
const prepared=panel('prepared','Prepared message','text',[['Text','Thanks for the stream!','good']]);
const repairPreview=scene('compare-words','Inspect the repaired wording','compare',
  beat(3,'Type the original message exactly as the viewer sent it.',original,panel('prepared','Private preview','card',[['Status','Waiting for a test','wait']])),
  beat(3.5,'Choose Run private analysis to try your current reading settings.',original,panel('prepared','Private preview','card',[['Status','Checking the message','active']])),
  beat(4,'Compare both lines. In this example a space separates “Thanks” and “for”.',original,prepared),
  beat(4,'Check What the voice will read before using these settings on stream.',prepared,panel('spoken','What the voice will read','text',[['Speech','Thanks for the stream!','good'],['Live delivery','Private preview only']])));

const repairLanguage=scene('choose-language','Prepare missing-space repair','board',
  beat(3.5,'Choose the language of the incoming donation.',panel('settings','Language & repair','form',[['Donation language','English','active'],['Restore missing spaces','Off']])),
  beat(4,'Turn on Restore missing spaces. For languages that use accents, you can also restore missing language characters.',panel('settings','Language & repair','form',[['Donation language','English'],['Restore missing spaces','On','active']])),
  beat(4,'Check Text repair readiness. If the selected model is missing, follow the download step before trying it.',panel('settings','Language & repair','form',[['Restore missing spaces','On']]),panel('readiness','Text repair readiness','card',[['Local model','Ready for private preview','good']])));

const readingChoices=scene('reading','Compare punctuation and reactions','compare',
  beat(3,'Use one short question to compare the reading choices.',panel('original','Original donation','text',[['Message','Another game? 😂']]),panel('options','Reading choices','form',[['Punctuation','Use punctuation for pauses'],['Express reactions as sounds','Off']])),
  beat(4,'Try Read punctuation names when you want the mark itself to be spoken.',panel('options','Reading choices','form',[['Punctuation','Read punctuation names','active'],['Express reactions as sounds','Off']]),panel('output','Example reading','text',[['Voice','Another game question mark']])),
  beat(4,'Try natural pauses and turn on reaction sounds. The emoji stays on screen while the voice laughs.',panel('options','Reading choices','form',[['Punctuation','Use punctuation for pauses'],['Express reactions as sounds','On','active']]),panel('output','Example reading','text',[['Voice','Another game? [laughter]','good']])),
  beat(4,'Run a private preview with your own phrase. Listen for punctuation by testing the resulting speech in Speech sandbox.',panel('output','Private preview','card',[['Look for','Prepared wording and spoken text'],['Try next','Test donation in Speech sandbox']])));
const customPronunciation=advancedScene('pronunciation','Give a name a spoken spelling','compare',
  beat(3,'Expand Custom pronunciation rules when a name regularly sounds wrong.',panel('written','Original donation','text',[['Jamie','Great run, Nyx!']])),
  beat(4,'Enter the written name followed by the spelling that should be spoken.',panel('rule','Custom pronunciation rules','form',[['Viewers write','Nyx'],['Voice reads','Nicks','active']])),
  beat(4,'Check the same sentence in Private preview. The displayed name stays as written.',panel('written','Displayed message','text',[['Original','Great run, Nyx!']]),panel('spoken','What the voice will read','text',[['Voice','Great run, Nicks!','good']]))); 

const analysisStories:Record<string,StreamerStory>={
  'streamer-analysis':story('Prepare a donation for speech',
    scene('draft','Set up a private reading draft','board',
      beat(3,'Enable donation analysis and choose the language of your example.',panel('draft','Donation analysis','form',[['Enabled','On','active'],['Language','English']])),
      beat(3,'Turn on a reading option you want to test.',panel('draft','Donation analysis','form',[['Restore missing spaces','On','active']])),
      beat(3.5,'Open Private preview to see how the draft changes a real phrase.',panel('draft','Donation analysis','form',[['Restore missing spaces','On']]),panel('sample','Private preview','text',[['Sample','Thanksfor the stream!','active']]))),
    repairPreview,
    scene('activate','Use the checked wording on stream','route',
      beat(3,'After a change, run the private preview again.',panel('check','Preview status','card',[['Reading options','Edited'],['Prior result','Needs another check','wait']])),
      beat(3.5,'Compare the updated spoken wording with the original.',original,prepared),
      beat(4,'Choose Save analysis settings to apply the checked choices to future donations.',panel('check','Analysis settings','card',[['Status','Saved','good'],['Applies to','Future donations']])))),
  'streamer-analysis-language':story('Restore the words of a donation',repairLanguage,repairPreview),
  'streamer-analysis-reading':story('Choose how punctuation and reactions sound',readingChoices,customPronunciation),
  'streamer-emotes':story('Give a 7TV emote a spoken name',scene('emote','Follow one emote from chat to speech','route',
    beat(3.5,'Enter your 7TV set and choose Load 7TV emotes.',panel('set','7TV emotes','form',[['Emote set','Channel set'],['Load 7TV emotes','Selected','active']])),
    beat(4,'Find a recognized code in the cached set. Choose how to read recognized emotes.',panel('set','Cached emotes','list',[['KEKW','Recognized','good']]),panel('rule','Read recognized 7TV emotes','form',[['Mode','Read emote descriptions','active']])),
    beat(4,'Under Custom 7TV pronunciations, enter the code and the exact words you want to hear.',panel('rule','Custom pronunciation','form',[['Emote code','KEKW'],['Say this instead','Big laugh','active']])),
    beat(4,'Check a sample in Private preview, then save your reading choices for future donations.',panel('chat','Original donation','text',[['Jamie','Great game KEKW']]),panel('spoken','What the voice will read','text',[['Voice','Great game Big laugh','good']])))),
  'streamer-analysis-preview':story('Check a repair privately',repairPreview),
  'streamer-analysis-recent':story('Understand a previous donation',scene('history','Trace what the voice read','compare',
    beat(3,'Expand a donation under Recent donation analysis.',panel('history','Recent donations','list',[['Jamie','Thanksfor the stream!','active'],['Alex','Great game!']])),
    beat(4,'Compare the retained original, prepared and spoken text for that donation.',original,prepared,panel('spoken','What the voice read','text',[['Jamie','Thanks for the stream!','good']])),
    beat(4,'To try a different setting, copy the original wording into Private preview and run a new comparison.',panel('history','Earlier donation','card',[['Jamie','Delivered']]),panel('test','Private preview','form',[['Donation message','Thanksfor the stream!','active'],['Next action','Run private analysis']])))),
};

const cleanRule=panel('rule','Message rules','form',[['Banned words or phrases','spoiler'],['When a rule matches','Clean the message and keep the alert','active']]);
const blockedRule=panel('rule','Message rules','form',[['Banned words or phrases','spoiler'],['When a rule matches','Block the entire alert','active']]);
const testBlocked=panel('result','Private result','card',[['This alert will be blocked','No display or speech','stop']]);
const moderationPreview=scene('compare-outcomes','Test a match and a harmless message','compare',
  beat(3,'Enter a message containing the word on your list.',cleanRule,panel('message','Message to check','text',[['Original','No spoiler please','active']])),
  beat(4,'In clean mode the matching word is replaced before display and speech.',panel('message','Message to check','text',[['Original','No spoiler please']]),panel('result','Private result','text',[['Cleaned','No [filtered] please','good']])),
  beat(4,'Switch the draft to Block the entire alert and check the same sentence.',blockedRule,testBlocked),
  beat(4,'Try a friendly message too. The preview updates as you type.',panel('message','Message to check','text',[['Original','Great game, everyone!']]),panel('result','Private result','text',[['This message is allowed','Great game, everyone!','good']])));

const moderationWords=scene('word-list','Build a short word list','board',
  beat(3,'Turn on Enable message filtering.',panel('rule','Message rules','form',[['Enable message filtering','On','active'],['Word list','Empty']])),
  beat(4,'Add one whole word or phrase per line.',panel('rule','Message rules','form',[['Line 1','spoiler','active'],['Line 2','plot leak','active']])),
  beat(3.5,'Choose whether a match cleans the wording or blocks the alert. Test the draft before saving.',cleanRule,panel('next','Try a message','text',[['Message to check','No spoiler please']])));
const moderationPattern=advancedScene('pattern','Check an advanced pattern against a near match','compare',
  beat(3,'Use Advanced pattern rules when spelling variants need a shared rule.',panel('pattern','Advanced pattern rules','form',[['Pattern','spoile+r','active'],['Match behaviour','Block the entire alert']])),
  beat(4,'Try a word that contains the spelling variant in your pattern.',panel('message','Message to check','text',[['Sample','A spoileeer ahead!']]),testBlocked),
  beat(4,'Change the sample to a harmless phrase and check it still passes before saving.',panel('message','Message to check','text',[['Sample','A spoiled ending']]),panel('result','Private result','text',[['Allowed','A spoiled ending','good']]))); 

const moderationStories:Record<string,StreamerStory>={
  'streamer-moderation':story('Decide what reaches your overlay and voice',moderationWords,moderationPreview,
    scene('save','Apply the checked rules','route',
      beat(3,'Try a normal donation with your draft filter.',panel('draft','Private result','card',[['Great game!','Allowed','good']])),
      beat(3,'Choose Save changes once the outcomes match your policy.',panel('saved','Streamer settings','card',[['Message rules','Saved','good']])),
      beat(4,'Confirm that you checked the saved rules. Set human or automatic approval separately in Queue settings.',panel('saved','Moderation','list',[['Saved message rules','Checked','good']]),panel('next','Queue settings','form',[['Approval policy','Choose your review mode']])))),
  'streamer-moderation-words':story('Set words and phrases to filter',moderationWords,moderationPreview,moderationPattern),
  'streamer-moderation-preview':story('Try a message against your draft rules',moderationPreview),
  'streamer-symbols':story('Choose which special characters may pass',scene('character-rule','Test one symbol','compare',
    beat(3,'Under Special characters, choose Block the characters I choose.',panel('rule','Special characters','form',[['Policy','Block the characters I choose','active']])),
    beat(4,'Enter the actual character and test a message containing it.',panel('rule','Special characters','form',[['Characters to block','★','active']]),panel('message','Message to check','text',[['Original','Great★ game!']])),
    beat(4,'With cleaning selected, only the listed star disappears from this example.',panel('message','Message to check','text',[['Original','Great★ game!']]),panel('result','Private result','text',[['Cleaned','Great game!','good']])),
    beat(4,'Try a message with a different symbol to check the boundary, then save the rules.',panel('message','Message to check','text',[['Original','Great game! ♥']]),panel('result','Private result','text',[['Allowed','Great game! ♥','good']])))),
};

const presetName='Game night';
const liveOld=panel('live','Live settings','card',[['Current setup','Afternoon stream']]);
const libraryNew=panel('library','Preset library','list',[['Saved definition',presetName,'good']]);
const applyPreset=scene('apply','Use a saved preset for future alerts','route',
  beat(3,'Choose a preset and inspect its description and reported issues.',panel('library','Preset library','list',[['Selected',presetName,'active'],['Description','Short intro and clean captions']]),liveOld),
  beat(4,'Resolve any outstanding Streamer or Donation analysis draft before applying.',panel('draft','Unsaved settings','form',[['Existing draft','Save or discard before applying','wait']]),liveOld),
  beat(3.5,'With the draft resolved, choose Apply to new alerts.',panel('library','Preset library','form',[['Apply to new alerts',presetName,'active']]),liveOld),
  beat(4,'Check the Live preset status. The next incoming alert uses the applied choices.',panel('live','Live preset','card',[['Game night','Applied','good']]),panel('alert','Next incoming alert','list',[['Processing setup',presetName]])));

const presetStories:Record<string,StreamerStory>={
  'streamer-presets':story('Apply a processing preset to new alerts',applyPreset),
  'streamer-preset-create':story('Create a reusable processing preset',scene('create','Save the current settings to your library','route',
    beat(3,'Choose Save current settings as preset, or Customize a copy for a built-in preset.',panel('source','Preset library','list',[['Current settings','Ready to copy','active']])),
    beat(4,'Give the new preset a distinctive name, then review the options it will store.',panel('edit','Save processing preset','form',[['Preset name',presetName,'active'],['Description','A short intro and clear captions']])),
    beat(4,'Choose Save preset. You can now select it in Streamer or Speech sandbox.',libraryNew,liveOld))),
  'streamer-preset-edit':story('Edit the settings saved in a preset',scene('edit','Update a saved definition','compare',
    beat(3,'Select your saved preset and open Edit all preset options.',panel('library','Preset library','list',[['Selected',presetName,'active']]),panel('definition','Saved definition','card',[['Restore missing spaces','Off']])),
    beat(4,'Change a processing option and review the value before saving.',panel('definition','Edit processing preset','form',[['Preset',presetName],['Restore missing spaces','On','active']])),
    beat(4,'Choose Save preset changes. Apply the revised preset to new alerts when you want it on stream.',panel('definition','Saved definition','list',[['Restore missing spaces','On','good']]),panel('next','Streamer','form',[['Available action','Apply to new alerts']])))),
  'streamer-preset-rename':story('Rename a saved processing preset',scene('rename','Change the name shown in the library','compare',
    beat(3,'Choose a saved preset, then open Rename.',panel('library','Preset library','list',[['Selected preset',presetName,'active']])),
    beat(4,'Type the new name and edit the description if needed.',panel('edit','Rename processing preset','form',[['Previous name',presetName],['Preset name','Friday game night','active']])),
    beat(4,'Choose Save name and find the renamed preset in the selector.',panel('library','Preset library','list',[['Saved preset','Friday game night','good']])))),
  'streamer-preset-delete':story('Remove a definition from your preset library',scene('delete','Check the named preset before deleting','route',
    beat(3,'Choose Delete on the saved preset you intend to remove.',panel('library','Preset library','list',[['Saved preset',presetName,'active'],['Another preset','Afternoon stream']])),
    beat(4,'Read the name in the confirmation. Cancel keeps the definition available.',panel('confirm','Delete processing preset','form',[['Delete this preset?',presetName,'wait'],['Keep it','Cancel']])),
    beat(4,'Choosing Delete preset removes that definition. Live and current test settings retain their applied values.',panel('library','Preset library','list',[['Available','Afternoon stream'],['Game night','Removed','stop']]),panel('applied','Already applied settings','card',[['Live and current test','Values retained','good']])))),
};

export const contentStories:Record<string,StreamerStory>={
  ...chatStories,
  ...Object.fromEntries(questionGroups.map((_,index)=>['streamer-persona-page-'+(index+1),questionnaireStory(index)])),
  ...analysisStories,
  ...moderationStories,
  ...presetStories,
};
