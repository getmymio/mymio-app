import type {ReactElement} from 'react';
import type {TourStep} from '@/lib/tours/types';
import type {ScreenDemo} from './screen-demo-types';
import {VideoGuide,type VideoScene} from './studio-guide-video';
import {Head,Journey,Press,Sheet,Text,Tick,Voice,Wave,ink,muted,paper,rule,sea,wash,type Phase} from './studio-guide-illustrations';
import './studio-workspace-art.css';

type Drawing = 'draft'|'project'|'voice'|'reference'|'attach'|'settings'|'styles'|'quick'|'generate'|'split'|'captions'|'compile'|'reuse'|'listen'|'picture'|'mix'|'files'|'video'|'resume';

const chapters: Record<string, Drawing> = {
  'Pair a script with a voice':'voice', 'Generate the narration':'generate', 'Play the picture with the voice':'picture',
  'Write what the voice should say':'draft', 'Choose the speaker':'voice', 'Make the reading':'generate',
  'Check how the script splits':'split', 'Start with a generated reading':'generate', 'Check the reading':'listen',
  'Download the files':'files', 'Prepare both parts':'attach', 'Check the picture and words':'picture',
  'Save the finished video':'video', 'Name and manage the project':'project', 'Bring in the picture':'attach',
  'Generate subtitles with speech':'captions', 'Control the caption boundaries':'split', 'Direct a particular line':'styles',
  'Render an edit efficiently':'reuse', 'Choose a subtitle format':'files', 'Balance the video soundtrack':'mix',
  'Check a pending video export':'resume', 'Write the narration':'draft', 'Shape a phrase':'draft',
  'Take the draft to your narrator':'voice', 'Pick a saved voice':'voice', 'Check your reference':'reference',
  'Preview the narrator':'quick', 'Choose a short passage':'draft', 'Render one reading':'quick',
  'Listen to the result':'listen', 'Review the script and speaker':'voice', 'Choose timed subtitles':'captions',
  'Generate and listen':'generate', 'Check the caption breaks':'split', 'Render the blocks':'compile',
  'Check the finished track':'listen', 'Add the picture':'attach', 'Play the shared timeline':'picture',
  'Finish the video':'video', 'Choose how the text splits':'split', 'Adjust this project’s voice':'settings',
  'Reuse matching cues':'reuse', 'Choose a voice with style recordings':'styles', 'Plan the delivery':'styles',
  'Listen before exporting':'styles',
};

const fallback: Record<string, Drawing> = {
  'menu-studio':'draft', 'studio-edit':'draft', 'studio-edit-advanced':'draft', 'studio-blocks':'split',
  'studio-listen':'listen', 'studio-timeline':'compile', 'studio-video-export':'video',
  'studio-script-editor':'draft', 'studio-choose-project-voice':'voice', 'studio-quick-test':'quick',
  'studio-generate-voiceover':'generate', 'studio-compile-timeline':'compile', 'studio-picture-preview':'picture',
  'studio-project-settings':'settings', 'studio-speaking-styles':'styles',
};

const first = 'The sun is rising.';
const second = 'The city is waking up.';
type ScriptLines = readonly [string, string];
const projectLines:ScriptLines = [first,second];
function linesFor(id:string,title:string,kind:Drawing):ScriptLines {
  if(kind==='styles')return ['Really?', 'That is great!'];
  if(id==='studio-quick-test')return ['We are about to begin!',''];
  if(id==='studio-compile-timeline')return ['Good morning.','Let us begin!'];
  if(id==='studio-script-editor')return title==='Write the narration'?[second,'']:['Good morning, everyone!',''];
  if(id==='studio-choose-project-voice'&&title==='Preview the narrator')return [second,''];
  return projectLines;
}

const videoSteps:Record<string,VideoScene>={
  'Find your first cut':'cut', 'Cut a recording':'cut', 'Ask Studio for a draft':'suggest',
  'Find highlights with Clip Farm':'scan', 'Keep a second version':'sequence', 'Make the clip and the Short':'formats',
  'Save what just happened':'buffer', 'Save a live moment':'buffer', 'Bring in a channel moment':'sources',
  'Match the clocks':'match', 'Bring the chat along':'ingest', 'Find the moment people noticed':'scan',
  'Keep the setup and the payoff':'review', 'Frame the Short':'frame', 'Decide which clips to keep':'decide',
  'Download the shortlist':'publish',
};

type SceneProps={kind:Drawing;phase:Phase;lines:ScriptLines;advanced:boolean;step:TourStep};

function Draft({kind,phase,lines,step}:SceneProps){
  const naming=kind==='project',edit=step.title==='Shape a phrase',done=phase==='result';
  return <>
    <Sheet x={24} y={22} w={521} h={336}>
      <Text x={24} y={39} size={21} weight={700}>{naming?'Project name':'Script editor'}</Text>
      <path d="M0 58h521" stroke={rule}/>
      <Text x={24} y={94} size={17} color={muted}>{naming?'Rename this draft':'Opening scene'}</Text>
      <g className="sga-type">
        <Text x={24} y={144} size={27} weight={650}>{naming?'Opening scene':edit&&phase==='input'?'Good morning everyone!':lines[0]}</Text>
        <Text x={24} y={189} size={27} weight={650}>{naming?'':lines[1]}</Text>
      </g>
      <g className="sga-after">
        <path d="M24 231h471" stroke={rule}/>
        <Tick x={35} y={276}/>
        <Text x={58} y={283} size={18}>{naming?'Find this version in Saved projects':edit?'A comma marks the greeting.':'Ready to choose a project voice'}</Text>
      </g>
    </Sheet>
    <Journey x={572} y={22} w={334} h={202}/>
    <Text x={574} y={263} size={18} color={muted}>{naming?'Saved projects':'Voiceover'}</Text>
    <Text x={574} y={302} size={24} weight={700}>{done&&naming?'Opening scene':naming?'New project':'City morning'}</Text>
    <path d="M574 337h330" stroke={rule} strokeWidth="3"/>
    <path d="M574 337h330" stroke={sea} strokeWidth="3" className="sga-write"/>
  </>;
}

function Speaker({kind,phase,lines}:SceneProps){
  const style=kind==='styles',settings=kind==='settings',reference=kind==='reference',done=phase==='result';
  return <>
    <Sheet x={24} y={20} w={327} h={340} fill={ink}>
      <Voice x={163} y={99} r={68}/>
      <Text x={163} y={208} color="white" center size={24} weight={700}>Alex · Studio</Text>
      <Text x={163} y={239} color={wash} center>{reference?'alex-01.wav':'Saved voice'}</Text>
      <Wave x={26} y={287} w={275} h={57} color={wash}/>
      <Head x={31} y={257} w={263} h={66}/>
    </Sheet>
    <Text x={388} y={51} weight={700} size={24}>{style?'Speaking styles':settings?'Project settings':reference?'Reference recording':'Project voice'}</Text>
    <Text x={388} y={90} color={muted}>{style?'Match each phrase to a recorded take.':settings?'Changes apply to this project.':reference?'Listen for one clear speaker.':'Select a saved profile, then try a line.'}</Text>
    {(style?[['Really?','Question'],['That is great!','Excited']]:settings?[['Recording','alex-01.wav'],['Pace','1.00×']]:reference?[['Everyday','00:08'],['Excited','00:06']]:[['Voice','Alex · Studio'],['Take','Everyday']]).map(([name,value],i)=>
      <g key={name} transform={'translate(388 '+(114+i*71)+')'}>
        <rect width="514" height="60" rx="7" fill={i===0||done?wash:'white'} stroke={rule}/>
        <Text x={15} y={37} size={20} weight={650}>{name}</Text>
        <Text x={301} y={37} color={sea}>{value}</Text>
        <Tick x={484} y={30} on={reference?!i:done||!i}/>
      </g>)}
    <g className="sga-after">
      <Text x={388} y={299} size={21} weight={650}>{style?'Question  →  Excited':lines[0]}</Text>
      <Wave x={390} y={338} w={505} h={41} seed={8}/>
    </g>
  </>;
}

function Cues({kind,phase,lines}:SceneProps){
  const reuse=kind==='reuse',split=kind==='split',compile=kind==='compile';
  const text=lines[1]?lines:projectLines;
  return <>
    <Text x={32} y={48} size={24} weight={700}>{split?'Subtitle blocks':reuse?'Reuse unchanged sentence audio':compile?'Compile timeline':'Include timed subtitles'}</Text>
    <Text x={32} y={84} color={muted}>{split?'Split method · Punctuation':reuse?'Edit the second sentence and compile again.':'Each block follows its spoken duration.'}</Text>
    <Press x={642} y={29} w={254} phase={phase}>{phase==='result'?(split?'2 blocks':'2 timed cues'):split?'Punctuation':kind==='captions'?'Generate voiceover':'Compile timeline'}</Press>
    <Sheet x={26} y={115} w={878} h={236}>
      {['0:00','0:01','0:02','0:03','0:04'].map((t,i)=>
        <Text x={26+194*i} y={34} key={t} size={16} color={muted}>{t}</Text>)}
      <path d="M24 48h830" stroke={rule}/>
      {[0,1].map(i=><g key={i} transform={'translate('+(i?376:24)+' 60)'}>
        <rect width={i?478:343} height="59" rx="6" fill={i?'#faead7':wash}/>
        <Text x={13} y={37} size={21} weight={650}>{i&&reuse?'The city is already waking up.':text[i]}</Text>
        <g className={i||!reuse?'sga-write':''}><Wave x={5} y={99} w={i?468:333} h={60} seed={i*9} color={i?'#995328':sea}/></g>
        <Text x={5} y={153} color={muted} size={16}>{reuse?(i?'Changed · new audio':'Unchanged · reused'):(i?'00:01.8 – 00:04.3':'00:00.0 – 00:01.8')}</Text>
      </g>)}
      <Head x={24} y={46} w={831} h={149}/>
    </Sheet>
  </>;
}

function Playback({kind,phase,lines,advanced,step}:SceneProps){
  const mix=kind==='mix',attach=kind==='attach',listen=kind==='listen'||kind==='picture',quick=kind==='quick';
  const secondLine=lines[1]||lines[0];
  const generate=advanced?'Compile timeline':'Generate voiceover';
  return <>
    <Journey x={22} y={20} w={493} h={256}/>
    {listen&&<g>
      <rect x="68" y="213" width="400" height="43" rx="7" fill={ink} opacity=".91"/>
      <g className="sga-line-first"><Text x={268} y={241} size={21} color="white" center>{lines[0]}</Text></g>
      <g className="sga-line-next"><Text x={268} y={241} size={21} color="white" center>{secondLine}</Text></g>
    </g>}
    <Text x={545} y={51} size={23} weight={700}>{mix?'Finish your video':attach?'Add video':listen?'Preview & export':quick?'Quick test':'Generate voiceover'}</Text>
    {mix?<>{['Original sound','Narration'].map((label,i)=><g key={label} transform={'translate(547 '+(98+i*73)+')'}>
      <Text x={0} y={0}>{label}</Text><path d="M0 26h340" stroke={rule} strokeWidth="6" strokeLinecap="round"/>
      <circle cx={i?300:248} cy="26" r="11" fill={sea} className={i?'':'sga-fader'}/>
    </g>)}
    <Text x={545} y={250} color={sea}>Check the words over the music.</Text></>:<>
      <Text x={545} y={95} size={20} color={muted}>{attach?'morning.webm':'Alex · Studio'}</Text>
      <Text x={545} y={138} size={21} weight={650}>{lines[0]}</Text>
      <Text x={545} y={170} size={21} weight={650}>{lines[1]}</Text>
      <Press x={545} y={214} w={274} phase={phase}>{phase==='result'?(attach?'Video attached':listen?'Playing preview':'Ready to play'):attach?'Add video':listen?'Play':quick?'Quick test':step.title==='Narrate the edit'?'Generate voiceover':generate}</Press>
    </>}
    <rect x="22" y="296" width="878" height="65" rx="7" fill={wash}/>
    <g className={listen||mix?'':'sga-write'}><Wave x={33} y={328} w={851} h={60}/></g>
    <Head x={34} y={294} w={849} h={68}/>
  </>;
}

function Delivery({kind,phase,advanced,step}:SceneProps){
  const files=kind==='files',resume=kind==='resume',done=phase==='result';
  const formats=files?advanced||step.title==='Choose a subtitle format'?['WAV','SRT','VTT']:['WAV','SRT']:['MP4'];
  return <>
    <Text x={32} y={51} weight={700} size={24}>{files?'Preview & export':resume?'Previous video export':'Finish your video'}</Text>
    <Journey x={32} y={76} w={387} h={192}/>
    <Text x={32} y={310} size={21} weight={650}>City morning</Text>
    <Text x={32} y={342} color={muted}>{resume?'Check the existing job first.':files?'Speech and captions':'morning.webm + morning.wav'}</Text>
    <Sheet x={468} y={22} w={436} h={336}>
      <Text x={23} y={41} weight={700} size={21}>{files?'Choose a download':done?'Video ready':'Video export'}</Text>
      {formats.map((format,i)=><g key={format} transform={'translate(22 '+(67+i*76)+')'}>
        <path d="M0 0h46l16 16v42H0z" fill={wash} stroke={sea}/>
        <path d="M46 0v16h16" stroke={sea} fill="none"/>
        <Text x={30} y={41} center color={sea} size={16} weight={700}>{format}</Text>
        <Text x={85} y={37} size={19}>morning.{format.toLowerCase()}</Text>
        <g className="sga-after"><Tick x={368} y={29}/></g>
      </g>)}
      {!files&&<>
        <rect x="24" y="166" width="382" height="9" rx="5" fill={rule}/>
        <rect x="24" y="166" width="382" height="9" rx="5" fill={sea} className="sga-write"/>
        <Press x={23} y={235} w={315} phase={phase}>{done?'Download MP4':resume?'Resume previous export':'Export voiceover video'}</Press>
      </>}
    </Sheet>
  </>;
}

function VoiceGuide(props:SceneProps){
  switch(props.kind){
    case 'draft': case 'project':return <Draft {...props}/>;
    case 'voice': case 'reference': case 'settings': case 'styles':return <Speaker {...props}/>;
    case 'split': case 'captions': case 'compile': case 'reuse':return <Cues {...props}/>;
    case 'files': case 'video': case 'resume':return <Delivery {...props}/>;
    default:return <Playback {...props}/>;
  }
}

export function renderStudioWorkspaceArt(id:string,demo:ScreenDemo,step:TourStep,phase:Phase):ReactElement|null {
  const baseVideo = id==='studio-video-cut'?'cut':id==='studio-stream-sources'?'buffer':id==='studio-clip-farm'?'ingest':null;
  if(!baseVideo&&!Object.hasOwn(fallback,id))return null;
  const video:VideoScene|null=videoSteps[step.title]??baseVideo;
  const advanced=['studio-edit-advanced','studio-blocks','studio-timeline','studio-compile-timeline','studio-quick-test'].includes(id);
  const kind=advanced&&['Make the reading','Start with a generated reading'].includes(step.title)?'compile':
    step.title==='Narrate the edit'?'generate':chapters[step.title]??fallback[id];
  return <svg viewBox="0 0 930 380" className="studio-workspace-art" data-studio-illustration={video??kind} data-studio-phase={phase} role="img" aria-label={demo.surface+'. '+step.title+'. '+step.instruction}>
    <rect width="930" height="380" rx="12" fill={paper}/>
    {video?<VideoGuide kind={video} phase={phase}/>:<VoiceGuide kind={kind} step={step} lines={linesFor(id,step.title,kind)} phase={phase} advanced={advanced}/>}
  </svg>;
}
