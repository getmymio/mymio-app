import type {TourStep} from '@/lib/tours/types';
import {creationDemo} from './creation-demo';
import {toolsScreenDemo} from './tools-screen-demo';
import {menuDemo} from '@/lib/tours/menu-overviews';
import type {ScreenDemo} from './screen-demo-types';

// These fixtures illustrate the interface. They never read private data, query
// hardware, change a setting, or start the operation they depict.
type Topic={surface:string;fields:[string,string][];example:string;kind:ScreenDemo['kind']};
const topics:Record<string,Topic>={
  'settings-status':{surface:'Status & setup',fields:[['Speech runtime','Installed'],['Speech models','OmniVoice'],['Audio tools','Ready']],example:'Speech tools ready · Open My Voices',kind:'list'},
  'settings-processor':{surface:'Processing device',fields:[['Processing device','Automatic'],['Available device','NVIDIA GPU'],['Current activity','Idle']],example:'Automatic · GPU acceleration when available',kind:'meter'},
  'settings-memory':{surface:'Model memory',fields:[['Speech model memory','Hot'],['AI model memory','Automatic'],['Idle timeout','10 minutes']],example:'Next speech request · Model already loaded',kind:'meter'},
  'settings-backend':{surface:'Speech backend',fields:[['Speech engine','OmniVoice'],['Current backend','PyTorch'],['Prepared CPU model','OpenVINO']],example:'Saved backend · Ready for a private preview',kind:'list'},
  'settings-experiment':{surface:'OpenVINO trial',fields:[['Voice','Alex · English'],['Calibration','It is a beautiful day.'],['Comparison','Welcome back to the stream!']],example:'Original and trial · Same voice and sentence',kind:'wave'},
  'settings-expression':{surface:'Voice expression',fields:[['Donation language','English'],['Donation','Really? That was amazing!'],['Reference takes','Everyday · Excited']],example:'Really?  /  That was amazing!',kind:'timeline'},
  'settings-data':{surface:'Data & privacy',fields:[['Recording','alex-take-01.wav'],['Draft location','This browser'],['Save to','My Voices']],example:'alex-take-01.wav · Saved recording',kind:'list'},
  'settings-logs':{surface:'Logging preferences',fields:[['Live log viewer','On'],['Save log history','On'],['History','This computer']],example:'Speech preview · Generation completed',kind:'list'},
  observability:{surface:'Observability',fields:[['Search','generation'],['Level','Warning'],['Category','Speech']],example:'Speech generation · Warning · Details available',kind:'list'},
  'speech-models':{surface:'Speech models',fields:[['Language','Polish'],['Availability','All models'],['Model','OmniVoice']],example:'OmniVoice · Installed locally',kind:'list'},
  'word-timing':{surface:'Word timing',fields:[['Caption model','Word timing'],['Overlay','Kinetic reveal'],['Message','Welcome back to the stream!']],example:'Welcome  /  back to  /  the stream!',kind:'timeline'},
  'training-intro':{surface:'Fine-tuning',fields:[['Voice','Alex'],['Recording','everyday.wav'],['Language','English']],example:'My Voices · Private voice test',kind:'wave'},
  'training-recordings':{surface:'Recordings',fields:[['Training language','English'],['Recording','alex-01.wav'],['Transcript','We will meet at eight tomorrow.']],example:'alex-01.wav · Matching English transcript',kind:'wave'},
  'training-setup':{surface:'Training setup',fields:[['Base model','OmniVoice'],['Adapter name','Alex English'],['Training language','English']],example:'Alex English · Training readiness',kind:'list'},
  'training-sessions':{surface:'Training sessions',fields:[['Adapter','Alex English'],['Stage','Training'],['Progress','Epoch 2 of 4']],example:'Alex English · Completed adapter ready to compare',kind:'meter'},
  'training-evaluate':{surface:'Evaluate voice',fields:[['Adapter','Alex English'],['Base','OmniVoice'],['Test sentence','Shall we meet tomorrow?']],example:'Base recording  /  Adapter recording',kind:'wave'},
};

type Detail=[label:string,value:string,outcome:string,kind?:ScreenDemo['kind']];
const detail:Record<string,Detail>={
  'Set your guide preference':['Show screen guides automatically','Off','Show me how · Available on demand','form'],
  'Inspect the local connection':['Technical connection details','Local speech engine','Local address and API reference','list'],
  'Find setup help':['Audio tools','Needs repair','Setup help · Audio tool repair','list'],
  'Continue or repair':['Your next step','Speech tools ready','My Voices · Make your first voice','form'],
  'Apply your choice':['Processing device','Automatic','Saved · Automatic processing'],
  'Check a pending change':['Unsaved choice','CPU only','Saved choice restored · Automatic'],
  'Set the idle timeout':['Unload after','10 idle minutes','Idle timer · Model can release memory'],
  'Tune CPU usage':['Advanced CPU options','Speech threads','Speech and AI have separate controls'],
  'Check the saved state':['Model memory','Saved · Hot','Speech model stays loaded'],
  'Choose how long it stays loaded':['Speech model memory','Cold','Memory released after use'],
  'Check Vulkan':['Vulkan readiness','Graphics runtime installed','Vulkan · Available on this example device'],
  'Choose an optimized CPU model':['OpenVINO model','Completed local trial','Prepared model · Available to select'],
  'Follow the run':['Trial stage','Calibrating','Trial log · Calibration stage completed','meter'],
  'Check your computer':['Free storage','Available','Readiness · Review before starting','list'],
  'Choose the reading language':['Donation language','English','Hello everyone! · English reading'],
  'Group phrases by delivery':['Message','Well done! Great game!','Adjacent excited phrases · Grouped delivery'],
  'Explore word timing':['Words that follow your voice','Available','Timed overlay · Welcome / back / to the stream!'],
  'Identify browser drafts':['Browser draft','Everyday take','Keep a recording · Save or download WAV'],
  'Manage retained Live audio':['Local data','Generated streaming audio','Live audio and queue settings · Retention'],
  'Use the live drawer':['Log viewer','Enabled','Latest event · Voice preview ready'],
  'Search past events':['Retained history','Search: preview','Private speech preview · Completed'],
  'Find the operation':['Speech preview','Generating audio','Speech preview · Complete','meter'],
  'Read earlier entries':['History','Older entries','Earlier session · Local engine started'],
  'Recover a stale feed':['Live feed','Disconnected','Reconnected · Recent history refreshed'],
  'Keep the evidence':['Displayed entries','Filtered warnings','Log file · Displayed entries only'],
  'Add a model link':['Hugging Face link','k2-fsa/OmniVoice','Repository checked · Review required files'],
  'Manage the catalog':['Availability filter','On your device','Installed weights · OmniVoice'],
  'Check the files':['Model details','OmniVoice','Architecture, compatibility and required files'],
  'Prepare the model':['Word timing','Download required','Installed · Ready for word timing','meter'],
  'Import a longer recording':['Timed segments','chapter-01.srt','00:04–00:12  /  00:13–00:21','timeline'],
  'Set the training length':['Training epochs','4','Four passes over the selected set','meter'],
  'Tune the adapter':['Reserved sentence','We are heading to the coast in the morning.','Evaluation sentence kept out of training'],
  'Start when ready':['Training readiness','Hardware and data ready','Training sessions · Alex English queued','meter'],
  'Check its status':['Training stage','Epoch 2 of 4','Training in progress · View session'],
  'Compare the spoken words':['What you heard','Shall we meet today?','Expected tomorrow · Heard today','form'],
  'Keep your listening notes':['Preferred reading','Adapter','Evaluation report · Preference recorded','form'],
};

export function getScreenDemo(id:string,step:TourStep):ScreenDemo{
  const domain=menuDemo(id,step)??toolsScreenDemo(id,step)??creationDemo(id,step);
  if(domain)return domain;
  const topic=topics[id],extra=detail[step.title];
  const surface=topic?.surface??step.from;
  const fields=topic?.fields??[['Selection',step.from]];
  const tabs=id.startsWith('training-')?['Recordings','Training setup','Training sessions','Evaluate voice']:
    id.startsWith('settings-')?['Settings',surface]:[surface];
  const illustrated=extra?[[extra[0],extra[1]],...fields.filter(([label])=>label!==extra[0]).slice(0,2)]:fields;
  return {surface,tabs,activeTab:surface,fields:illustrated.map(([label,value])=>({label,value})),action:step.demo?.action??step.title,
    result:step.demo?.after??step.to,example:extra?.[2]??topic?.example??step.to,
    kind:extra?.[3]??topic?.kind??(step.visual==='timeline'?'timeline':step.visual==='wave'?'wave':step.visual==='storage'?'meter':'list'),
    frames:[extra?extra[0]:step.from,step.demo?.action??step.title,step.demo?.after??step.to]};
}
