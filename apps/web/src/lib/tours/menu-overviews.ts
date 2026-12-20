import type {ScreenDemo} from '@/components/tours/screen-demo-types';
import type {Tour,TourStep,WorkspaceMenu} from './types';

// A sidebar entry introduces the destinations in that workspace. Selecting a
// tab replaces this overview with the illustrated guide for just that task.
type Stop={
  tab:string;title:string;instruction:string;visual:TourStep['visual'];kind:ScreenDemo['kind'];
  label:string;value:string;action:string;result:string;example:string;
};
type Overview={title:string;surface:string;stops:[Stop,Stop,Stop,...Stop[]]};
type IllustratedMenu=Exclude<WorkspaceMenu,'streamer'|'launchpad'>;
const menus:Record<IllustratedMenu,Overview>={
  voices:{title:'Find your way around My Voices',surface:'My Voices',stops:[
    {tab:'Add a voice',title:'Choose a source for your voice',instruction:'Use a microphone for a new take, upload a clean WAV, or choose YouTube / media to find speakers in a longer recording.',visual:'capture',kind:'wave',label:'Recording',value:'Alex · Everyday take.wav',action:'Upload WAV',result:'One clean take',example:'Hello, the next round is about to start!'},
    {tab:'Recordings',title:'Keep the source recordings',instruction:'Open Recordings to listen to the takes you saved and check which recording belongs to a voice.',visual:'storage',kind:'list',label:'Recording',value:'Everyday take.wav',action:'Open Recordings',result:'Saved takes',example:'Alex · English · Everyday take'},
    {tab:'Voices',title:'Hear a saved voice',instruction:'Find its card in Voices and use its test action to generate a private sentence in the sandbox.',visual:'play',kind:'wave',label:'Voice',value:'Alex · English',action:'Test this voice',result:'Private preview',example:'Thanks for being here!'},
    {tab:'Review generated audio',title:'Review a reading',instruction:'Choose Review generated audio to mark a problem in a WAV and attach a listening note to its time range.',visual:'inspect',kind:'timeline',label:'Interval',value:'00:05.20–00:06.10',action:'Mark the interval',result:'Listening note',example:'The last word becomes quiet.'}]},
  sandbox:{title:'Rehearse or try a private test',surface:'Greenroom',stops:[
    {tab:'Rehearsal',title:'Rehearse off air',instruction:'Connect OBS, check the scene and sound, and record a short rehearsal. Review the resulting video and its audio tracks before you stream.',visual:'capture',kind:'wave',label:'OBS',value:'Connected · Off air',action:'Start rehearsal',result:'Local recording',example:'Speak and trigger a test alert.'},
    {tab:'Voices',title:'Listen to a sentence',instruction:'Choose Text to speech, pick a saved voice and enter a short message. Generate it to hear a private preview.',visual:'play',kind:'wave',label:'Voice',value:'Alex · English',action:'Generate speech',result:'Private reading',example:'Hello everyone!'},
    {tab:'Voices',title:'Rehearse a donation',instruction:'Switch the test selector to Donations. Inspect the prepared wording and open overlay preview to see the alert.',visual:'design',kind:'overlay',label:'Sender and amount',value:'Nova · £10',action:'Test donation',result:'Private overlay',example:'Nova · Great game!'},
    {tab:'Personas',title:'Try a chat reply',instruction:'Open Personas for a private question. Choose the character, enter a tagged message and review the reply.',visual:'edit',kind:'form',label:'Question',value:'[q] What are we playing?',action:'Test the reply',result:'Private persona reply',example:'One more round!'}]},
  'cue-cards':{title:'Run a show with Cue Cards',surface:'Cue Cards',stops:[
    {tab:'Plan',title:'Build your show plan',instruction:'Start with Gameplay, Interview, or Community night. Arrange the segments and add your private talking points. Give timed segments a length.',visual:'edit',kind:'list',label:'Show plan',value:'Community night',action:'Save plan',result:'Reusable plan',example:'Welcome → Viewer games → Wrap-up'},
    {tab:'Run',title:'Keep the next cue in sight',instruction:'Start your show and open the compact panel alongside OBS. Use Next cue in the panel or Launchpad. Turn on OBS scene switching for the show if your cues should control scenes.',visual:'timeline',kind:'timeline',label:'Current cue',value:'Welcome · 2 min',action:'Next cue',result:'Viewer games',example:'Remind chat how to join the next round.'},
    {tab:'Questions',title:'Save chat questions for later',instruction:'Pin a recent chat message. You can also allow verified moderators to use !cue followed by a question. Mark each item answered after you cover it.',visual:'inspect',kind:'list',label:'Pinned questions',value:'Which mode is next?',action:'Mark answered',result:'Ready for the next question',example:'Keep your answers in the show.'}]},
  'chat-lens':{title:'Catch the important parts of chat',surface:'Chat Lens',stops:[
    {tab:'Source',title:'Choose a chat to read',instruction:'Try the sample or pair the browser companion with a public live chat. The companion reads the tab you choose and leaves your chat account controls alone.',visual:'connect',kind:'list',label:'Source',value:'Public chat',action:'Pair companion',result:'Chat connected',example:'Open the chat alongside the stream.'},
    {tab:'Focus',title:'Tell Chat Lens what matters to you',instruction:'Add your chat name to catch replies and follow the topics you care about. Choose a lightweight local model if you want highlights that need context.',visual:'edit',kind:'form',label:'Followed topic',value:'Next round',action:'Save focus',result:'Personal highlights',example:'A useful answer can rise above the emotes.'},
    {tab:'Highlights',title:'Catch up without reading every line',instruction:'Read key messages at the top and check their labels for the reason. Open recent chat for the surrounding conversation.',visual:'inspect',kind:'list',label:'Highlight',value:'Start time changed',action:'Read highlight',result:'Original chat message',example:'The next round starts in five minutes.'}]},
  models:{title:'Choose a voice model or prepare training',surface:'Models & training',stops:[
    {tab:'Speech models',title:'Find speech weights',instruction:'Browse Speech models for your language. Open the model details to check its files and whether it is ready on this computer.',visual:'inspect',kind:'list',label:'Language',value:'Polish',action:'Open model details',result:'Model availability',example:'OmniVoice · Installed'},
    {tab:'Fine-tuning',title:'Prepare examples in Advanced view',instruction:'To train an adapter, open Fine-tuning in Advanced view. Add clips from one speaker with accurate transcripts.',visual:'capture',kind:'wave',label:'Training recording',value:'Alex · clip 01.wav',action:'Check transcript',result:'Training example',example:'Let us meet tomorrow.'},
    {tab:'Fine-tuning',title:'Check training readiness',instruction:'Training setup reports hardware and dataset requirements. When training completes, Evaluate voice compares the adapter with its original voice.',visual:'wave',kind:'wave',label:'Comparison',value:'Base voice and trained adapter',action:'Compare the readings',result:'Listening comparison',example:'Shall we meet tomorrow?'}]},
  observability:{title:'Trace an operation in Observability',surface:'Observability',stops:[
    {tab:'Operations and progress',title:'See what is running',instruction:'Find a speech preview or installation in Operations and progress. Its stage and progress update as the work runs.',visual:'queue',kind:'meter',label:'Stage',value:'Generating speech',action:'View current operation',result:'Operation progress',example:'Private speech preview · Generating'},
    {tab:'Log history',title:'Find the relevant event',instruction:'Use the search, level and category filters to narrow the history to the operation you are investigating.',visual:'inspect',kind:'list',label:'Search',value:'preview',action:'Apply filters',result:'Matching entries',example:'Voice preview · Generation completed'},
    {tab:'Log history',title:'Keep the evidence',instruction:'Pause the live feed to read an entry, or download the displayed logs to keep a copy of the filtered history.',visual:'storage',kind:'list',label:'Displayed events',value:'Voice preview',action:'Download displayed logs',result:'Saved log file',example:'Filtered preview events'}]},
  addons:{title:'Find and open add-ons',surface:'Add-ons',stops:[
    {tab:'Add-ons',title:'Find an optional tool',instruction:'Open Add-ons in the sidebar. Your add-ons shows the tools on this computer. Look under Available to install for more.',visual:'inspect',kind:'list',label:'Available to install',value:'Akustia',action:'Find an add-on',result:'Install available',example:'Akustia creates music and singing.'},
    {tab:'Add-ons',title:'Install and check its status',instruction:'Choose Install and watch the status on the card. Use Try again if installation fails. If the card says Restart required, reopen Mymio before opening the add-on.',visual:'storage',kind:'list',label:'Add-on',value:'Akustia',action:'Install',result:'Check the status',example:'Open the add-on when it is ready.'},
    {tab:'Sidebar',title:'Open it from the sidebar',instruction:'Ready add-ons have an Open button and a shortcut under Add-ons. Use the chevron beside Add-ons to show or hide those shortcuts.',visual:'route',kind:'list',label:'Mymio sidebar',value:'Add-ons',action:'Show installed add-ons',result:'Open a ready tool',example:'Studio opens the video editor.'}]},
  studio:{title:'Make a highlight from your stream',surface:'Studio',stops:[
    {tab:'Video editor',title:'Cut a recording',instruction:'Choose a recording, mark a range or analyze what was said. Preview the selected passages and export the edit.',visual:'timeline',kind:'timeline',label:'Recording',value:'Final round',action:'Add to edit',result:'Highlight',example:'That last round changed everything.'},
    {tab:'Stream sources',title:'Save a live moment',instruction:'Start the OBS Replay Buffer before the action. Save the last moments, then open the replay to trim it. You can also choose Twitch clips or use a broadcast marker with a matching recording.',visual:'route',kind:'list',label:'Source',value:'OBS replay',action:'Save replay to Studio',result:'Editable recording',example:'Overtime comeback'},
    {tab:'Voiceover',title:'Narrate the edit',instruction:'Start a script with the selected transcript or write your own. Choose a saved voice and compile the narration.',visual:'wave',kind:'wave',label:'Script',value:'Closing line',action:'Generate voiceover',result:'Spoken narration',example:'Here is how the last round ended.'}]}
};

function chapter(s:Stop):TourStep{
  return {title:s.title,instruction:s.instruction,visual:s.visual,from:s.label,to:s.result,demo:{action:s.action,before:s.value,after:s.result}};
}
export function menuTour(id:IllustratedMenu):Tour{
  const {title,stops:[first,second,third,...rest]}=menus[id];
  return {id:'menu-'+id,title,steps:[chapter(first),chapter(second),chapter(third),...rest.map(chapter)]};
}
export function menuDemo(id:string,step:TourStep):ScreenDemo|null{
  if(!id.startsWith('menu-'))return null;
  const menu=menus[id.slice(5) as IllustratedMenu];
  const stop=menu?.stops.find(s=>s.title===step.title);
  if(!stop)return null;
  return {surface:menu.surface,tabs:[...new Set(menu.stops.map(s=>s.tab))],activeTab:stop.tab,kind:stop.kind,
    fields:[{label:stop.label,value:stop.value}],action:stop.action,result:stop.result,example:stop.example,frames:[stop.label,stop.action,stop.result]};
}
