import type {CSSProperties,ReactElement,ReactNode} from 'react';
import {ArrowRight, AudioLines, Check, CirclePause, FileAudio, FileJson, Film, Headphones, Link2, LockKeyhole, MessageCircle, Mic, Music2, Pencil, Play, Search, Settings2, ShieldCheck, UserRound, Video, Volume2} from 'lucide-react';
import type {TourStep} from '@/lib/tours/types';
import type {ScreenDemo} from './screen-demo-types';
import type {WorkspaceArtPhase} from './workspace-art-phase';
import './creation-workspace-art.css';

type Frame={id:string;demo:ScreenDemo;step:TourStep;phase:WorkspaceArtPhase};
const field=(demo:ScreenDemo,pattern:RegExp)=>demo.fields.find(row=>pattern.test(row.label))?.value;
const motion = (vars:Record<string,string|number>) => vars as CSSProperties;

// The shared guide clock drives every illustrated control. Text stays still
// while the cursor, audio or selected range moves to its next state.
function Words({x,y,width,text,size=18,muted=false}:{x:number;y:number;width:number;text:string;size?:number;muted?:boolean}){
  const lines:string[]=[];
  const limit=Math.floor(width/(size*.55));
  for(const word of text.trim().split(/\s+/)){
    const last=lines.length-1;
    if(!lines.length||lines[last].length+1+word.length>limit)lines.push(word);
    else lines[last]+=' '+word;
  }
  const firstY=y-(lines.length-1)*size*.61;
  return <text className={muted?'cwa-muted':'cwa-copy'} x={x} y={firstY} fontSize={size}>
    {lines.map((line,index)=><tspan key={index} x={x} dy={index?size*1.22:0}
        textLength={line.length>limit?width:undefined} lengthAdjust="spacingAndGlyphs">{line}</tspan>)}
  </text>;
}
const label=(x:number,y:number,text:string)=><text x={x} y={y} className="cwa-label">{text}</text>;
const tiny=(x:number,y:number,text:string)=><text x={x} y={y} className="cwa-tiny">{text}</text>;

function Art({frame,family,children}:{frame:Frame;family:string;children:ReactNode}){
  const {demo,phase}=frame;
  const detail=demo.fields[phase==='action'?1:0];
  const w=Math.max(155,Math.min(378,60+demo.action.length*9.5));
  return <svg className="creation-workspace-art" data-creation-art={family} data-phase={phase} viewBox="0 0 960 350" role="img" lang="en"
    aria-label={phase==='result'?demo.result:phase==='action'?demo.action:frame.step.title}>
    <g aria-hidden="true">
      {children}
      <g transform="translate(22 286)">
        <g className="cwa-press">
          <rect width={w} height={54} rx={9} className="cwa-button"/>
          <Words x={18} y={33} width={w-48} size={17} text={demo.action}/>
          <ArrowRight x={w-32} y={18} size={19} color="white"/>
        </g>
        <g transform={`translate(${w-19} 36)`} className="cwa-pointer-start">
          <path className="cwa-pointer" d="M0 0l2 24 6-7 6 10 5-3-6-10 9-1Z"/>
        </g>
        <g transform={`translate(${w+34} 0)`}>
          {phase==='result'?<Check x={0} y={16} size={22} className="cwa-accent"/>:<path d="M0 27h18" className="cwa-axis"/>}
          <Words x={32} y={33} width={838-w} text={phase==='result'?demo.result:
            detail?detail.label+' · '+detail.value:demo.example} size={17} muted={phase!=='result'}/>
        </g>
      </g>
    </g>
  </svg>;
}

// Draw all bars in one path. The second pass shares its geometry and reveals
// the played portion in one masked sweep, including while seeking backwards.
function Wave({x,y,width,height=64,seed=0,play=false}:{x:number;y:number;width:number;height?:number;seed?:number;play?:boolean}){
  const n=Math.ceil(width/6);
  const d=Array.from({length:n},(_,i)=>{
    const j=i+seed;
    const envelope=.09+.86*Math.pow(Math.sin(j*.139),2);
    const a=Math.max(2,Math.round(height*envelope*(.83+.17*Math.sin(j*2.1))));
    return `M${(i+.5)*width/n} ${-a*.5}v${a}`;
  }).join('');
  return <g transform={`translate(${x} ${y})`} className="cwa-wave">
    <path d={d} className={play?'cwa-quiet':'cwa-sound'}/>
    {play&&<path d={d} className="cwa-sound cwa-sweep"/>}
  </g>;
}
function Head({x,y,width,height}:{x:number;y:number;width:number;height:number}){
  return <g transform={`translate(${x} ${y})`}>
    <g className="cwa-scan" style={motion({'--distance':width+'px'})}>
      <path d={`M0 0v${height}`} stroke="var(--guide-signal)" strokeWidth={3}/>
      <path d="M-6-3h12v7l-6 6-6-6Z" fill="var(--guide-signal)"/>
    </g>
  </g>;
}
function Monitor({x,y,width,title,seed=0}:{x:number;y:number;width:number;title:string;seed?:number}){
  return <g transform={`translate(${x} ${y})`} className="cwa-monitor">
    <rect width={width} height={139} rx={10} className="cwa-dark"/>
    <Headphones x={19} y={13} size={20}/>
    <Words x={50} y={30} width={width-98} text={title} size={17}/>
    <Wave x={20} y={82} width={width-40} height={64} seed={seed} play/>
    <path d={Array.from({length:41},(_,i)=>`M${20+(width-40)*i/40} 129v${i%5?-4:-9}`).join('')} stroke="#87a6b0"/>
    <Head x={20} y={49} width={width-40} height={81}/>
  </g>;
}
function Transducer(){
  return <g transform="translate(130 126)">
    <path d="M-61-14v21a61 61 0 0 0 122 0v-21M0 69v31m-40 0h80" fill="none" stroke="currentColor" strokeWidth={9} strokeLinecap="round"/>
    <rect x={-45} y={-93} width={90} height={145} rx={45} className="cwa-dark"/>
    {Array.from({length:8},(_,i)=><path key={i} d={`M${i===0?-19:-28} ${i*9-77}h${i===0?38:56}`} stroke="#c7e9de" strokeWidth="3" strokeLinecap="round"/>)}
    <circle cy={21} r={8} fill="var(--guide-signal)"/>
    {[-1,1].map(sign=><g key={sign} transform={`scale(${sign} 1)`}>
      {[0,1,2].map(i=><g key={i} transform={`translate(${65+i*16} -42)`}>
        <path className="cwa-ring" d={`M0 ${-19-i*8}q${16+i*8} ${19+i*8} 0 ${38+i*16}`} style={motion({'--offset':i*.25})}/>
      </g>)}
    </g>)}
  </g>;
}
function FileArt({audio=false,x,y,name}:{audio?:boolean;x:number;y:number;name:string}){
  const Icon=audio?FileAudio:FileJson;
  return <g transform={`translate(${x} ${y})`}>
    <path d="M0 0h115l34 34v122H0Z" className="cwa-page"/>
    <path d="M115 0v34h34" className="cwa-tint"/>
    <Icon x={15} y={16} size={37} className="cwa-accent"/>
    {audio?<Wave x={16} y={84} width={116} height={31} seed={6}/>:<path d="M16 71h100M16 83h73M16 95h90" className="cwa-axis"/>}
    <Words x={15} y={129} width={120} text={name} size={15}/>
  </g>;
}

function SourceChoices(f:Frame){
  const selected=/wav/i.test(f.demo.action)?1:0;
  const choices=[['Record microphone',Mic,'Speak now'],['Upload WAV',FileAudio,'Use a saved take'],['YouTube / media',Film,'Find a speaker in a video']] as const;
  return <Art frame={f} family="voice-sources">
    {choices.map(([name,Icon,hint],i)=><g key={name} transform={`translate(22 ${22+i*83})`}>
      <rect width={395} height={72} rx={9} className={i!==selected?'cwa-page':'cwa-tint'}/>
      <Icon x={19} y={19} size={32} className="cwa-accent"/>
      {label(68,31,name)}{tiny(68,54,hint)}
      {i===selected&&<Check x={346} y={22} size={26} className="cwa-accent cwa-land"/>}
    </g>)}
    {selected?<g className="cwa-arrive"><FileArt x={588} y={57} audio name="Everyday take.wav"/></g>:<g transform="translate(532 7)"><Transducer/></g>}
    <path d={selected?"M417 141H578":"M417 58H517q18 0 18 18v20"} className="cwa-line" pathLength={1}/>
    {tiny(578,263,'One clear speaker')}
  </Art>;
}

function CaptureArt(f:Frame,upload:boolean){
  const {demo}=f;
  const file=field(demo,/^file$|upload a wav file/i)??'alex-morning.wav';
  const gain=/input level/i.test(demo.action);
  return <Art frame={f} family={upload?'wav-recording':'microphone-recording'}>
    {upload?<g className="cwa-arrive"><FileArt audio x={55} y={58} name={file}/></g>:<Transducer/>}
    <Monitor x={279} y={21} width={658} title={upload?'WAV recording':gain?'Microphone level':'Microphone take'}/>
    {gain?<g transform="translate(289 200)">
      {tiny(0,9,'Input level')}<path d="M124 3h418" className="cwa-axis"/>
      <g className="cwa-adjust"><circle cx={477} cy={3} r={11} className="cwa-button"/></g>
      {label(558,11,f.phase==='input'?'1.5×':'1.0×')}
      <g className="cwa-level">{Array.from({length:55},(_,i)=><rect key={i} x={i*11.5} y={41} width={9} height={15} fill={i>43?'var(--guide-signal)':'var(--guide-accent)'}/>)}</g>
    </g>:<g transform="translate(279 174)">
      <rect width={658} height={87} rx={8} className="cwa-page"/>
      {tiny(17,26,'Exact transcript')}
      <g className="cwa-type"><Words x={17} y={60} width={624} text={field(demo,/exact transcript/i)??demo.example}/></g>
    </g>}
  </Art>;
}
function Portrait({x,y,alt=false}:{x:number;y:number;alt?:boolean}){
  return <g transform={`translate(${x} ${y})`}>
    <circle r={36} fill={alt?'#fce6d6':'#d2f7eb'}/>
    <path d="M-30 20q6-15 20-15h20q14 0 20 15a36 36 0 0 1-60 0" fill={alt?'#924226':'#145a54'}/>
    <path d="M-8 1v11q8 6 16 0V1" fill="#b47758"/><ellipse cy={-9} rx={15} ry={18} fill="#dda47f"/>
    <path d="M-17-9v-7q1-14 17-14 14 0 17 11l-4 10q-3-8-7-10-9 9-23 10Z" fill="#3f3852"/>
    <circle cx={-5} cy={-7} r={1.4}/><circle cx={6} cy={-7} r={1.4}/><path d="M-3 1q4 3 7-1" fill="none" stroke="#623e38" strokeWidth={2}/>
  </g>;
}

function MediaArt(f:Frame){
  const {demo,id}=f;
  const loc=field(demo,/^range$|source range|passage/i)??'00:20–01:20';
  const url=id.includes('youtube')||/link/i.test(demo.action);
  const split=/speaker|group|turn|results|saved voices|cleanup|candidate|unused|profile|voice samples/i.test(demo.action+' '+demo.result);
  return <Art frame={f} family="media-speakers">
    <g transform="translate(22 30)">
      <rect width={258} height={166} rx={10} className="cwa-dark"/>
      <Portrait x={76} y={76}/><Portrait x={184} y={76} alt/>
      <path d="M24 138h210" stroke="#51787f" strokeWidth="4"/>
      <path d="M24 138h210" pathLength={1} className="cwa-line" style={{stroke:'var(--guide-wash)'}}/>
      {url?<Link2 x={7} y={189} size={22}/>:<Video x={7} y={189} size={22}/>}
      {label(40,208,url?'YouTube link':'Local media')}
    </g>
    <g transform="translate(318 19)">
      {label(0,24,split?'Speaking turns':'Selected passage')}
      <Words x={405} y={23} width={205} size={16} text={loc}/>
      <rect y={38} width={615} height={60} rx={7} className="cwa-page"/>
      {[0,1,2,3].map(i=><g key={i} transform={`translate(${7+i*152} 44)`}>
        <rect width={144} height={48} rx={4} className={i%2?'cwa-warm':'cwa-tint'}/>
        <Wave x={6} y={24} width={132} height={36} seed={i*3}/>
      </g>)}
      <Head x={5} y={36} width={605} height={65}/>
      {split?[0,1].map(i=><g key={i} transform={`translate(${i*319} 0)`}>
        <path className="cwa-line" pathLength="1" d={`M${i?218:78} 99v16q0 9 ${i?-10:10} 9h${i?-55:55}v24`}/>
        <g className={i?'cwa-late':'cwa-land'}>
          <rect y={148} width={296} height={79} rx={9} className={i?'cwa-warm':'cwa-tint'}/>
          <UserRound x={12} y={171} size={31}/>{label(57,180,'Speaker '+(i+1))}
          <Wave x={57} y={202} width={210} height={23} seed={i*7}/>
        </g>
      </g>):<>
        <path d="M8 115v9h600v-9" className="cwa-line" pathLength="1"/>
        <Words x={9} y={175} width={586} text={demo.example}/>
      </>}
    </g>
  </Art>;
}

function ArchiveArt(f:Frame,imports:boolean){
  const name=field(f.demo,/zip file|package name|save as|^file$/i)??'show-voices.zip';
  return <Art frame={f} family={imports?'unpack-voice':'pack-voice'}>
    <g transform="translate(30 34)">
      <path d="M4 161V31q0-12 13-12h72l20 20h174v122Z" className="cwa-tint"/>
      <path d="M4 162 19 67h275l-14 95Z" className="cwa-page"/>
      <Portrait x={73} y={114}/>{label(130,114,'My Voices')}{tiny(130,139,'Saved takes')}
    </g>
    <path d={imports?'M720 137H340l12-12m-12 12 12 12':'M340 137H720l-12-12m12 12-12 12'} className="cwa-line" pathLength={1}/>
    <g className={imports?'cwa-unpack':'cwa-pack'}>
      <FileArt x={389} y={29} name="voice.json"/><FileArt audio x={514} y={98} name="everyday.wav"/>
    </g>
    <g transform="translate(747 41)">
      <path d="M0 0h134l48 45v144H0Z" className="cwa-tint"/>
      {Array.from({length:10},(_,i)=><rect key={i} x={25+i%2*7} y={2+i*9} width="8" height="9" className="cwa-button"/>)}
      <rect x={21} y={91} width={24} height={29} rx={6} className="cwa-page"/>
      {label(62,99,'ZIP')}<Words x={16} y={158} width={149} size={16} text={name}/>
    </g>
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
  const {demo,id}=f;
  const compare=/comparison|compare|trial|proposal|suggest|reference wav|with context|start audio review/i.test(demo.action+' '+id);
  const [issue,defaultTime,shape]=issueIllustrations[id.replace('voices-review-','')]??
    (/volume|quiet/i.test(demo.example+' '+demo.result+' '+demo.fields[0]?.value)?['Volume drop','00:02.80–00:03.45','quiet']:['Two breaths','00:09.10–00:09.85','breath']);
  const interval=field(demo,/interval|start \/ end/i)??defaultTime;
  return <Art frame={f} family={compare?'compare-readings':'mark-audio'}>
    <g transform="translate(21 21)">
      {label(2,23,compare?'Compare the same words':'Mark the part that sounds wrong')}
      <rect y={43} width={611} height={180} rx={10} className="cwa-page"/>
      {compare?<g>
        {tiny(18,96,'Original')}<Wave x={114} y={90} width={462} height={54} play/>
        <path d="M18 134h574" className="cwa-axis"/>
        {tiny(18,183,'Trial')}<Wave x={114} y={178} width={462} height={54} seed={3} play/>
        <Head x={114} y={56} width={462} height={150}/>
      </g>:<>
        <Wave x={16} y={120} width={188} height={73}/><Wave x={394} y={120} width={196} height={73} seed={6}/>
        <rect x={211} y={64} width={174} height={111} className="cwa-warm cwa-range"/>
        {shape==='gap'?<path d="M211 120h170" className="cwa-axis"/>:shape==='spike'?<path d="M211 120h66l4-43 5 83 4-40h90" className="cwa-pitch"/>
          :shape==='pitch'?<path d="M211 120q16-4 34-1t34 0t34-1t34 1h33" className="cwa-pitch"/>
          :shape==='music'?<g><Wave x={218} y={112} width={147} height={40}/><Music2 x={293} y={138} size={20}/></g>
          :shape==='breath'?<g><Wave x={223} y={120} width={57} height={24}/><Wave x={310} y={120} width={57} height={24}/></g>
          :<Wave x={219} y={120} width={151} height={shape==='quiet'?14:61} seed={11}/>}
        <Head x={15} y={63} width={570} height={110}/>
        <Words x={196} y={204} width={298} text={interval} size={16}/>
      </>}
    </g>
    <g transform="translate(657 64)">
      <rect width={275} height={180} rx={10} className="cwa-tint"/>
      <g className="cwa-arrive">
        {compare?<Headphones size={24} x={17} y={15}/>:<Pencil size={22} x={17} y={15}/>}
        {label(53,35,compare?'Listen closely':issue)}
        <Words x={18} y={100} width={237} size={17}
          text={field(demo,/listening note|expected words/i)??(compare?'Play both takes before saving a change.':demo.example)}/>
      </g>
      <Check x={224} y={140} size={26} className="cwa-accent cwa-late"/>
    </g>
  </Art>;
}
function ProfileArt(f:Frame){
  const {demo}=f;
  const voice=field(demo,/^voice name$|^voice profile$|^saved voice$|^imported voice$/i)??'Alex · Studio';
  const search=/search|find|library|test this voice/i.test(demo.action);
  const speed=/speed|settings/i.test(demo.action);
  const earlier=/earlier/i.test(demo.action);
  const takes=earlier?['Excited A','Excited B']:['Everyday',field(demo,/add a recording|^emotion$/i)??'Excited'];
  return <Art frame={f} family="voice-library">
    <g transform="translate(22 19)">
      <rect width={394} height={52} rx={8} className="cwa-page"/>
      {search?<Search x={14} y={13} size={24}/>:<FileAudio x={14} y={13} size={24}/>}
      <g className={search?'cwa-type':''}>{label(53,33,search?'Alex':'Reference recordings')}</g>
      {takes.map((take,i)=><g key={i} transform={`translate(0 ${68+i*89})`}>
        <g className={earlier?i?'cwa-rise':'cwa-drop':i?search?'cwa-dim':'cwa-land':''}>
          <rect width={394} height={76} rx={8} className={i&&!earlier?'cwa-page':'cwa-tint'}/>
          <Play x={19} y={27} size={23} className="cwa-accent"/>
          <Words x={54} y={44} width={163} text={search?i?'Sam':'Alex · Studio':take} size={17}/>
          <Wave x={225} y={38} width={150} height={40} seed={i*6} play={!i}/>
        </g>
      </g>)}
    </g>
    <path d="M431 133h51l-10-10m10 10-10 10" className="cwa-line" pathLength={1}/>
    <g transform="translate(495 28)">
      <rect width={440} height={225} rx={11} className="cwa-page"/>
      <Portrait x={63} y={61}/>
      <Words x={121} y={58} width={291} text={voice} size={22}/>
      {tiny(121,84,speed?'Generation defaults':'Saved voice profile')}
      <path d="M20 114h398" className="cwa-axis"/>
      {speed?<g transform="translate(24 147)">
        {label(0,0,'Speaking speed')}{tiny(325,0,f.phase==='input'?'1.00×':'0.95×')}
        <path d="M0 36h389" className="cwa-axis"/>
        <g className="cwa-speed"><circle cx={199} cy={36} r={11} className="cwa-button"/></g>
      </g>:<g className="cwa-arrive">
        <Check x={23} y={137} size={24} className="cwa-accent"/>{label(60,157,'Ready to test')}
        <Words x={24} y={193} width={390} size={16} muted text={search?'Test voice opens Speech sandbox.':'Everyday is the default recording.'}/>
      </g>}
    </g>
  </Art>;
}

function ListenArt(f:Frame){
  const {demo}=f;
  const title=field(demo,/^recording name$|^recording$|^prepared recording$/i)??'Everyday take.wav';
  return <Art frame={f} family="listen-to-source">
    <FileArt x={36} y={49} audio name={title}/>
    <g transform="translate(224 21)">
      <Monitor x={0} y={0} width={711} title="Source recording"/>
      <g transform="translate(0 151)">
        <rect width={711} height={88} rx={8} className="cwa-page"/>
        {tiny(16,26,field(demo,/recording language/i)??(f.id==='menu-voices'?'Saved take':'Words in the recording'))}
        <Words x={17} y={60} width={682} text={field(demo,/exact transcript/i)??demo.example}/>
        <path d={`M20 72h${Math.min(demo.example.length*8,646)}`} className="cwa-line" pathLength={1}/>
      </g>
    </g>
  </Art>;
}

function StageVideo({x,y,scale=1}:{x:number;y:number;scale?:number}){
  return <g transform={`translate(${x} ${y}) scale(${scale})`}>
    <rect width={414} height={230} rx={10} className="cwa-dark"/>
    <circle cx={326} cy={57} r={30} fill="#f6a472"/>
    <path d="M2 156 78 70l43 41 79-51 114 100 43-41 55 26v72H2Z" fill="#345c65"/>
    <path d="M2 183 49 112l65 49 30-38 54 41 79-56 84 79 51-34v64H2Z" fill="#2b776d"/>
    <path d="M0 206 79 161l73 33 65-26 83 28 37-24 77 35v13q0 10-10 10H10q-10 0-10-10Z" fill="#193e45"/>
    <rect x={13} y={132} width={103} height={84} rx={5} className="cwa-page"/>
    <Portrait x={64} y={174}/>
  </g>;
}

function OBSRehearsalArt(f:Frame){
  const play=/play/i.test(f.demo.action);
  return <Art frame={f} family="obs-rehearsal">
    <StageVideo x={22} y={23}/>
    <g transform="translate(41 42)" className="cwa-monitor">
      <LockKeyhole size={22}/><Words x={32} y={18} width={235} text="OBS off air"/>
    </g>
    <g transform="translate(474 18)">
      {label(0,26,play?'Review playback':'Private recording')}
      {[['Microphone',Mic],['Game audio',Volume2],['Alerts',AudioLines]].map((pair,i)=>{
        const [name,Icon]=pair as [string,typeof Mic];
        return <g key={name} transform={`translate(0 ${64+i*49})`}>
          <Icon x={0} y={0} size={20}/>{tiny(33,17,name)}
          <rect x={157} y={-1} width={300} height={20} rx={3} fill="#d5e1e0"/>
          <g className="cwa-meter" style={motion({'--offset':i*.75})}>
            {Array.from({length:26},(_,k)=><rect key={k} x={157+k*11.5} y={-1} width={10} height={20} rx={2} className="cwa-button"/>)}
          </g>
        </g>;
      })}
      <Play x={0} y={211} size={22}/><path d="M41 222h326" className="cwa-axis"/>
      <path d="M41 222h326" className="cwa-line" pathLength="1"/>
      {tiny(390,228,play?'Track 1':'30 sec')}
    </g>
  </Art>;
}

function RehearsalArt(f:Frame,mode:'speech'|'donation'|'persona'|'reading'|'filter'){
  const {demo}=f;
  const persona=mode==='persona',gift=mode==='donation'||mode==='filter';
  const input=field(demo,/received text|^question$|lead phrase|^message$|test example|written term|^punctuation$/i)??
    (persona?'[q] What are we playing?':gift&&field(demo,/banned word/i)?'spoiler Thanks for the stream!':demo.example);
  const output=field(demo,/prepared words|expected sentence|words sent to speech/i)??demo.example;
  const held=mode==='filter'&&/hold|held|review|block/i.test(demo.action+' '+demo.result);
  const amount=field(demo,/^amount$/i)?.split('→').map(v=>v.trim());
  const contributor=field(demo,/sender and amount/i)??((field(demo,/test viewer|^viewer$/i)??'Alex')+' · '+(amount?.[f.phase==='input'?0:amount.length-1]??'10 USD'));
  const spoken=mode==='speech'||mode==='donation';
  const response=held?'Held for review':persona?/^\[/.test(output)?'Back to the game! Who is joining our team?':output:output;
  return <Art frame={f} family={mode+'-rehearsal'}>
    <g transform="translate(24 31)">
      {gift?<path d={`M0 0H393V202${'l-13 -8-13 8'.repeat(15)}Z`} className="cwa-warm"/>:
        <path d="M13 0h367q13 0 13 13v160q0 13-13 13H84l-37 30v-30H13Q0 186 0 173V13Q0 0 13 0Z" className="cwa-page"/>}
      {persona?<MessageCircle x={19} y={17} size={23}/>:gift?<FileAudio x={19} y={17} size={23}/>:<Pencil x={19} y={17} size={23}/>}
      {label(55,37,persona?'Viewer question':gift?'Test donation':mode==='reading'?'Received words':'Private script')}
      <path d="M21 58h351" className="cwa-axis"/>
      <Words x={21} y={102} width={353} text={input} size={20}/>
      <Words x={21} y={163} width={348} text={gift?contributor:persona?'Question tag · [q]':mode==='reading'?'Before processing':field(demo,/voice profile/i)??'Text to speech'} size={16} muted/>
    </g>
    <g transform="translate(437 54)">
      <path d="M0 77h63l-12-12m12 12-12 12" pathLength="1" className="cwa-line"/>
      {held?<ShieldCheck x={16} y={30} size={28}/>:<LockKeyhole x={19} y={32} size={23}/>}
    </g>
    {mode==='donation'&&demo.kind==='overlay'?<g transform="translate(523 23)">
      <StageVideo x={0} y={0}/>
      <g className="cwa-arrive">
        <rect x="24" y="22" width="366" height="90" rx="9" className="cwa-page"/>
        <Wave x={40} y={66} width={74} height={42} play/>
        {tiny(130,54,contributor)}
        <g className="cwa-response"><Words x={130} y={84} width={246} text={demo.example.split(' · ').at(-1)??demo.example}/></g>
      </g>
    </g>:spoken?<>
      <Monitor x={522} y={37} width={413} title={gift?'Donation preview':'Private preview'}/>
      <g transform="translate(532 203)"><g className="cwa-land">
        <Headphones size={22}/><Words x={33} y={18} width={350} size={17} text="Only you can hear this test."/>
      </g></g>
    </>:<g transform="translate(521 53)">
      <g className="cwa-arrive">
        <rect width={412} height={172} rx={10} className={held?'cwa-warm':'cwa-tint'}/>
        {held?<CirclePause x={17} y={16} size={26}/>:<Check x={17} y={16} size={26}/>}
        {label(55,37,held?'Review result':persona?'Persona reply':'Prepared words')}
        <g className="cwa-response"><Words x={21} y={98} width={370} text={response} size={20}/></g>
        {held&&tiny(22,149,'Check the matched rule before playing.')}
      </g>
    </g>}
  </Art>;
}

function OverlayArt(f:Frame){
  const {demo}=f;
  const bars=/bars/i.test(demo.action+' '+demo.fields.map(v=>v.value).join(' '));
  return <Art frame={f} family="overlay-preview">
    <g transform="translate(22 19)">
      <StageVideo x={0} y={0} scale={1.05}/>
      <g className="cwa-arrive">
        <rect x={39} y={27} width={366} height={95} rx={11} className="cwa-page"/>
        {bars?<Wave x={51} y={76} width={73} height={36} play/>:<Portrait x={92} y={75}/>}
        {tiny(142,58,(field(demo,/test viewer|^viewer$/i)??'Lena')+' · '+(field(demo,/amount/i)??'50 USD'))}
        <g className="cwa-response"><Words x={142} y={88} width={245} size={16} text={demo.example}/></g>
      </g>
    </g>
    <g transform="translate(491 21)">
      {label(0,27,'Overlay preview')}
      {demo.fields.slice(0,2).map(({label:name,value},i)=><g key={name} transform={`translate(0 ${60+i*69})`}>
        {tiny(0,13,name)}
        <Words x={1} y={40} width={416} text={value}/>
      </g>)}
      <path d="M3 214h410" className="cwa-axis"/>
      <Head x={3} y={203} width={410} height={22}/>
    </g>
  </Art>;
}

function ChantArt(f:Frame){
  const {id,demo}=f;
  const response=id.endsWith('response'),repeat=id.endsWith('repeat'),double=id.endsWith('double');
  const offsets=response?[0,290,290]:repeat?[0,280]:double?[0,12,22]:[0,2,0];
  const names=response?['Lead call','Answer 1','Answer 2']:repeat?['Original phrase','Next beat']:double?['Centred lead','Left double','Right double']:['Lead','Backing 1','Backing 2'];
  return <Art frame={f} family="chant-arrangement">
    <Music2 x={24} y={18} size={22}/>{label(61,37,demo.activeTab)}
    <Words x={411} y={37} width={510} size={17} text={demo.example} muted/>
    {Array.from({length:10},(_,i)=><path key={i} d={`M${194+i*80} 61v189`} className="cwa-grid"/>)}
    {offsets.map((offset,i)=><g key={i} transform={`translate(24 ${61+i*63})`}>
      {label(0,32,names[i])}
      <g transform={`translate(${173+offset} 0)`}>
        <g className={i?'cwa-land':''}>
          <rect width={i===0&&response?260:repeat?245:357} height={50} rx={5} className={i?'cwa-tint':'cwa-page'}/>
          <Wave x={9} y={25} width={i===0&&response?239:repeat?225:337} height={36} seed={i*2}/>
        </g>
      </g>
    </g>)}
    <Head x={195} y={57} width={718} height={194}/>
  </Art>;
}

function PresetArt(f:Frame){
  const name=field(f.demo,/preset name|selected preset|current name|new name|processing presets/i)??'Game night';
  return <Art frame={f} family="preset-folder">
    <g transform="translate(27 35)">
      <path d="M0 12h88l21 26h180v140H0Z" className="cwa-tint"/>
      <path d="M0 46h294l-13 132H6Z" className="cwa-page"/>
      <Settings2 x={24} y={72} size={30}/><Words x={25} y={140} width={239} text={name}/>
    </g>
    <path d="M344 133h71l-10-10m10 10-10 10" className="cwa-line" pathLength="1"/>
    {['Voice & delivery','Text & pronunciation','Overlay delivery'].map((name,i)=><g key={name} transform={`translate(439 ${29+i*81})`}>
      <rect width={492} height={63} rx={8} className="cwa-page"/>{tiny(17,38,name)}
      <path d="M237 32h230" className="cwa-axis"/>
      <g className="cwa-knob" style={motion({'--distance':[-70,50,108][i]+'px'})}>
        <circle cx={331} cy={32} r={9} className="cwa-button"/>
      </g>
    </g>)}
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
    return ProfileArt(f);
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
