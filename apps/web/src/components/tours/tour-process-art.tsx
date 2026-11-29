import {Check,CheckCheck,Clock3,FileCheck2,FileText,Headphones,Monitor,Radio,Search,ShieldCheck,SlidersHorizontal,SquarePen,Unplug,X} from 'lucide-react';
import type {CSSProperties} from 'react';
import type {TourStep} from '@/lib/tours/types';
import type {ScreenDemo} from './screen-demo-types';
import './tour-process-art.css';

type Props = {demo:ScreenDemo; step:TourStep};
type Field = ScreenDemo['fields'][number];
const motion = (name:string) => ({'--process-motion':'tour-process-'+name} as CSSProperties);
const fit = (value:string, limit:number) => value.length<=limit?value:value.slice(0,limit-1).trimEnd()+'…';
const field = (demo:ScreenDemo, label:RegExp) => demo.fields.find(item=>label.test(item.label))?.value;

function splitLines(value:string, limit:number, count=2) {
  const words=value.trim().split(/\s+/);
  const lines:string[]=[];
  let line='';
  for (const word of words) {
    if (line && (line+' '+word).length>limit && lines.length<count-1) {
      lines.push(line);
      line='';
    }
    line=line?line+' '+word:word;
  }
  lines.push(fit(line,limit));
  return lines;
}

function Lines({value,x,y,limit,size=18,count=2,anchor='start',className='process-body'}:{value:string;x:number;y:number;limit:number;size?:number;count?:number;anchor?:'start'|'middle';className?:string}) {
  return <text x={x} y={y} fontSize={size} textAnchor={anchor} className={className}>
    {splitLines(value,limit,count).map((line,i)=><tspan x={x} dy={i?size*1.18:0} key={i}>{line}</tspan>)}
  </text>;
}

function statusOf(result:string) {
  if (/block|reject|failed|error|disconnect|unavailable/i.test(result)) return 'stopped';
  if (/held|review|waiting|paused|ready to test|needs|pending/i.test(result)) return 'waiting';
  return 'ready';
}

function TicketArt({demo,step}:Props) {
  const source=field(demo,/^original$|^message$|^test message$|^match$|^sender$|^user$|^incoming$|^minimum amount$/i)??demo.example;
  const detail=field(demo,/reason|review mode|when a rule matches|match policy|user tier|amount|when matched|decision|banned phrase/i)??step.from;
  const state=statusOf(demo.result);
  const Mark=state==='waiting'?Clock3:state==='stopped'?X:CheckCheck;
  return <g className="process-routing" data-outcome={state}>
    <path className="process-shadow" d="M25 46h226v140H25z" transform="rotate(-3 132 110)"/>
    <g transform="rotate(-3 132 110)">
      <path className="process-sheet" d="M26 39h216v38a10 10 0 0 0 0 20v78H26V97a10 10 0 0 0 0-20z"/>
      <path d="M34 108h200" className="process-dash"/>
      <ShieldCheck x={43} y={51} width={29} height={29} className="process-accent-line"/>
      <text x={81} y={70} className="process-kicker">{fit(demo.surface,22)}</text>
      <Lines value={source} x={43} y={99} limit={22} size={16} count={1}/>
      <Lines value={detail} x={43} y={132} limit={23} size={15} className="process-note"/>
    </g>
    <path d="M239 111h50q14 0 24-12l17-21q6-8 18-8h40 M291 111q10 0 19 10l22 24q8 8 18 8h33" className="process-lane"/>
    <path d="M239 111h50q14 0 24-12l17-21q6-8 18-8h43" pathLength={100} className="process-lane-active" data-process-motion="" style={motion('trace')}/>
    <path d="m381 62 11 8-11 8" className="process-accent-line"/>
    <g className="process-moving-ticket" data-process-motion="" style={motion('ticket')}>
      <rect x={253} y={98} width={39} height={25} rx={4} className="process-accent-fill"/>
      <path d="M260 105h23m-23 6h14" className="process-knockout"/>
    </g>
    <path d="M403 29h133l31 31v108a6 6 0 0 1-6 6H403z" className="process-sheet"/>
    <path d="M536 30v29h29" className="process-fold"/>
    <text x={418} y={59} className="process-kicker">Outcome</text>
    <Lines value={demo.result} x={418} y={83} limit={16} size={16}/>
    <g className="process-stamp" data-process-motion="" style={motion('stamp')}>
      <ellipse cx="480" cy="140" rx="48" ry="19" className="process-seal"/>
      <ellipse cx="480" cy="140" rx="42" ry="14" className="process-seal-inner"/>
      <Mark x={468} y={128} width={24} height={24}/>
    </g>
    <g transform="translate(376 144)"><circle cx={6} cy={9} r={4} className="process-faint-fill"/></g>
  </g>;
}

function ArchiveArt({demo,step}:Props) {
  const questionnaire=/persona|answers json|questionnaire/i.test(demo.surface+' '+demo.example);
  const take=questionnaire?demo.example:field(demo,/recording|sample|selected take|audio file|archive|package|filename|recorded take/i)??demo.fields[0]?.value??step.from;
  const shelf=field(demo,/^voice$|profile|library|folder|destination|adapter name|^name$/i)??demo.result;
  const FileIcon=questionnaire?FileText:Headphones;
  return <g>
    <path d="M27 166h155m-117 10h117" className="process-faint-line"/>
    <g transform="rotate(-4 109 92)">
      <path className="process-sheet" d="M33 43h146l20 22v85H33z"/>
      <path className="process-fold" d="M178 43v23h20"/>
      <FileIcon x={45} y={55} width={22} height={22} className="process-accent-line"/>
      <text x={76} y={70} className="process-kicker">{questionnaire?'Questionnaire':fit(demo.fields[0]?.label??'Recording',14)}</text>
      {questionnaire?<path d="M50 86h112m-112 8h125m-125 8h75" className="process-faint-line"/>:<WaveStrip x={48} y={96} width={130}/>}
      <Lines value={take} x={46} y={133} limit={21} size={15} count={1}/>
    </g>
    <path d="M206 107c39-40 72-42 116-23" className="process-lane" />
    <path d="M206 107c39-40 72-42 116-23m-10-11 12 12-17 2" pathLength={100} className="process-lane-active" data-process-motion="" style={motion('trace')}/>
    <path d="M339 63h52l15 14h115a8 8 0 0 1 8 8v88H337z" className="process-folder-back"/>
    <g transform="rotate(4 415 111)">
      <path className="process-stack" d="M361 61h131v85H361z"/>
      <path className="process-faint-line" d="M371 71h76m-76 9h110"/>
    </g>
    <g data-process-motion="" style={motion('file-in')}>
      <rect x={354} y={42} width={139} height={99} rx={5} className="process-sheet"/>
      <FileText x={363} y={50} width={19} height={19} className="process-accent-line"/>
      <text x={389} y={64} className="process-kicker">{fit(take,14)}</text>
      {questionnaire?<path d="M369 76h107m-107 9h79" className="process-faint-line"/>:<WaveStrip x={370} y={86} width={105}/>}
    </g>
    <path className="process-folder-front" d="M327 95h76l13 12h125l-14 70a8 8 0 0 1-8 6H353a9 9 0 0 1-9-7z"/>
    <Lines x={435} y={134} anchor="middle" value={shelf} limit={20} size={18}/>
    <g className="process-folder-seal" data-process-motion="" style={motion('stamp')}><circle cx={525} cy={168} r={19}/><Check x={512} y={155} width={26} height={26}/></g>
  </g>;
}

function WaveStrip({x,y,width}:{x:number;y:number;width:number}) {
  const heights=[4,8,13,20,8,16,26,12,5,17,25,13,8,19,10,4,13,20,8,4];
  return <g className="process-wave">{heights.map((h,i)=><path key={i} d={'M'+(x+i*width/(heights.length-1))+' '+(y-h/2)+'v'+h}/>)}</g>;
}

function difference(before:string,after:string):[string,string,string] {
  const a=Array.from(before), b=Array.from(after);
  let head=0,tail=0;
  while(head<Math.min(a.length,b.length)&&a[head]===b[head])head++;
  while(tail<Math.min(a.length,b.length)-head&&a[a.length-1-tail]===b[b.length-1-tail])tail++;
  return [b.slice(0,head).join(''),b.slice(head,b.length-tail).join(''),b.slice(b.length-tail).join('')];
}

function TextProof({demo,step}:Props) {
  const before=field(demo,/original|your answer|spelling|emote code|test message|donation message|^message$|^question$/i)??demo.example;
  const after=field(demo,/^spoken|what the voice reads|say instead|pronunciation|suggestion|prepared|reply text/i)??demo.result;
  const original=fit(before,47), corrected=fit(after,47);
  const [head,change,tail]=difference(original,corrected);
  const [oldHead,oldChange,oldTail]=difference(corrected,original);
  const proofFontSize=Math.min(23,Math.max(14,690/Math.max(original.length,corrected.length,1)));
  return <g>
    <g transform="rotate(-2 255 62)">
      <rect x="38" y="28" width="444" height="67" rx="6" className="process-shadow"/>
      <rect x="34" y="23" width="444" height="67" rx="6" className="process-sheet"/>
      <text x={51} y={45} className="process-kicker">Original wording</text>
      <text x={51} y={73} fontSize={proofFontSize} className="process-manuscript" xmlSpace="preserve"><tspan>{oldHead}</tspan><tspan className="process-proof-old">{oldChange}</tspan><tspan>{oldTail}</tspan></text>
    </g>
    <path className="process-lane-active" d="M489 44c36 0 51 18 50 46 0 12-8 23-20 28m4-13-6 14 16 2" pathLength={100} data-process-motion="" style={motion('trace')}/>
    <g className="process-proof-sheet" data-process-motion="" style={motion('proof-sheet')}>
      <path d="M73 110h459v70a7 7 0 0 1-7 7H68v-70z" className="process-proof-shadow"/>
      <path d="M65 103h449l11 12v61a6 6 0 0 1-6 6H65z" className="process-proof"/>
      <path d="M514 104v12h10" className="process-fold"/>
      <SquarePen x={82} y={115} width={18} height={18} className="process-accent-line"/>
      <text x={108} y={129} className="process-kicker">{fit(demo.fields.find(f=>/prepared|spoken|suggestion|say instead|pronunciation/i.test(f.label))?.label??step.to,32)}</text>
      <g data-process-motion="" style={motion('write')}><text x={84} y={161} fontSize={proofFontSize} className="process-manuscript" xmlSpace="preserve"><tspan>{head}</tspan><tspan className="process-proof-change">{change}</tspan><tspan>{tail}</tspan></text></g>
    </g>
  </g>;
}

function PatchCable({demo}:Props) {
  const nodes=field(demo,/^provider$|^host$|^source$|^channel$|^device$/i);
  const source=nodes??(/Streamlabs|StreamElements/.exec(demo.surface)?.[0])??(/OBS/i.test(demo.surface)?'OBS Studio':demo.fields[0]?.value??demo.surface);
  const target=/OBS/i.test(demo.surface)&&!/connect to OBS/i.test(demo.surface)?'OBS Studio':'Mymio Live';
  const disconnected=/disconnect|unavailable/i.test(demo.result);
  const connected=!disconnected&&/connection ready|scene changes available|ready to receive|connected|confirmed/i.test(demo.result)&&!/can be confirmed/i.test(demo.result);
  const NodeIcon=/OBS|127\.0\.0\.1/i.test(source)?Monitor:Radio;
  const BadgeIcon=disconnected?Unplug:connected?Check:Clock3;
  return <g className="process-network" data-disconnected={disconnected}>
    <path d="M38 137h137l-9 18H50z" className="process-shadow"/>
    <rect x={48} y={41} width={114} height={95} rx={13} className="process-machine"/>
    <rect x={55} y={48} width={100} height={61} rx={8} className="process-screen"/>
    <NodeIcon x={82} y={55} width={47} height={47} className="process-accent-line"/>
    <path d="M67 122h13m6 0h13" className="process-muted-line"/>
    <circle cx={144} cy={122} r={4} className="process-led"/>
    <Lines x={105} y={176} anchor="middle" value={source} limit={22} count={1} size={16}/>
    <path d="M161 116h19c27 0 17-55 48-55h37c36 0 23 66 54 66h51" className="process-cable-sleeve"/>
    <path d="M161 116h19c27 0 17-55 48-55h37c36 0 23 66 54 66h51" className="process-cable-inside"/>
    {connected&&<path d="M164 116h16c27 0 17-55 48-55h37c36 0 23 66 54 66h52" pathLength={100} className="process-data-pulse" data-process-motion="" style={motion('signal')}/>}
    <g className="process-connector" data-process-motion="" style={motion(disconnected?'unplug':'plug')}><path d="M357 117h19l10 6v10l-10 5h-19z" className="process-plug"/><path d="M385 124h11m-11 7h11" className="process-accent-line"/></g>
    <path d="M438 140v11m-25 2h68" className="process-muted-line"/>
    <rect x={398} y={44} width={128} height={97} rx={10} className="process-machine"/>
    <rect x={405} y={52} width={114} height={76} rx={5} className="process-screen"/>
    <g data-process-motion="" style={motion('stamp')}><circle cx={461} cy={89} r={23} className="process-network-badge"/><BadgeIcon x={448} y={76} width={26} height={26}/></g>
    <Lines x={463} y={176} anchor="middle" value={target} limit={21} count={1} size={16}/>
  </g>;
}

function FormReceipt({demo,step}:Props) {
  const words:string[]=(step.title+' '+demo.action+' '+demo.result).toLowerCase().match(/[\p{L}\p{N}]+/gu)??[];
  const selected=demo.fields.find(item=>item.label.toLowerCase().split(/[^\p{L}\p{N}]+/u).some(word=>word.length>3&&words.includes(word)))??demo.fields[0]??{label:step.from,value:demo.example};
  return <g>
    <g transform="rotate(-3 125 93)">
      <rect x={36} y={43} width={190} height={119} rx={8} className="process-shadow"/>
      <rect x={31} y={37} width={190} height={119} rx={8} className="process-sheet"/>
      <SlidersHorizontal x={47} y={53} width={19} height={19} className="process-accent-line"/>
      <text x={75} y={68} className="process-kicker">{fit(selected.label,18)}</text>
      <Lines x={48} y={96} value={selected.value} limit={19} size={16}/>
      <path d="M51 136h146" className="process-slider-bed"/>
      <g data-process-motion="" style={motion('knob')}><circle cx={161} cy={136} r={9} className="process-slider-knob"/><path d="M159 133v6m4-6v6" className="process-knurl"/></g>
    </g>
    <path d="M237 98h66m-11-10 12 10-12 10" pathLength={100} className="process-lane-active" data-process-motion="" style={motion('trace')}/>
    <path d="M335 73h190l12 18v50l-9 11H334l-10-13V91z" className="process-machine"/>
    <path d="M335 76h188l10 14H327z" className="process-fold"/>
    <path d="M345 140h170" className="process-printer-slot"/>
    <g data-process-motion="" style={motion('receipt')}>
      <path d="M350 115h160v70l-9-4-8 5-9-5-9 5-9-5-9 5-9-5-9 5-9-5-9 5-9-5-9 5-9-5-9 5-9-5-10 5z" className="process-receipt"/>
      <Lines value={demo.result} x={430} y={147} anchor="middle" limit={17} size={16}/>
    </g>
    <path d="M340 103h180v15H340z" className="process-machine"/>
    <path d="M349 119h162" className="process-printer-slot"/>
    <path d="M343 96h23m7 0h10" className="process-muted-line"/>
    <g data-process-motion="" style={motion('stamp')}><circle cx={506} cy={98} r={4} className="process-led"/></g>
    <FileCheck2 x={407} y={37} width={28} height={28} className="process-success-line"/>
  </g>;
}

function ActivityLedger({demo,step}:Props) {
  const entries=demo.fields.slice(0,3);
  const selectedIndex=/older|earlier/i.test(step.title)&&entries.length?entries.length-1:0;
  const selected:Field=entries[selectedIndex]??{label:demo.surface,value:demo.example};
  return <g>
    <path d="M49 27h252v142H49z" className="process-stack" transform="rotate(-3 170 90)"/>
    <rect x={37} y={28} width={267} height={150} rx={7} className="process-sheet"/>
    <path d="M63 31v145" className="process-faint-line"/>
    {[47,79,111,143].map(y=><circle cx={50} cy={y} r={4} className="process-hole" key={y}/>)}
    <text x={78} y={52} className="process-kicker">{fit(demo.surface,25)}</text>
    {entries.map((entry,i)=><g key={entry.label+i} transform={'translate(0 '+i*37+')'}>
      {i===selectedIndex&&<rect x={71} y={59} width={222} height={30} rx={4} className="process-ledger-focus" data-process-motion="" style={motion('highlight')}/>}
      <text x={79} y={79} className="process-note" fontSize={14}>{fit(entry.label+' · '+entry.value,30)}</text>
      <path d="M77 93h215" className="process-faint-line"/>
    </g>)}
    <path d="M312 87h28l13-15" className="process-lane-active" pathLength={100} data-process-motion="" style={motion('trace')}/>
    <g data-process-motion="" style={motion('lens')}>
      <path d="m455 127 40 39" className="process-lens-handle"/>
      <circle cx={419} cy={92} r={57} className="process-lens-housing"/>
      <circle cx={419} cy={92} r={49} className="process-lens-glass"/>
      <Search x={398} y={59} width={35} height={35} className="process-accent-line"/>
      <Lines value={selected.value} x={419} y={111} limit={12} size={14} anchor="middle" count={2}/>
    </g>
    <Lines value={demo.result||step.to} x={421} y={189} limit={26} size={15} anchor="middle" count={1}/>
  </g>;
}

function composition({demo,step}:Props) {
  const location=demo.surface+' '+demo.activeTab;
  const topic=step.title+' '+demo.action;
  if (/check a tag|give chat an action tag/i.test(topic)) return 'ticket';
  if (/7TV|pronunciation|analysis preview|private preview|donation analysis|text repair|improve answers|action tags|reply prompt/i.test(location) && !/readiness|download|engine|model/i.test(topic)) return 'text';
  if (/queue|held alert|under review|voice error|playback details|delivery|message rules|special characters|try a message|moderation|pattern rules|donation amount rules|pending alert/i.test(location)) return 'ticket';
  if (/connection|streamlabs|streamelements|browser source|OBS studio|OBS scene rules/i.test(location)||/connect.*engine|connection|connect .*model/i.test(topic)) return 'network';
  if (demo.kind==='timeline'&&/alert|donation|test persona|amount rule/i.test(location)) return 'ticket';
  if (/archive|import answers|export answers|import voice|export voice|voice library|my voices|recordings|recorded take|saved profile/i.test(location+' '+topic)||/bring back a saved personality/i.test(topic)) return 'archive';
  if (/repair text|change.*wording|correct|pronunciation|prepare.*message|action prompt|custom prompt/i.test(topic)||demo.fields.some(item=>/original wording|original donation|prepared message|suggestion/i.test(item.label))) return 'text';
  return demo.kind==='list'?'ledger':'receipt';
}

export function ProcessArt({demo,step}:Props) {
  const art=composition({demo,step});
  const Illustration={ticket:TicketArt,text:TextProof,archive:ArchiveArt,network:PatchCable,ledger:ActivityLedger,receipt:FormReceipt}[art];
  return <div className="tour-process-art" aria-hidden="true" data-process-art={art}>
    <svg viewBox="0 0 585 210" preserveAspectRatio="xMidYMid meet" focusable="false">
      <Illustration demo={demo} step={step}/>
    </svg>
  </div>;
}
