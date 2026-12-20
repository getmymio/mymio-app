import type {ReactElement,ReactNode} from 'react';
import {AudioLines, Check, CirclePause, FileAudio, FileJson, Film, Folder, Headphones, Link2, LockKeyhole, MessageCircle, Mic, Music2, Pencil, Play, Search, Settings2, ShieldCheck, Upload, UserRound, Video, Volume2} from 'lucide-react';
import type {TourStep} from '@/lib/tours/types';
import type {ScreenDemo} from './screen-demo-types';
import type {WorkspaceArtPhase} from './workspace-art-phase';
import './creation-workspace-art.css';

type Frame={id:string;demo:ScreenDemo;step:TourStep;phase:WorkspaceArtPhase};
const field=(demo:ScreenDemo,pattern:RegExp)=>demo.fields.find(row=>pattern.test(row.label))?.value;
function Words({x,y,width,text,size=22,muted=false}:{x:number;y:number;width:number;text:string;size?:number;muted?:boolean}){
  const lines:string[]=[];let current='';
  const limit=Math.floor(width/(size*.55));
  for(const word of text.split(/\s+/)){
    if(current&&(current+' '+word).length>limit){lines.push(current);current='';}
    current+=current?' '+word:word;
  }
  if(current)lines.push(current);
  return <text className={muted?'cwa-muted':'cwa-copy'} x={x} y={y} fontSize={size}>
    {lines.map((line,index)=><tspan key={index} x={x} dy={index?size*1.18:0}>{line}</tspan>)}
  </text>;
}
const label=(x:number,y:number,text:string)=><text x={x} y={y} className="cwa-label">{text}</text>;
const tiny=(x:number,y:number,text:string)=><text x={x} y={y} className="cwa-tiny">{text}</text>;
function Art({frame,family,children}:{frame:Frame;family:string;children:ReactNode}){
  return <svg className="creation-workspace-art" data-creation-art={family} data-phase={frame.phase} viewBox="0 0 1100 285" role="img" lang="en"
    aria-label={frame.phase==='result'?frame.demo.result:frame.phase==='action'?frame.demo.action:frame.step.title}><g aria-hidden="true">{children}</g></svg>;
}
const signal=[7,19,38,22,48,58,29,51,19,9,10,35,61,37,16,55,33,48,21,5,9,24,35,66,48,32,16,43,26,10];
function Wave({x,y,width,height=70,seed=0,quiet=false}:{x:number;y:number;width:number;height?:number;seed?:number;quiet?:boolean}){
  return <g transform={`translate(${x} ${y})`} className="cwa-wave">
    <path d={`M0 0h${width}`} className="cwa-axis"/>
    {signal.map((_,i)=>{const amp=signal[(i+seed)%signal.length]/66*height*(quiet?.24:1);return <rect key={i} x={i*width/signal.length} y={-amp/2} width={Math.max(2,width/signal.length*.54)} height={Math.max(2,amp)} rx={2}/>;})}
  </g>;
}
function Route({x,y,w}:{x:number;y:number;w:number}){
  return <g transform={`translate(${x} ${y})`}><path d={`M0 0h${w}m-8-7 8 7-8 7`} className="cwa-rail"/><path d={`M0 0h${w}`} pathLength="1" className="cwa-travel"/></g>;
}
function Landscape({x,y,scale=1}:{x:number;y:number;scale?:number}){
  return <g transform={`translate(${x} ${y}) scale(${scale})`}><rect width="228" height="124" rx="8" fill="#d9e9f8"/>
    <circle cx="176" cy="30" r="14" fill="#fce8b8"/><path d="m0 91 54-52 49 52 38-35 44 43 43-39v64H0Z" fill="#a4bfd6"/>
    <path d="m0 99 44-30 35 28 35-16 38 24 43-33 33 23v29H0Z" fill="#648aa5"/></g>;
}
function SourceChoices(f:Frame){
  const {phase,demo}=f;
  const inputs=[['Record microphone',Mic,'A new take'],['Upload WAV',FileAudio,'A clean recording'],['YouTube / media',Film,'A longer conversation']] as const;
  return <Art frame={f} family="voice-sources">
    {inputs.map(([name,Icon,hint],i)=><g key={name} transform={`translate(${24+i*356} 25)`}>
      <path d="M15 24h228l48 40v116q0 14-14 14H15q-11 0-11-13V37q0-13 11-13Z" className="cwa-paper"/>
      <path d="M242 25v40h47" className="cwa-fold"/><Icon x={27} y={52} size={52} strokeWidth={1.55} className={i===1?'cwa-teal':'cwa-blue'}/>
      {label(28,142,name)}{tiny(28,170,hint)}
    </g>)}
    {phase==='result'&&<g className="cwa-reveal"><Check x={29} y={244} size={19}/>{tiny(56,259,demo.result)}</g>}
  </Art>;
}
function CaptureArt(f:Frame,upload:boolean){
  const {phase,demo}=f;
  const file=field(demo,/^file$|upload a wav file|recording name/i)??'alex-everyday.wav';
  const text=field(demo,/exact transcript|^transcript$/i)??demo.example;
  const completed=phase==='result';
  return <Art frame={f} family={upload?'wav-recording':'microphone-recording'}>
    <g transform="translate(30 27)">
      {upload?<g className="cwa-file-slide">
        <path d="M31 13h130l45 45v127H31Z" className="cwa-paper"/><path d="M160 14v45h45" className="cwa-fold"/>
        <FileAudio x={58} y={43} size={43} strokeWidth={1.6} className="cwa-blue"/><Wave x={59} y={108} width={114} height={28}/>
        <Words x={53} y={154} width={145} size={16} text={file}/>
      </g>:<g transform="translate(33 6)">
        <rect x="52" y="17" width="78" height="112" rx="39" className="cwa-microphone"/>
        {[0,1,2,3,4].map(i=><path key={i} d={`M66 ${43+i*10}h48`} className="cwa-grille"/>)}
        <path d="M38 90v8a53 53 0 0 0 106 0V90m-53 62v27m-39 0h78" className="cwa-mic-stand"/>
        {phase==='action'&&<path d="M158 55q18 16 0 36m14-48q29 27 0 59" className="cwa-sound-rings"/>}
      </g>}
    </g><Route x={272} y={118} w={56}/>
    <g transform="translate(345 37)">
      <rect width="709" height="155" rx="16" className="cwa-paper"/>
      {upload?<Upload x={19} y={15} size={22} className="cwa-blue"/>:<Mic x={19} y={15} size={22} className="cwa-blue"/>}
      {label(55,33,upload?'WAV recording':'Microphone take')}
      <Wave x={22} y={91} width={653} height={70}/>{phase!=='result'&&<rect x={22} y={51} width="655" height="79" className="cwa-wave-cover"/>}
      <path d="M20 139h654" className="cwa-axis"/>
      <circle cx="674" cy="26" r="7" className={completed?'cwa-green-fill':'cwa-live-indicator'}/>
    </g>
    <g transform="translate(349 213)">{phase==='input'?<Play x={0} y={0} size={23}/>:phase==='action'?<Pencil x={0} y={0} size={23}/>:<Check x={0} y={0} size={23}/>}
      <Words x={36} y={20} width={656} size={19} text={completed?text:phase==='action'?demo.action:upload?'Choose one clean WAV file.':'Record one clear sentence.'}/></g>
    {tiny(55,246,upload?'One speaker · WAV':'One speaker · everyday voice')}
  </Art>;
}
function MediaArt(f:Frame){
  const {phase,demo,id}=f;
  const loc=field(demo,/^range$|source range|passage/i)??'00:20–01:20';
  const classify=/speakers|groups|speaker group|turn|results|saved voices|cleanup|candidate|unused|profile/i.test(demo.action+' '+demo.result);
  const url=id.includes('youtube')||/link/i.test(demo.action);
  return <Art frame={f} family="media-speakers">
    <g transform="translate(27 37)"><rect width="262" height="167" rx="14" className="cwa-dark"/>
      <Landscape x={17} y={16}/><path d="m120 57 31 19-31 20z" fill="#fff"/><path d="M16 149h226" className="cwa-video-rule"/>
    </g>{url?<Link2 x={32} y={221} size={20}/>:<Video x={32} y={221} size={20}/>}
    <Words x={63} y={238} width={231} size={17} text={url?'YouTube passage':'Local media file'}/>
    <Route x={297} y={118} w={41}/>
    <g transform="translate(353 30)">
      {label(0,24,classify?'Speaking turns':'Selected passage')}
      {tiny(445,24,loc)}
      <rect x="0" y="44" width="699" height="50" rx="9" className="cwa-track"/>
      {[0,1,2,3].map(i=><g key={i} transform={`translate(${9+i*173} 48)`}>
        <rect width="155" height="41" rx="4" className={i===1||i===3?'cwa-speaker-two':'cwa-speaker-one'}/>
        <Wave x={7} y={20} width={138} height={26} seed={i*3}/>
      </g>)}
      {phase==='action'&&<rect y="40" width="5" height="58" rx="2" className="cwa-scanning-playhead"/>}
      {phase==='result'&&classify?<g className="cwa-reveal">
        <path d="M84 99v20h101m71-20v42h193" className="cwa-rail"/>
        <rect x="46" y="126" width="190" height="53" rx="11" className="cwa-speaker-one"/>
        <UserRound x={60} y={139} size={21}/>{label(89,158,'Speaker 1')}
        <rect x="459" y="126" width="191" height="53" rx="11" className="cwa-speaker-two"/>
        <UserRound x={473} y={139} size={21}/>{label(502,158,'Speaker 2')}
      </g>:<g><path d="M16 118v9h501v-9" className="cwa-selection"/><Words x={21} y={156} width={640} text={phase==='input'?demo.fields[0].value:phase==='action'?demo.action:demo.result} size={20}/></g>}
    </g>
  </Art>;
}
function ArchiveArt(f:Frame,imports:boolean){
  const {phase,demo}=f;const name=field(demo,/zip file|package name|save as|^file$/i)??'show-voices.zip';
  return <Art frame={f} family={imports?'unpack-voice':'pack-voice'}>
    <g transform="translate(35 42)">
      <path d="M9 151q-9 0-9-11V26q0-12 15-12h72l20 17h163v120Z" className="cwa-folder"/>
      <path d="M8 150 20 72h251l-15 78Z" className="cwa-paper"/><Folder x={43} y={84} size={26}/>{label(82,104,'My Voices')}
      {tiny(44,132,'Profiles & reference takes')}
    </g>
    <g transform="translate(360 31)" className="cwa-file-group">
      {[['Profile','voice.json',FileJson],['Reference','everyday.wav',FileAudio]].map((v,i)=>{const [a,b,Icon]=v as [string,string,typeof FileJson];return <g key={a} transform={`translate(${i*102} ${i*46})`}>
        <path d="M0 6h123l22 24v101H0Z" className="cwa-paper"/><path d="M123 6v23h21" className="cwa-fold"/>
        <Icon x={13} y={21} size={28} className={i?'cwa-teal':'cwa-blue'}/>{label(12,79,a)}{tiny(12,104,b)}
      </g>;})}
    </g>
    <g transform={imports?'translate(338 0) scale(-1 1)':'translate(0 0)'}><Route x={imports?-2:280} y={133} w={52}/></g>
    <g transform={imports?'translate(1425 0) scale(-1 1)':undefined}><Route x={675} y={133} w={65}/></g>
    <g transform="translate(792 28)">
      <path d="M5 16h180l39 37v137H5Z" className="cwa-archive"/><path d="M185 16v38h38" className="cwa-fold"/>
      {Array.from({length:9},(_,i)=><rect key={i} x={28+i%2*7} y={20+i*9} width="8" height="9" fill="#447482"/>)}
      <rect x={27} y={99} width={18} height={27} rx={4} className="cwa-paper"/>{label(59,95,'ZIP')}<Words x={21} y={157} width={194} size={19} text={name}/>
    </g>
    <Words x={36} y={259} width={998} size={19} text={phase==='result'?demo.result:phase==='action'?demo.action:imports?'A voice package contains the profile and its audio.':'Choose the voices and takes you want to keep together.'}/>
  </Art>;
}

const issueIllustrations:Record<string,[string,string,string]>={
  timing:['Long pause','00:03.10–00:04.00','gap'],words:['Missing syllable','00:06.30–00:07.60','gap'],
  artifacts:['Click at the join','00:02.36–00:02.52','spike'],tone:['Question stays flat','00:03.00–00:05.00','pitch'],
  expression:['Excitement sounds flat','00:05.20–00:06.80','pitch'],loudness:['Quiet last phrase','00:07.10–00:08.20','quiet'],
  background:['Music beneath speech','00:00.30–00:02.00','music'],reactions:['Two breaths','00:09.10–00:09.85','breath'],
  identity:['Voice changes','00:04.70–00:06.40','identity'],
};
function ReviewArt(f:Frame){
  const {demo,phase,id}=f;
  const [issue,defaultTime,shape]=issueIllustrations[id.replace('voices-review-','')]??['Marked passage','00:09.10–00:09.85','breath'];
  const interval=field(demo,/interval|start \/ end/i)??defaultTime;
  const listening=field(demo,/listening note|expected words/i);
  const compare=/comparison|compare|trial|proposal|suggest|reference wav/i.test(demo.action+' '+id);
  return <Art frame={f} family={compare?'compare-readings':'mark-audio'}>
    <g transform="translate(34 31)">
      {label(0,28,compare?'Same words, two readings':'Listen to the marked passage')}
      <rect y={50} width={650} height={145} rx={14} className="cwa-paper"/>
      {compare?<g>{tiny(12,91,'Original')}<Wave x={117} y={84} width={507} height={42}/>
        {tiny(12,158,'Trial')}<Wave x={117} y={151} width={507} height={42} seed={3}/>
        <path d="M9 119h631" className="cwa-axis"/></g>:<g>
        <Wave x={16} y={113} width={211} height={55}/><Wave x={411} y={113} width={222} height={55} seed={7}/>
        <rect x={232} y={63} width={177} height={102} rx={6} className="cwa-range"/>
        {shape==='gap'?<path d="M233 113h175" className="cwa-axis"/>:shape==='spike'?<path d="M233 113h65l4-43 5 83 4-40h97" className="cwa-pitch"/>:shape==='pitch'?<path d="M240 114q16-4 34-1t34 0t34-1t34 1h23" className="cwa-pitch"/>:shape==='music'?<g><Wave x={241} y={105} width={149} height={41}/><Music2 x={305} y={129} size={19} className="cwa-blue"/></g>:shape==='breath'?<g><Wave x={243} y={111} width={57} height={23}/><Wave x={337} y={111} width={53} height={23}/></g>:<Wave x={241} y={112} width={153} height={48} quiet={shape==='quiet'} seed={10}/>}
        {tiny(239,186,interval)}
      </g>}
      {phase==='action'&&<rect x={18} y={57} width={4} height={122} className="cwa-review-cursor"/>}
    </g><Route x={699} y={136} w={46}/>
    <g transform="translate(766 47)"><path d="M0 5h242l39 36v138H0Z" className="cwa-note"/><path d="M242 5v35h38" className="cwa-fold"/>
      {phase==='result'?<Check x={19} y={24} size={30}/>:<Pencil x={19} y={24} size={27}/>}
      <Words x={20} y={84} width={244} size={20} text={compare?'Listen side by side':issue}/>
      <Words x={20} y={127} width={240} size={16} text={phase==='result'?demo.result:listening??(compare?'Play the same passage in each take.':interval)} muted/>
    </g>{tiny(35,252,phase==='action'?demo.action:compare?'Listen before saving a settings change.':'Mark the start and end while the sound is fresh.')}
  </Art>;
}
function Portrait({x,y}:{x:number;y:number}){
  return <g transform={`translate(${x} ${y})`}><circle r={42} fill="#e6efff"/><path d="M-36 26q8-19 23-20h22q19 0 27 20a42 42 0 0 1-72 0" fill="#305b90"/>
    <path d="M-10 4v9q10 8 20 0V4" fill="#b47758"/><ellipse cy={-8} rx={18} ry={21} fill="#dda47f"/>
    <path d="M-20-7v-8q1-18 20-18 16 0 20 12l-5 12q-3-8-8-11-12 9-27 10Z" fill="#3f3852"/>
    <circle cx={-6} cy={-7} r={1.5}/><circle cx={7} cy={-7} r={1.5}/><path d="M-3 2q4 3 8-1" fill="none" stroke="#623e38" strokeWidth={2}/>
  </g>;
}
function ProfileArt(f:Frame){
  const {demo,phase}=f;
  const voice=field(demo,/^voice name$|^voice profile$|^saved voice$|^imported voice$/i)??'Alex · Studio';
  const second=field(demo,/add a recording|^emotion$/i);
  const search=/search|find|library|voice card/i.test(demo.action);
  return <Art frame={f} family="voice-library">
    <g transform="translate(30 37)">
      {label(1,25,'Reference recordings')}
      {['Everyday',second??'Excited'].map((name,i)=><g key={i} transform={`translate(${i*13} ${45+i*72})`}>
        <rect width="305" height="59" rx="9" className={i?'cwa-paper':'cwa-speaker-one'}/>
        <FileAudio x={13} y={14} size={30} className="cwa-blue"/><Words x={55} y={34} width={146} size={17} text={name}/>
        <Wave x={204} y={29} width={84} height={28} seed={4*i}/>
      </g>)}
    </g><Route x={378} y={134} w={78}/>
    <g transform="translate(474 29)"><rect width="571" height="192" rx="19" className="cwa-paper"/>
      <Portrait x={74} y={72}/><Words x={139} y={71} width={393} text={voice}/>
      {tiny(139,102,'Saved voice profile')}<path d="M22 126h525" className="cwa-axis"/>
      {search?<Search x={24} y={146} size={22}/>:<Settings2 x={24} y={146} size={22}/>}
      <Words x={61} y={165} width={470} size={18} text={phase==='result'?demo.result:demo.action}/>
    </g>
    {tiny(34,254,phase==='input'?demo.fields[0].label+' · '+demo.fields[0].value:phase==='action'?demo.action:'The reference and voice profile stay together.')}
  </Art>;
}
function ListenArt(f:Frame){
  const {demo,phase}=f;
  const title=field(demo,/^recording name$|^recording$|^prepared recording$/i)??'Everyday take.wav';
  return <Art frame={f} family="listen-to-source">
    <g transform="translate(34 42)"><path d="M0 0h153l48 49v136H0Z" className="cwa-paper"/><path d="M153 1v48h47" className="cwa-fold"/>
      <FileAudio x={19} y={21} size={45} className="cwa-teal"/><Words x={18} y={119} width={170} text={title} size={18}/></g>
    <Route x={254} y={137} w={64}/>
    <g transform="translate(343 29)"><rect width={710} height={179} rx={16} className="cwa-paper"/>
      <Headphones x={21} y={17} size={26}/>{label(62,41,'Source recording')}
      <Wave x={26} y={102} width={650} height={57}/>{phase==='action'&&<rect x={23} y={63} width={4} height={79} className="cwa-review-cursor"/>}
      {tiny(24,160,field(demo,/recording language|exact transcript/i)??'Listen to the original take.')}
    </g><Words x={347} y={250} width={696} text={phase==='result'?demo.result:phase==='action'?demo.action:demo.example} size={18}/>
  </Art>;
}

function OBSRehearsalArt(f:Frame){
  const {demo,phase}=f;
  return <Art frame={f} family="obs-rehearsal">
    <g transform="translate(33 37)"><rect width="265" height="174" rx="14" className="cwa-paper"/>
      <Video x={21} y={16} size={27}/>{label(60,37,'OBS off air')}
      {tiny(22,82,field(demo,/program scene/i)??'Your program scene')}
      <Wave x={23} y={118} width={214} height={41}/>{tiny(22,157,'Mic, game and alerts')}
    </g><Route x={318} y={123} w={56}/>
    <g transform="translate(394 37)"><rect width="271" height="174" rx="14" className="cwa-paper"/>
      <LockKeyhole x={21} y={16} size={26}/>{label(60,37,'Private recording')}
      <Film x={23} y={76} size={35}/>{tiny(70,96,'30 or 60 seconds')}
      <path d="M23 131h219" className="cwa-axis"/><path d="M23 131h136" pathLength="1" className="cwa-travel"/>
      {tiny(22,157,'Automatically stops')}
    </g><Route x={686} y={123} w={56}/>
    <g transform="translate(763 37)"><rect width="300" height="174" rx="14" className="cwa-paper"/>
      <Headphones x={21} y={16} size={26}/>{label(60,37,'Review playback')}
      <Wave x={22} y={85} width={252} height={38}/><Wave x={22} y={127} width={252} height={31} seed={7}/>
      {tiny(22,157,'Switch recorded audio tracks')}
    </g>
    <Words x={35} y={257} width={1025} text={phase==='result'?demo.result:phase==='action'?demo.action:demo.example} size={18}/>
  </Art>;
}

function RehearsalArt(f:Frame,mode:'speech'|'donation'|'persona'|'reading'|'filter'){
  const {demo,phase}=f;
  const persona=mode==='persona',gift=mode==='donation'||mode==='filter';
  const input=field(demo,/received text|^question$|lead phrase|^message$|test example|written term|^punctuation$/i)??(persona?'[q] What are we playing?':gift?(/spoiler/.test(field(demo,/banned word/i)??'')?'spoiler Thanks for the stream!':'Thanks for the stream!'):demo.example);
  const output=field(demo,/prepared words|expected sentence|words sent to speech/i)??demo.example;
  const held=mode==='filter'&&/hold|held|review|block/i.test(demo.action+' '+demo.result);
  const contributor=field(demo,/sender and amount/i)??((field(demo,/test viewer|^viewer$/i)??'Alex')+' · '+(field(demo,/^amount$/i)??'10 USD'));
  return <Art frame={f} family={mode+'-rehearsal'}>
    <g transform="translate(33 39)">
      {gift?<path d="M2 0h324v172l-14-7-14 7-14-7-14 7-14-7-14 7-14-7-14 7-14-7-14 7-14-7-14 7-14-7-14 7-14-7-14 7-14-7-14 7-14-7-14 7-14-7-14 7-16-7Z" className="cwa-note"/>:<path d="M12 0h307q11 0 11 12v134q0 11-11 11H70l-29 19v-19H12q-12 0-12-11V12Q0 0 12 0Z" className="cwa-paper"/>}
      {persona?<MessageCircle x={21} y={17} size={25}/>:gift?<FileAudio x={21} y={17} size={25}/>:<Pencil x={21} y={17} size={25}/>}
      {label(58,38,persona?'Viewer question':gift?'Test donation':mode==='reading'?'Received words':'Private script')}
      <Words x={23} y={84} width={279} size={20} text={input}/>
      {gift&&tiny(23,151,contributor)}
    </g><Route x={385} y={128} w={72}/>
    <g transform="translate(480 58)"><circle cx={56} cy={63} r={51} className={held?'cwa-note':'cwa-disk'}/>
      {persona?<MessageCircle x={34} y={40} size={44}/>:held?<ShieldCheck x={33} y={40} size={46}/>:mode==='reading'?<Pencil x={34} y={40} size={44}/>:<Volume2 x={33} y={40} size={45}/>}
    </g><Route x={610} y={128} w={68}/>
    <g transform="translate(697 40)"><rect width="358" height="173" rx="16" className="cwa-paper"/>
      {label(22,37,held?'Review result':persona?'Persona reply':mode==='reading'||mode==='filter'?'Prepared words':'Private audio')}
      {mode==='speech'||mode==='donation'?<g><Wave x={23} y={89} width={309} height={55}/>{phase!=='result'&&<rect x={21} y={59} width={316} height={63} className="cwa-wave-cover"/>}
        <Headphones x={20} y={133} size={21}/>{tiny(50,150,phase==='result'?'Ready to listen':'Preview player')}</g>:<g opacity={phase==='input'?.55:1}>
        {held?<CirclePause x={21} y={60} size={29} className="cwa-amber"/>:null}
        <Words x={held?61:22} y={83} width={held?274:310} size={19} text={held?(phase==='result'?demo.result:'Check the matched rule'):persona?(/^\[/.test(output)?'Back to the game!':output):output}/>
      </g>}
    </g>
    <LockKeyhole x={34} y={249} size={17}/><Words x={59} y={264} size={16} width={992} text={phase==='input'?'Private sandbox test':phase==='action'?demo.action:demo.result}/>
  </Art>;
}
function OverlayArt(f:Frame){
  const {phase,demo}=f;
  const bars=/bars/i.test(demo.action+' '+demo.fields.map(v=>v.value).join(' '));
  return <Art frame={f} family="overlay-preview">
    <g transform="translate(37 29)">{label(0,27,'Preview appearance')}
      <path d="M14 61h210m-210 52h210m-210 52h210" className="cwa-slider"/>
      {[59,155,111].map((cx,i)=><circle key={i} cx={cx} cy={61+i*52} r={9} className="cwa-knob"/>)}
      {tiny(4,204,field(demo,/typography|text animation|visualizer|display duration/i)??'Private browser preview')}
    </g><Route x={298} y={126} w={70}/>
    <g transform="translate(391 19)"><rect width={662} height={200} rx={15} className="cwa-dark"/><circle cx={25} cy={14} r={3} fill="#91a8b3"/>
      <path d="M3 25h656" className="cwa-video-rule"/>
      <path d="M5 147 97 76l71 46 79-65 116 87 84-51 69 36 137-58v120H5Z" fill="#34475c"/>
      <g className="cwa-overlay-bubble"><rect x="61" y="64" width="543" height="95" rx="17" fill="#f7fbff"/>
        {bars?<Wave x={83} y={112} width={76} height={44}/>:<Portrait x={125} y={111}/>}
        {tiny(188,99,(field(demo,/test viewer|^viewer$/i)??'Alex')+' · '+(field(demo,/amount/i)??'10 USD'))}
        <Words x={188} y={134} width={397} size={21} text={demo.example}/>
      </g></g>
    {tiny(397,255,phase==='result'?demo.result:phase==='action'?demo.action:'Watch the entrance, message and exit in the private preview.')}
  </Art>;
}
function ChantArt(f:Frame){
  const {id,demo,phase}=f;
  const response=id.endsWith('response'),repeat=id.endsWith('repeat'),double=id.endsWith('double');
  const offsets=response?[0,300,300]:repeat?[0,290]:double?[0,12,22]:[0,2,0];
  const labels=response?['Lead call','Answer 1','Answer 2']:repeat?['Original phrase','Next beat']:double?['Centred lead','Left double','Right double']:['Lead','Backing 1','Backing 2'];
  return <Art frame={f} family="chant-arrangement">
    {label(33,38,demo.activeTab)}
    {[0,1,2,3,4,5,6,7,8].map(i=><path key={i} d={`M${234+i*96} 57v151`} className="cwa-grid"/>)}
    {offsets.map((offset,i)=><g key={i} transform={`translate(35 ${65+i*49})`}>
      {label(0,29,labels[i])}
      <path d="M200 22h786" className="cwa-axis"/><g transform={`translate(${200+offset} 0)`} opacity={phase==='input'&&i?.28:1}>
        <rect width={i===0&&response?255:repeat?250:335} height={42} rx={6} className={i?'cwa-speaker-two':'cwa-speaker-one'}/>
        <Wave x={8} y={21} width={i===0&&response?235:repeat?230:315} height={31} seed={i*2}/>
      </g></g>)}
    {phase==='action'&&<rect x={236} y={55} width={3} height={152} className="cwa-review-cursor"/>}
    <Music2 x={31} y={234} size={23}/><Words x={67} y={253} width={970} size={18} text={phase==='result'?demo.result+' · '+demo.example:phase==='action'?demo.action:demo.example}/>
  </Art>;
}
function PresetArt(f:Frame){
  const {demo,phase}=f;
  const name=field(demo,/preset name|selected preset|current name|new name/i)??'Game night';
  return <Art frame={f} family="preset-folder"><g transform="translate(47 54)">
    <path d="M0 12h88l21 26h156v132H0Z" className="cwa-fold"/><path d="M0 46h265l-13 124H6Z" className="cwa-speaker-one"/>
    <Folder x={20} y={71} size={29}/><Words x={26} y={134} width={208} text={name}/>
  </g><Route x={347} y={138} w={91}/>
  <g transform="translate(473 24)">{['Voice & delivery','Text & pronunciation','Overlay delivery'].map((name,i)=><g key={name} transform={`translate(0 ${i*65})`}>
    <rect width="559" height="50" rx="8" className="cwa-paper"/>{tiny(20,32,name)}<path d="M310 25h202" className="cwa-slider"/>
    <circle cx={342+i*49} cy={25} r={8} className="cwa-knob"/></g>)}</g>
    {tiny(47,262,phase==='result'?demo.result:phase==='action'?demo.action:'One named preset keeps related test options together.')}
  </Art>;
}
export function renderCreationWorkspaceArt(id:string,demo:ScreenDemo,step:TourStep,phase:WorkspaceArtPhase):ReactElement|null{
  if(!/^(voices-|sandbox-|greenroom-rehearsal$|processing-preset-|menu-voices$|menu-sandbox$)/.test(id))return null;
  const f={id,demo,step,phase};
  if(demo.activeTab==='Rehearsal')return OBSRehearsalArt(f);
  if(id==='menu-voices'){
    if(demo.activeTab==='Add a voice')return SourceChoices(f);
    if(demo.activeTab==='Recordings')return ListenArt(f);
    if(demo.activeTab==='Review generated audio')return ReviewArt(f);
    return RehearsalArt(f,'speech');
  }
  if(id==='menu-sandbox'){
    if(demo.activeTab==='Personas')return RehearsalArt(f,'persona');
    return RehearsalArt(f,demo.action.toLowerCase().includes('donation')?'donation':'speech');
  }
  if(id.includes('package-import')||/import selected zip/i.test(demo.action))return ArchiveArt(f,true);
  if(id.includes('package-export')||/location & export/i.test(demo.action))return ArchiveArt(f,false);
  if(id.includes('media-')||id==='voices-media'||demo.surface==='YouTube / media'||demo.activeTab==='YouTube / media')return MediaArt(f);
  if(id.startsWith('sandbox-chant-'))return ChantArt(f);
  if((id.includes('review')&&id!=='sandbox-options-review')||demo.action==='Review this audio'||/compare readings|compare with the everyday|comparison reading/i.test(demo.action))return ReviewArt(f);
  if(/preset/.test(id)||demo.action==='Load into test')return PresetArt(f);
  if(id.includes('overlay')||demo.kind==='overlay')return OverlayArt(f);
  if(demo.action==='Choose a voice source')return SourceChoices(f);
  if(id==='voices-upload-wav'||demo.activeTab==='Upload WAV')return CaptureArt(f,true);
  if(id==='voices-record-microphone'||demo.activeTab==='Record microphone'||(id==='voices-capture'&&!/save voice profile/i.test(demo.action)))return CaptureArt(f,false);
  if(id.includes('receipt')||id.includes('reading')||id.includes('message-examples')||/restore missing spaces|view analysis|express reactions/i.test(demo.action))return RehearsalArt(f,'reading');
  if(id.includes('filters')||id==='sandbox-options-review'||demo.action==='Test review policy')return RehearsalArt(f,'filter');
  if(id.includes('persona')||id.includes('character-browser')||/recognise leading action tags/i.test(demo.action))return RehearsalArt(f,'persona');
  if(id.includes('donation')||id.includes('donor'))return RehearsalArt(f,'donation');
  if(id.startsWith('sandbox-')||/generate preview|play preview/i.test(demo.action))return RehearsalArt(f,'speech');
  if(id==='voices-recordings'||demo.surface==='Listening check')return ListenArt(f);
  return ProfileArt(f);
}
