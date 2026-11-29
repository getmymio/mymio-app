import type {CSSProperties, ReactElement, ReactNode} from 'react';
import type {TourStep} from '@/lib/tours/types';
import type {ScreenDemo} from './screen-demo-types';
import type {WorkspaceArtPhase} from './workspace-art-phase';
import './studio-workspace-art.css';

type Phase = WorkspaceArtPhase;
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
const voice = 'Alex · Studio';
const ink = '#1e3558', blue = '#3958bc', teal = '#087765', amber = '#9b5712', purple = '#794a9f';
const softBlue = '#edf1ff', softGreen = '#def7ee', softGold = '#fff0d5', softPurple = '#f4eafa';

function Label({x,y,children,size=15,fill=ink,bold=false,anchor='start'}:{x:number;y:number;children:ReactNode;size?:number;fill?:string;bold?:boolean;anchor?:'start'|'middle'|'end'}) {
  return <text x={x} y={y} fill={fill} fontSize={size} fontWeight={bold?720:510} textAnchor={anchor}>{children}</text>;
}

function Box({x,y,w,h,fill='#fff',stroke='#c1cde1',r=10,children}:{x:number;y:number;w:number;h:number;fill?:string;stroke?:string;r?:number;children?:ReactNode}) {
  return <g transform={`translate(${x} ${y})`}><rect width={w} height={h} rx={r} fill={fill} stroke={stroke} strokeWidth="1.5"/>{children}</g>;
}

function FileIcon({x,y,format,fill=blue}:{x:number;y:number;format:string;fill?:string}) {
  return <g transform={`translate(${x} ${y})`}><path d="M4 1H30L42 13V47Q42 51 38 51H4Q1 51 1 47V5Q1 1 4 1Z" fill="white" stroke={fill} strokeWidth="2.2"/><path d="M30 1V13H42" fill="none" stroke={fill} strokeWidth="2"/><rect x="-2" y="24" width="47" height="19" rx="4" fill={fill}/><Label x={21} y={38} anchor="middle" size={12} fill="#fff" bold>{format}</Label></g>;
}

function Check({x,y,active=true}:{x:number;y:number;active?:boolean}) {
  return <g transform={`translate(${x} ${y})`}><circle r="9" fill={active?teal:'#f2f5fa'} stroke={active?teal:'#aab5c8'} strokeWidth="1.5"/>{active&&<path d="M-4 0L-1 3L4 -3" fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/>}</g>;
}

function Arrow({x,y}:{x:number;y:number}) {
  return <g transform={`translate(${x} ${y})`} fill="none" stroke={blue} strokeWidth="2.5" strokeLinecap="round"><path d="M0 0H48 M42 -6L49 0L42 6"/><circle className="studio-art-packet" cy="0" r="4.3" fill={blue} stroke="white" strokeWidth="1"/></g>;
}

function Wave({x,y,w,h,color=blue,seed=0,draw=false}:{x:number;y:number;w:number;h:number;color?:string;seed?:number;draw?:boolean}) {
  const n=Math.max(12,Math.floor(w/5));
  const path=Array.from({length:n},(_,i)=>{
    const t=(i+.5)/n, env=.14+.83*Math.abs(Math.sin(t*Math.PI*3.4+.3))*Math.pow(Math.sin(Math.PI*t),.45);
    const a=Math.max(1,(.27+.7*Math.abs(Math.cos((i+seed)*1.83)*Math.sin(i*.63+1)))*env*h/2);
    return `M${((i+.5)*w/n).toFixed(1)} ${(-a).toFixed(1)}v${(2*a).toFixed(1)}`;
  }).join(' ');
  return <g transform={`translate(${x} ${y})`}><path d={`M0 0H${w}`} stroke={color} opacity=".4"/><g className={draw?'studio-art-reveal':undefined}><path d={path} stroke={color} strokeWidth={Math.min(3,w/n*.58)} strokeLinecap="round"/></g></g>;
}

function Skyline({x,y,w,h,animated=false}:{x:number;y:number;w:number;h:number;animated?:boolean}) {
  return <svg x={x} y={y} width={w} height={h} viewBox="0 0 320 116" preserveAspectRatio="none" overflow="hidden" aria-hidden="true">
    <rect width="320" height="116" fill="#e3eaff"/><path d="M0 57 Q66 43 108 48 T320 32V116H0Z" fill="#f6d3ac"/>
    <g className={animated?'studio-art-sun':undefined}><circle cx="239" cy="48" r="19" fill="#ffbc4e"/><circle cx="239" cy="48" r="23" fill="none" stroke="#f8c66f" strokeWidth="2"/></g>
    <path d="M0 80L22 70L32 73L48 61L71 72L93 48L132 68L158 54L188 72L218 58L259 74L285 56L320 76V116H0Z" fill="#a8b9d4"/>
    <path d="M0 95H6V72H20V82H27V62H41V86H55V72H68V93H76V69H82V56H95V66H102V89H118V75H140V82H154V61H178V93H191V77H208V90H220V67H225V57H238V71H245V91H251V79H265V63H283V89H300V73H319V95H320V116H0Z" fill="#566e96"/>
    <path d="M0 100H25V91H43V100H56V90H71V105H84V83H102V98H125V88H145V104H167V78H181V103H204V94H225V103H253V85H272V101H297V92H320V116H0Z" fill="#304565"/>
    <path d="M31 69V73M36 69V73M86 62V66M91 62V66M161 68V72M168 68V72M230 63V67M275 69V73M89 89V94M173 84V89M261 92V96" stroke="#ffe3a4" strokeWidth="2.5"/>
  </svg>;
}

function Portrait({x,y}:{x:number;y:number}) {
  return <g transform={`translate(${x} ${y})`}>
    <rect width="59" height="62" rx="12" fill="#dce5ff"/><path d="M4 62Q7 43 23 40H36Q53 43 56 62" fill="#4b63aa"/>
    <path d="M24 34V43Q29 49 35 43V33" fill="#bd7d62"/><ellipse cx="30" cy="24" rx="14" ry="17" fill="#e4a787"/>
    <path d="M15 25Q8 5 25 6Q47 1 46 22Q35 20 29 12Q26 22 15 25" fill="#3f3847"/><path d="M20 24H26M34 24H39M27 32Q30 34 33 32" stroke="#634339" strokeWidth="1.8" strokeLinecap="round" fill="none"/>
  </g>;
}

function DraftArt({kind,phase,short,revising,lines}:{kind:'draft'|'project';phase:Phase;short:boolean;revising:boolean;lines:ScriptLines}) {
  const done=phase==='result', input=phase==='input', naming=kind==='project';
  return <>
    <Box x={20} y={15} w={528} h={224}>
      <path d="M0 39H528" stroke="#d7dfec"/><Label x={20} y={26} size={17} bold>{naming?'Project name':'Script editor'}</Label>
      <Label x={22} y={71} size={14} fill={blue} bold>{naming?'Name this project':short?'Short passage':'City morning'}</Label>
      {naming?<><rect x="20" y="86" width="483" height="50" rx="7" fill={softBlue} stroke={blue}/><Label x={34} y={118} size={23} bold>{input?'New project':'City morning'}</Label><Label x={23} y={174} size={17}>The script stays with this draft.</Label></>:<>
        <g className={input&&!lines[1]&&!revising?'studio-art-type':undefined}><Label x={23} y={113} size={25} bold>{revising&&input?'Good morning everyone!':lines[0]}</Label></g><g className={input?'studio-art-type':undefined}><Label x={23} y={151} size={25} bold>{lines[1]}</Label></g>
        {revising&&<Label x={23} y={150} size={15} fill={done?teal:amber}>{input?'Where should the narrator pause?':'A comma marks the greeting.'}</Label>}
        <path d="M23 176H465 M23 187H393" stroke="#dde3ef" strokeWidth="3" strokeLinecap="round"/>
        <Label x={23} y={211} size={13} fill="#536581">{short?'Quick test limit · 5,000 characters':revising?'Place the comma after “morning”.':'Punctuation shapes the reading'}</Label>
      </>}
    </Box>
    <Arrow x={565} y={124}/>
    <Box x={632} y={15} w={346} h={224} fill={input?'#f5f7fb':softBlue}>
      <Label x={21} y={31} size={17} bold>{naming?'Project draft':short?'Quick test':'Project voice'}</Label>
      {naming?<><FileIcon x={23} y={63} format="DRAFT"/><Label x={86} y={87} size={20} bold>{input?'New project':'City morning'}</Label><Label x={86} y={112} size={15}>Script and project choices</Label><Check x={32} y={160} active={done}/><Label x={52} y={165}>{done?'Named draft':'Edit the project name'}</Label><Label x={22} y={198} size={13}>New project asks before replacing this draft.</Label></>:<>
        <Portrait x={22} y={55}/><Label x={94} y={81} size={20} bold>{voice}</Label><Label x={94} y={106} size={14}>Saved narrator</Label>
        <rect x="22" y="142" width="301" height="48" rx="7" fill={input?'#e3e8f2':blue}/><Label x={172} y={172} anchor="middle" size={16} bold fill={input?ink:'white'}>{short?'Quick test':'Next: choose your voice'}</Label>
      </>}
    </Box>
  </>;
}

function NarratorArt({kind,phase,lines}:{kind:'voice'|'reference'|'settings'|'styles';phase:Phase;lines:ScriptLines}) {
  const input=phase==='input', done=phase==='result', style=kind==='styles', prefs=kind==='settings', ref=kind==='reference';
  return <>
    <Box x={20} y={14} w={356} h={227}>
      <Label x={20} y={29} size={18} bold>{prefs?'Project settings':'Project voice'}</Label><Portrait x={20} y={47}/><Label x={94} y={72} size={22} bold>{voice}</Label><Label x={94} y={96}>Saved voice profile</Label>
      {[['Everyday',blue,softBlue],...(style?[['Excited',purple,softPurple]]:[])].map(([label,color,bg],i)=><g key={label} transform={`translate(20 ${118+i*46})`}><rect width="317" height="40" rx="7" fill={bg}/><Label x={12} y={25} bold fill={color}>{label}</Label><Wave x={97} y={20} w={175} h={33} color={color} seed={i*4}/><Check x={294} y={20} active={!input||!i}/></g>)}
      {!style&&<Label x={21} y={197} size={14} fill="#536581">Main reference recording</Label>}
    </Box><Arrow x={394} y={125}/>
    <Box x={459} y={14} w={518} h={227} fill={done?softGreen:'#fff'}>
      <Label x={19} y={29} size={18} bold>{style?'Phrase delivery':prefs?'Project voice overrides':ref?'Reference recording':'Narration for City morning'}</Label>
      {prefs?<>{[['Reference recording','Everyday'],['Speech model','OmniVoice'],['Speaking speed',input?'1.00×':'0.95×']].map(([key,val],i)=><g key={key}><Label x={20} y={67+i*43}>{key}</Label><rect x="261" y={46+i*43} width="229" height="31" rx="5" fill={i===2?softBlue:'#f2f5fa'}/><Label x={272} y={66+i*43} bold>{val}</Label></g>)}<Label x={20} y={202} size={14} fill={teal}>These choices apply to this project.</Label></>:ref?<><FileIcon x={22} y={52} format="WAV"/><Label x={87} y={76} size={19} bold>Alex · Everyday</Label><Wave x={87} y={100} w={370} h={36}/><Label x={22} y={143} size={14} fill={blue} bold>Recorded words</Label><Label x={22} y={170} size={19}>A new day is beginning.</Label><Label x={22} y={204} size={14}>{done?'Correct the take in My Voices when needed.':'Listen and check the exact transcript.'}</Label></>:<>
        {lines.filter(Boolean).map((line,i)=><g key={line} transform={`translate(19 ${48+i*68})`}><rect width="480" height="56" rx="7" fill={style&&i?softPurple:softBlue}/><Label x={12} y={23} size={17} bold>{line}</Label><Label x={12} y={44} size={14} fill={style&&i?purple:blue}>{input?'Script phrase':style&&i?'Excited recording':'Everyday recording'}</Label>{!input&&<Wave x={257} y={29} w={199} h={38} color={style&&i?purple:blue} seed={3*i} draw={!done}/>}</g>)}
        <Label x={20} y={205} size={14} fill={teal}>{style?(done?'Preview these takes. Replan after edits.':'Available styles follow the saved recordings.'):(done?'Narrator selected for this script.':'Choose the saved voice for this project.')}</Label>
      </>}
    </Box>
  </>;
}

function CueArt({kind,phase,lines}:{kind:'split'|'captions'|'compile'|'reuse';phase:Phase;lines:ScriptLines}) {
  const result=phase==='result', input=phase==='input', reuse=kind==='reuse', splitting=kind==='split', captions=kind==='captions';
  const aligned=!splitting&&result, edit= 'The city is already waking up.';
  const seam=aligned||reuse?251:207;
  return <>
    <Box x={20} y={14} w={326} h={228}>
      <Label x={17} y={30} size={18} bold>{reuse?'Script change':captions?'Generate voiceover':'Script editor'}</Label>
      <Label x={17} y={70} size={17} bold>{lines[0]}</Label><Label x={17} y={99} size={17} bold>{reuse&&!input?edit:lines[1]}</Label>
      <path d="M17 119H308" stroke="#d2dbea"/><Label x={17} y={150} size={15} fill={blue} bold>{reuse?'Reuse unchanged sentence audio':captions?'Include timed subtitles':splitting?'Split by punctuation':'Subtitle blocks'}</Label>
      <Check x={26} y={182} active={!captions||!input}/><Label x={44} y={187} size={14}>{reuse?'Keep matching audio':captions?(input?'Off':'On'):splitting?'Break after each sentence':'Two blocks ready'}</Label>
    </Box><Arrow x={360} y={128}/>
    <Box x={424} y={14} w={553} h={228}>
      <Label x={16} y={28} size={18} bold>{splitting?'Subtitle blocks':reuse?'Compile the edited timeline':captions?'Voiceover + timed subtitles':'Compile timeline'}</Label>
      <Label x={17} y={56} size={14} fill={aligned?teal:amber} bold>{aligned?'Timings follow generated audio':splitting?'Preview the caption boundaries':reuse?'Match each sentence to its saved audio':'Estimated cue timings'}</Label>
      <g transform="translate(17 73)"><path d="M0 12H516" stroke="#9daec8"/>{[0,1,2,3,4].map(i=><g key={i}><path d={`M${i*127} 8v7`} stroke="#8a9cbb"/><Label x={i*127} y={4} size={11} anchor={i===4?'end':'start'}>{i===0?'0 s':i===4?'End':''}</Label></g>)}
        {[0,1].map(i=>{
          const x=i?seam+4:0,w=i?516-x:seam-4,waiting=captions&&input;
          return <g key={i} transform={`translate(${x} 20)`}><rect width={w} height="43" rx="6" fill={waiting?'#eef1f6':i?softPurple:softBlue}/><Label x={9} y={18} size={13} fill={i?purple:blue} bold>{waiting?'Optional cue':`Cue 0${i+1}`}</Label><Label x={9} y={34} size={14}>{i&&reuse&&!input?edit:lines[i]}</Label>
            <rect y="69" width={w} height="35" rx="5" fill={reuse&&!i?softGreen:softBlue}/>{splitting?<Label x={9} y={91} size={13}>{result?'Sentence boundary':'Punctuation break'}</Label>:(!input||reuse)&&<Wave x={6} y={86} w={w-12} h={29} seed={3*i} color={reuse&&!i?teal:blue} draw={!result&&(!reuse||Boolean(i))}/>}
            <Label x={2} y={127} size={13} fill={reuse&&!i?teal:ink}>{reuse?i?(result?'New reading':input?'Saved audio':'Render changed words'):'Reuse matching audio':splitting?'Editable in Script editor':aligned?'Speech-aligned':input?'Awaiting render':'Generating speech'}</Label>
          </g>;
        })}
        <path d={`M${seam} 17v111`} stroke={aligned?teal:'#9aa9bf'} strokeDasharray="3 3"/>
      </g>
    </Box>
  </>;
}

function GenerateArt({quick,phase,advanced,lines}:{quick:boolean;phase:Phase;advanced:boolean;lines:ScriptLines}) {
  const input=phase==='input', done=phase==='result';
  const action=quick||advanced?'Quick test':'Generate voiceover';
  return <>
    <Box x={20} y={14} w={328} h={227}>
      <Label x={18} y={31} size={18} bold>City morning</Label><Label x={18} y={69} size={18}>{lines[0]}</Label><Label x={18} y={95} size={18}>{lines[1]}</Label>
      <Portrait x={18} y={117}/><Label x={92} y={144} size={19} bold>{voice}</Label><Label x={92} y={166} size={14}>Everyday recording</Label><Label x={18} y={207} size={14} fill={blue}>{action}</Label>
    </Box><Arrow x={364} y={124}/>
    <Box x={430} y={14} w={547} h={227}>
      <Label x={20} y={31} size={18} bold>{done?'Preview & export':'Voiceover recording'}</Label>
      <rect x="20" y="50" width="507" height="86" rx="8" fill={softBlue}/><path d="M30 94H514" stroke="#c2cce2"/>
      {!input&&<Wave x={33} y={94} w={480} h={80} draw={!done} seed={2}/>}
      <Label x={20} y={164} size={18} fill={done?teal:blue} bold>{input?'Script and voice ready':done?'Reading ready':'Generating the narration'}</Label>
      <Label x={20} y={194} size={15}>{done?'Listen to voiceover':advanced&&!quick?'For aligned captions, choose Compile timeline.':quick?'One clip from the current passage':'Read both sentences with the project voice'}</Label>
    </Box>
  </>;
}

function MediaArt({kind,phase,advanced,compiled,lines}:{kind:'attach'|'picture'|'listen'|'mix';phase:Phase;advanced:boolean;compiled:boolean;lines:ScriptLines}) {
  const input=phase==='input', done=phase==='result', photo=kind!=='listen', mix=kind==='mix', attaching=kind==='attach';
  const imageReady=!(attaching&&input), labels=mix?['Clip range','Voiceover','Original audio']:photo?['Picture','Voiceover','Captions']:compiled?['Voiceover','Captions']:['Voiceover'];
  const [first,second]=lines;
  return <>
    <Box x={20} y={14} w={371} h={228}>
      <Label x={15} y={29} size={18} bold>{mix?'Finish your video':attaching?'Add video':photo?'Video preview':'Listen to voiceover'}</Label>
      {photo?<>{imageReady?<><Skyline x={15} y={42} w={341} h={125} animated={!attaching}/>{!attaching&&!mix&&<g><rect x="67" y="135" width="238" height="25" rx="5" fill="#192a43" opacity=".9"/><g className="studio-art-caption-first"><Label x={186} y={152} size={15} fill="#fff" anchor="middle">{first}</Label></g><g className="studio-art-caption-second"><Label x={186} y={152} size={15} fill="#fff" anchor="middle">{second}</Label></g></g>}</>:<><rect x="15" y="42" width="341" height="125" rx="5" fill={softBlue} stroke={blue} strokeDasharray="5 5"/><FileIcon x={52} y={73} format="VIDEO"/><Label x={115} y={99} size={20} bold>morning.webm</Label><Label x={115} y={124} size={14}>MP4 or WebM</Label></>}</>:<><rect x="15" y="42" width="341" height="125" rx="5" fill={softBlue}/><Wave x={29} y={104} w={312} h={97}/></>}
      <Label x={16} y={199} size={15} bold>{attaching?(input?'Select a local video':'morning.webm'):mix?'Original sound level':photo?'Picture follows the narration':'Audio playback'}</Label>
      {mix?<Label x={351} y={199} anchor="end" size={17} bold fill={teal}>{input?'65%':'20%'}</Label>:<g transform="translate(309 186)"><circle cx="18" cy="10" r="13" fill={blue}/><path d="M15 4L24 10L15 16Z" fill="#fff"/></g>}
    </Box>
    <Box x={406} y={14} w={572} h={228}>
      <Label x={14} y={29} size={18} bold>{mix?'Clip, background audio & subtitles':attaching?'Project media':advanced?'Project timeline':'Preview & export'}</Label>
      <g transform="translate(116 47)">
        <path d="M0 8H433" stroke="#a4b2c7"/>{[0,1,2,3,4].map(i=><g key={i}><path d={`M${i*107} 5v7`} stroke="#8294af"/><Label x={i*107} y={1} size={11} anchor={i===4?'end':'start'}>{i*2} s</Label></g>)}
      </g>
      {labels.map((label,i)=>{
        const y=68+i*39;
        return <g key={label}><Label x={14} y={y+20} size={14} bold>{label}</Label><rect x="116" y={y} width="433" height="30" rx="4" fill={label==='Captions'?softPurple:label==='Original audio'?softGreen:softBlue}/>
          {label==='Picture'?imageReady&&Array.from({length:8},(_,n)=><Skyline key={n} x={117+n*54} y={y+1} w={52} h={28}/>):label==='Clip range'?<><rect x={input?116:156} y={y+2} width={input?430:340} height="26" fill="#d2dbff"/>{[input?118:156,input?545:496].map(x=><path key={x} d={`M${x} ${y+1}v28`} stroke={blue} strokeWidth="4"/>)}</>:label==='Captions'?<><path d={`M321 ${y}v30`} stroke="#fff" strokeWidth="3"/><Label x={125} y={y+20} size={14}>{first}</Label><Label x={325} y={y+20} size={14}>{second}</Label></>:label==='Original audio'?<Wave x={122} y={y+15} w={423} h={input?28:11} color={teal}/>:<Wave x={122} y={y+15} w={423} h={29} color={blue} seed={1}/>}</g>;
      })}
      {!attaching&&!mix&&<g transform="translate(116 59)"><g className="studio-art-playhead"><path d={`M0 4V${labels.length*39+1}`} stroke="#b13c65" strokeWidth="2.4"/><path d="M-5 0H5V4L0 9L-5 4Z" fill="#b13c65"/></g></g>}
      {!photo&&!compiled&&<><Label x={15} y={148} size={15} fill={teal} bold>One narration track</Label><Label x={15} y={174} size={14}>Listen for pronunciation and pace.</Label></>}
      <Label x={14} y={207} size={14} fill={mix||attaching?teal:ink}>{mix?(done?'Voiceover stays clear above the original audio.':'Set clip boundaries and the original sound level.'):attaching?(imageReady?'Video attached to this project.':'Choose a file to fill the picture track.'):'Seek or play to hear the matching words.'}</Label>
    </Box>
  </>;
}

function ExportArt({kind,phase,formats}:{kind:'files'|'video'|'resume';phase:Phase;formats:boolean}) {
  const done=phase==='result', input=phase==='input', files=kind==='files', resume=kind==='resume';
  return <>
    <Box x={20} y={14} w={380} h={228}>
      <Label x={18} y={30} size={18} bold>{resume?'Previous video export':files?'Preview & export':'Finish your video'}</Label>
      {resume?<><FileIcon x={23} y={64} format="MP4"/><Label x={89} y={87} size={18} bold>City morning</Label><Label x={89} y={112} size={15}>Earlier submission</Label><Label x={21} y={173} size={16} bold fill={blue}>Resume previous export</Label><Label x={21} y={202} size={14}>Check the existing job.</Label></>:<>
        {(files?[['Generated voiceover','morning.wav'],['Timed captions','Speech-aligned cues']]:[['Picture','morning.webm'],['Generated voiceover','morning.wav']]).map(([t,v],i)=><g key={t}><Check x={30} y={64+i*58}/><Label x={53} y={63+i*58} size={16} bold>{t}</Label><Label x={53} y={84+i*58} size={14}>{v}</Label></g>)}
        <Label x={20} y={193} size={15} fill={blue} bold>{files?'Choose a download':'Export voiceover video'}</Label>
      </>}
    </Box><Arrow x={419} y={126}/>
    <Box x={485} y={14} w={491} h={228}>
      <Label x={18} y={31} size={18} bold>{files?'Download files':done?'Finished video':'Video export'}</Label>
      {files?<>{(formats?[['WAV',blue,'Audio'],['SRT',teal,'Subtitles'],['VTT',purple,'Web captions']]:[['WAV',blue,'Audio'],['SRT',teal,'Subtitles']]).map(([fmt,color,label],i)=><g key={fmt} transform={`translate(${20+i*151} 59)`}><FileIcon x={0} y={0} format={fmt} fill={color}/><Label x={0} y={79} size={16} bold>{label}</Label><Label x={0} y={100} size={14}>{'morning.'+fmt.toLowerCase()}</Label>{done&&<Check x={58} y={34}/>}</g>)}<Label x={18} y={204} size={14}>{formats?'Compiled captions use speech timings.':'SRT is available with generated timed subtitles.'}</Label></>:<>
        <Skyline x={18} y={47} w={158} h={69}/><Label x={192} y={73} size={19} bold>morning.mp4</Label><Label x={192} y={98} size={15}>{done?'Export complete':input?(resume?'Check its status':'Ready to submit'):'Rendering video'}</Label>
        <rect x="18" y="138" width="454" height="13" rx="6" fill="#e0e6ef"/>{!input&&<g className={done?undefined:'studio-art-reveal'}><rect x="18" y="138" width="454" height="13" rx="6" fill={done?teal:blue}/></g>}
        {done?<><Check x={29} y={186}/><Label x={53} y={192} size={17} fill={teal} bold>Download MP4</Label></>:<Label x={19} y={192} size={15}>{input?(resume?'Resume this export to see its progress.':'Submit the prepared picture and voiceover.'):'Keep Mymio open while the export runs.'}</Label>}
      </>}
    </Box>
  </>;
}

const phaseBase={input:0,action:.24,result:.65};
const phaseSpan={input:.24,action:.41,result:.35};

export function renderStudioWorkspaceArt(id:string,demo:ScreenDemo,step:TourStep,phase:Phase):ReactElement|null {
  if(!Object.hasOwn(fallback,id))return null;
  const advanced=['studio-edit-advanced','studio-blocks','studio-timeline','studio-compile-timeline','studio-quick-test'].includes(id);
  const kind=advanced&&['Make the reading','Start with a generated reading'].includes(step.title)?'compile':chapters[step.title]??fallback[id];
  const lines=linesFor(id,step.title,kind);
  let drawing:ReactElement;
  switch(kind){
    case 'draft': case 'project': drawing=<DraftArt kind={kind} phase={phase} short={id==='studio-quick-test'} revising={step.title==='Shape a phrase'} lines={lines}/>; break;
    case 'voice': case 'reference': case 'settings': case 'styles': drawing=<NarratorArt kind={kind} phase={phase} lines={lines}/>; break;
    case 'split': case 'captions': case 'compile': case 'reuse': drawing=<CueArt kind={kind} phase={phase} lines={lines}/>; break;
    case 'quick': case 'generate': drawing=<GenerateArt quick={kind==='quick'} advanced={advanced} phase={phase} lines={lines}/>; break;
    case 'attach': case 'picture': case 'listen': case 'mix': drawing=<MediaArt kind={kind} phase={phase} advanced={advanced} compiled={id==='studio-timeline'||id==='studio-compile-timeline'} lines={lines}/>; break;
    case 'files': case 'video': case 'resume': drawing=<ExportArt kind={kind} phase={phase} formats={advanced||step.title==='Choose a subtitle format'}/>; break;
  }
  const style={'--studio-start':phaseBase[phase],'--studio-scale':1/phaseSpan[phase]} as CSSProperties;
  return <svg viewBox="0 0 1000 256" className="studio-workspace-art" data-studio-illustration={kind} data-studio-phase={phase} style={style} role="img" aria-label={`${demo.surface}. ${step.title}. ${step.instruction}`}>
    <rect x=".75" y=".75" width="998.5" height="254.5" rx="15" fill="#edf3fc" stroke="#b4c4dd" strokeWidth="1.5"/>{drawing}
  </svg>;
}
