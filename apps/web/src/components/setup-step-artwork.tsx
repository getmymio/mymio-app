import type {CSSProperties, ReactNode} from 'react';
import {
  AudioLines, Captions, Check, ClipboardList, Cpu, FileAudio,
  FileCheck2, Film, Folder, HardDrive, Headphones, Layers, ListChecks, LockKeyhole,
  MessageCircle, Mic, Monitor, MousePointer2, Music2, Package, PencilLine, ScanLine,
  SlidersHorizontal, SquarePen, UserRound, Wrench, type LucideIcon,
} from 'lucide-react';

export type SetupArtVariant='checking'|'ready'|'needs-attention'|'working'|'choose'|'record'|'review'|'test'|'profile'|'library';

function Symbol({icon:Icon,x,y,size=20}:{icon:LucideIcon;x:number;y:number;size?:number}) {
  return <Icon className="sa-symbol" x={x} y={y} width={size} height={size} strokeWidth={1.75}/>;
}
function Label({x,y,children,small=false}:{x:number;y:number;children:string;small?:boolean}) {
  return <text className={small?'sa-text sa-secondary':'sa-text'} x={x} y={y}>{children}</text>;
}
function Window({x,width,title,icon,children}:{x:number;width:number;title:string;icon:LucideIcon;children:ReactNode}) {
  return <g className="sa-device" transform={'translate('+x+' 8)'}>
    <rect className="sa-window" x="0" y="0" width={width} height="124" rx="8"/>
    <path className="sa-bar" d={'M8 0h'+(width-16)+'q8 0 8 8v19H0V8q0-8 8-8z'}/>
    <g className="sa-toolbar"><Symbol icon={icon} x={10} y={5} size={17}/><text x="34" y="18">{title}</text></g>
    {children}
  </g>;
}
function Line({d,live=true}:{d:string;live?:boolean}) {
  return <g><path className="sa-route" d={d}/>{live&&<>
    <path className="sa-route-ink" d={d} pathLength={1}/>
    <path className="sa-packet" d={d} pathLength={100}/>
  </>}</g>;
}
function Arrow({x=287,y=73}:{x?:number;y?:number}) {
  return <g transform={'translate('+x+' '+y+')'}><Line d="M0 0h48"/><path className="sa-arrow" d="m41-5 7 5-7 5"/></g>;
}
function Row({x=12,y,w,label,icon,tone='plain'}:{x?:number;y:number;w:number;label:string;icon:LucideIcon;tone?:'plain'|'mint'|'amber'}) {
  return <g className={'sa-row sa-'+tone} transform={'translate('+x+' '+y+')'}>
    <rect width={w} height="30" rx="5"/><Symbol icon={icon} x={8} y={6} size={18}/><Label x={33} y={20}>{label}</Label>
  </g>;
}
function Wave({x,y,w=150,scale=1,quiet=false}:{x:number;y:number;w?:number;scale?:number;quiet?:boolean}) {
  const amplitudes=[4,9,15,7,23,12,5,8,19,27,14,6,3,7,17,12,5,11,24,13,6,4,8,15,9,4,3];
  return <g className={quiet?'sa-wave sa-noise':'sa-wave'} transform={'translate('+x+' '+y+')'}>
    {amplitudes.map((a,i)=><path key={i} style={{'--sample-delay':(i*.041+.25)+'s'} as CSSProperties} d={'M'+(i*w/(amplitudes.length-1)).toFixed(1)+' '+(-a*.5*scale)+'v'+a*scale}/>)}
  </g>;
}
function Pointer({x,y}:{x:number;y:number}) {
  return <g transform={'translate('+x+' '+y+')'}><g className="sa-pointer"><circle cx="1" cy="2" r="8"/><MousePointer2 width={17} height={17} fill="#20525a" stroke="white" strokeWidth={1.6}/></g></g>;
}
function Checkpoint({x,y}:{x:number;y:number}) {
  return <g transform={'translate('+x+' '+y+')'} className="sa-checkpoint">
    <circle cx="12" cy="12" r="12"/><Symbol icon={Check} x={4} y={4} size={16}/>
  </g>;
}

function Routes({extras}:{extras:boolean}) {
  return <><Window x={6} width={218} title="Your setup" icon={ListChecks}>
    <Row x={10} y={37} w={198} icon={Mic} label="Speech essentials" tone="mint"/>
    <rect className={'sa-check-box '+(extras?'sa-selected':'')} x={13} y={85} width={18} height={18} rx={4}/>
    {extras&&<Symbol icon={Check} x={14} y={86} size={16}/>}<Label x={39} y={99}>Include optional tools</Label>
    <Pointer x={extras?27:174} y={extras?97:56}/>
  </Window>
    <Line d="M224 60h57"/>
    <Line d="M224 102h57" live={extras}/>
    <Window x={282} width={314} title={extras?'All nine steps':'Four essential steps'} icon={Layers}>
      <g className="sa-arrival">
        <Symbol icon={Cpu} x={11} y={42} size={21}/>
        <Label x={39} y={57}>Local engine and speech model</Label>
        <g transform="translate(268 39)" className="sa-choice-check"><Symbol icon={Check} x={0} y={0}/></g>
      </g>
      <path stroke="#cedcd9" d="M11 73h290"/>
      <g className="sa-arrival sa-last">
        {[MessageCircle,Film,Headphones,Captions,Layers].map((icon,i)=>
          <g key={i} opacity={extras?1:.55}><Symbol icon={icon} x={12+i*23} y={84} size={18}/></g>)}
        <Label x={139} y={98} small>{extras?'Five extra tools included':'Add more tools later'}</Label>
      </g>
    </Window></>;
}
function Engine({variant}:{variant:SetupArtVariant}) {
  const blocked=variant==='needs-attention',verified=variant==='ready';
  return <><Window x={6} width={260} title="Local speech tools" icon={Monitor}>
    <Row y={37} w={236} icon={Cpu} label="Speech engine"/><Row y={80} w={236} icon={AudioLines} label="Audio tools · FFmpeg"/>
    <g className="sa-probe"><path d="M16 30v85" strokeWidth="3"/></g>
  </Window><Line d="M267 60h21q12 0 19 11l5 6h29"/><Line d="M267 101h21q12 0 19-15l5-7h29"/>
    <Window x={346} width={249} title="Speech setup check" icon={ScanLine}>
      <Symbol icon={blocked?Wrench:Monitor} x={14} y={45} size={39}/>
      <Label x={63} y={65}>{blocked?'Review engine status':verified?'Both tools available':'Check both tools'}</Label>
      <Label x={63} y={86} small>{blocked?'See the repair action below.':verified?'Continue to the speech model.':'Read the result below.'}</Label>
      {verified&&<Checkpoint x={190} y={93}/>}
    </Window></>;
}
function Model({variant,alternateSpeech}:{variant:SetupArtVariant;alternateSpeech:boolean}) {
  const ready=variant==='ready',blocked=variant==='needs-attention',checking=variant==='checking';
  return <><Window x={6} width={269} title={ready?'Installed speech model':'Speech model files'} icon={Package}>
    <Symbol icon={Package} x={17} y={47} size={34}/><Label x={65} y={62}>{alternateSpeech?'Compatible speech model':'OmniVoice'}</Label>
    <Label x={65} y={82} small>{ready?'Stored on this computer':blocked?'Check the requirement below':checking?'Checking local files':'One local installation'}</Label>
    <g className="sa-file-stack">{[0,1,2].map(i=><rect key={i} x={18+i*22} y={99} width={16} height={7} rx={2}/>)}</g>
  </Window><Arrow x={283}/>
    <Window x={345} width={250} title="Model drive" icon={HardDrive}>
      <Row y={37} w={226} icon={ready?FileCheck2:blocked?Wrench:checking?ScanLine:Folder}
        label={ready?'Reuse local files':blocked?'Review model status':checking?'Look for the model':'Save the model files'} tone={ready?'mint':blocked?'amber':'plain'}/>
      <Symbol icon={HardDrive} x={17} y={78} size={24}/><Label x={49} y={95} small>{ready?'Ready for speech generation':blocked?'Resolve the issue, then retry.':checking?'Wait for the setup check.':'Yap! checks the local files.'}</Label>
    </Window></>;
}
function Replies() {
  return <><Window x={6} width={222} title="Choose a reply model" icon={MessageCircle}>
    <Label x={14} y={50}>AI model</Label><Row y={59} w={198} icon={Package} label="Selected local model"/>
    <Label x={14} y={109} small>Assign it if needed.</Label>
  </Window><g transform="translate(241 46)"><rect className="sa-engine" width="89" height="52" rx="8"/>
    <Symbol icon={Cpu} x={32} y={7} size={25}/><Label x={15} y={45} small>Local AI</Label></g>
    <Line d="M227 73h14m90 0h18"/>
    <Window x={349} width={246} title="Example chat" icon={MessageCircle}>
      <g className="sa-conversation"><path className="sa-bubble" d="M13 36h172q6 0 6 6v18q0 6-6 6H29l-12 6v-6h-4z"/>
        <Label x={23} y={56}>One more round?</Label></g>
      <g className="sa-answer"><path className="sa-bubble sa-response" d="M77 78h151q5 0 5 5v17l-5 5h-4v8l-13-8H77q-5 0-5-5V83q0-5 5-5z"/>
        <Label x={88} y={98}>Count me in!</Label></g>
    </Window></>;
}
function VideoImport() {
  return <><Window x={6} width={322} title="Example source recording" icon={Film}>
    <rect className="sa-timeline" x={12} y={41} width={298} height={42} rx={5}/>
    <rect className="sa-segment sa-mint" x={14} y={43} width={113} height={38} rx={3}/>
    <rect className="sa-segment sa-sand" x={129} y={43} width={57} height={38} rx={3}/>
    <rect className="sa-segment sa-blue" x={188} y={43} width={120} height={38} rx={3}/>
    <Wave x={22} y={62} w={96} scale={.85}/><Symbol icon={Music2} x={147} y={52}/><Wave x={198} y={62} w={100} scale={.85}/>
    <Label x={26} y={102} small>Speaker 1</Label><Label x={136} y={102} small>Music</Label><Label x={207} y={102} small>Speaker 2</Label>
    <g className="sa-video-scan"><path className="sa-needle" d="M14 36v51"/></g>
  </Window><Line d="M328 72h18q8 0 14-10l8-13h17"/><Line d="M346 72q8 0 14 11l8 13h17"/>
    <Window x={386} width={209} title="Review speaker clips" icon={Headphones}>
      <g className="sa-arrival sa-first"><Row y={36} w={185} icon={UserRound} label="Speaker 1" tone="mint"/></g>
      <g className="sa-arrival sa-last"><Row y={79} w={185} icon={UserRound} label="Speaker 2"/></g>
    </Window></>;
}
function Adviser() {
  return <><Window x={6} width={261} title="Your listening note" icon={Headphones}>
    <Wave x={14} y={62} w={82} scale={1.05}/><path className="sa-silence" d="M99 62h61"/><Wave x={166} y={62} w={77}/>
    <g className="sa-note-pin"><path className="sa-needle" d="M132 39v37"/><circle cx={132} cy={42} r={5}/></g>
    <Row y={80} w={237} icon={PencilLine} label="0:03 · Long pause"/>
  </Window><Arrow x={278}/>
    <Window x={343} width={252} title="Speech review adviser" icon={SlidersHorizontal}>
      <Row y={36} w={228} icon={MousePointer2} label="Request advice"/><Pointer x={194} y={50}/>
      <g className="sa-answer"><Row y={79} w={228} icon={ClipboardList} label="Review suggested settings" tone="mint"/></g>
    </Window></>;
}
const phrase=[
  {word:'Thanks',x:101,w:91,scale:.98},
  {word:'for',x:212,w:57,scale:.58},
  {word:'the',x:289,w:62,scale:.58},
  {word:'support!',x:370,w:127,scale:.98},
];
function Timing() {
  return <><Window x={6} width={589} title="Example caption timing" icon={Captions}>
    <path className="sa-silence" d="M22 56h544"/>
    {phrase.map(({word,x,w,scale},index)=><g key={word}>
      <Wave x={x} y={56} w={w} scale={scale}/>
      <g className={index===phrase.length-1?'sa-word sa-final-word':'sa-word'} style={{
        '--word-delay':(.25+(x-98)*3/396)+'s',
        '--word-duration':(w*3/396)+'s',
      } as CSSProperties}>
        <rect x={x-6} y={80} width={w+12} height={27} rx={5}/>
        <text className="sa-text" textAnchor="middle" x={x+w/2} y={98}>{word}</text>
      </g>
    </g>)}
    <g className="sa-time-cursor"><path className="sa-needle" d="M98 35v40"/><path className="sa-pin" d="M94 30h8l-4 7z"/></g>
  </Window></>;
}
function Training({variant}:{variant:SetupArtVariant}) {
  const blocked=variant==='needs-attention',ready=variant==='ready';
  return <><Window x={6} width={162} title="Training data" icon={FileAudio}>
    <Wave x={16} y={56} w={126}/><Label x={14} y={87}>Voice samples</Label><Label x={14} y={104} small>Exact transcripts</Label>
  </Window><Line d="M169 75h30"/>
    <Window x={200} width={187} title="Hardware check" icon={Cpu}>
      <Row y={36} w={163} icon={Cpu} label="NVIDIA CUDA" tone={blocked?'amber':ready?'mint':'plain'}/>
      <Label x={15} y={98} small>{blocked?'Unavailable on this setup':ready?'Hardware available':'Check this computer'}</Label>
    </Window><Line d="M388 75h38" live={!blocked}/>
    <Window x={427} width={168} title="Voice training" icon={Layers}>
      <Symbol icon={blocked?LockKeyhole:Layers} x={16} y={43} size={29}/>
      <Label x={15} y={86}>{blocked?'Training unavailable':'LoRA adapter'}</Label>
      <Label x={15} y={104} small>{blocked?'Skip this optional tool.':'Train after setup.'}</Label>
    </Window></>;
}
type Finish={origin:string;what:string;icon:LucideIcon;destination:string;action:string;next:LucideIcon};
const nextActions:Partial<Record<SetupArtVariant,Finish>>={
  test:{origin:'Saved voice',what:'Reference and transcript',icon:UserRound,destination:'Speech sandbox',action:'Test a sentence privately',next:Headphones},
  record:{origin:'Voice library',what:'Start with a voice source',icon:Folder,destination:'Add a voice',action:'Record, upload or import',next:Mic},
  review:{origin:'Voice library',what:'A saved item to review',icon:FileAudio,destination:'My Voices',action:'Review the suggested item',next:SquarePen},
  profile:{origin:'Saved recording',what:'Transcript available',icon:FileCheck2,destination:'Add a voice',action:'Name your first voice',next:UserRound},
  library:{origin:'Voice library',what:'Library status unconfirmed',icon:Folder,destination:'My Voices',action:'Check voices and recordings',next:ScanLine},
  checking:{origin:'Speech setup',what:'Current setup check',icon:Monitor,destination:'Voice library',action:'Check for a saved voice',next:ScanLine},
  'needs-attention':{origin:'Speech setup',what:'A tool needs attention',icon:Wrench,destination:'Speech setup',action:'Check the required tool',next:ListChecks},
};
function FinishArt({variant}:{variant:SetupArtVariant}) {
  const result=nextActions[variant]??nextActions.library!;
  return <><Window x={6} width={258} title={result.origin} icon={result.icon}>
    <Symbol icon={result.icon} x={17} y={44} size={29}/><Label x={15} y={96}>{result.what}</Label>
  </Window><Arrow x={281}/>
    <Window x={343} width={252} title={result.destination} icon={result.next}>
      <g className="sa-answer"><Row y={48} w={228} icon={result.next} label={result.action} tone={variant==='needs-attention'?'amber':'mint'}/></g>
      <Pointer x={199} y={69}/>
    </Window></>;
}

export function SetupStepArtwork({step,variant,extras,alternateSpeech}:{step:number;variant:SetupArtVariant;extras:boolean;alternateSpeech:boolean}) {
  let art:ReactNode;
  switch(step){
    case 0:art=<Routes extras={extras}/>;break;
    case 1:art=<Engine variant={variant}/>;break;
    case 2:art=<Model variant={variant} alternateSpeech={alternateSpeech}/>;break;
    case 3:art=<Replies/>;break;
    case 4:art=<VideoImport/>;break;
    case 5:art=<Adviser/>;break;
    case 6:art=<Timing/>;break;
    case 7:art=<Training variant={variant}/>;break;
    default:art=<FinishArt variant={variant}/>;
  }
  return <svg key={String(extras)+String(alternateSpeech)} className="sa-diagram" viewBox="0 0 602 140" aria-hidden="true" focusable="false">{art}</svg>;
}
