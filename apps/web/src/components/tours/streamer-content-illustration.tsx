import type {CSSProperties, ReactElement, ReactNode} from 'react';
import {BookOpen, Check, CircleStop, Headphones, LockKeyhole, MessageCircle, Monitor, PenLine, ShieldCheck, Volume2} from 'lucide-react';
import type {StreamerBeat, StreamerScene} from '@/lib/tours/streamer-story';
import './streamer-content-illustration.css';

// SVG geometry and typography are in the same coordinate space. Each transition
// reads the player's clock, so changing speed or pausing needs no second timeline.
function Illustration({family,state,description,children}:{family:string;state:string;description:string;children:ReactNode}){
  return <svg className="streamer-content-art" data-content-art={family} data-state={state}
    viewBox="0 0 1000 246" role="img" aria-label={description} lang="en">
    <g aria-hidden="true">{children}</g>
  </svg>;
}

function Lines({x,y,width,text,size=20,gap=1.28,className=''}:{x:number;y:number;width:number;text:string;size?:number;gap?:number;className?:string}){
  const limit=Math.max(8, Math.floor(width/(size*.55)));
  const lines:string[]=[];
  let current='';
  for(const word of text.split(/\s+/)){
    if(current&&(current+' '+word).length>limit){lines.push(current);current='';}
    current+=current?' '+word:word;
  }
  if(current)lines.push(current);
  return <text x={x} y={y} className={'sca-type '+className} fontSize={size}>
    {lines.map((line,i)=><tspan key={i} x={x} dy={i?gap*size:0}>{line}</tspan>)}
  </text>;
}

function Label({x,y,children}:{x:number;y:number;children:ReactNode}){
  return <text x={x} y={y} className="sca-label">{children}</text>;
}

function SpeechPaper({x,y,width,height,children}:{x:number;y:number;width:number;height:number;children:ReactNode}){
  return <g transform={`translate(${x} ${y})`}>
    <path d={`M18 2h${width-36}q16 0 16 16v${height-40}q0 16-16 16H57l-22 15 3-15H18Q2 ${height-6} 2 ${height-22}V18Q2 2 18 2Z`} className="sca-paper"/>
    {children}
  </g>;
}

function MessageStamp({x,y,done}:{x:number;y:number;done:boolean}){
  return <g transform={`translate(${x} ${y})`} className={done?'sca-stamp-done':'sca-stamp-wait'}>
    <circle r="31" className="sca-stamp-ring"/>
    {done?<Check x={-15} y={-15} size={30} strokeWidth={2.4}/>:<MessageCircle x={-14} y={-14} size={28}/>}
  </g>;
}

function Signal({active,x,y}:{active:boolean;x:number;y:number}){
  return <g transform={`translate(${x} ${y})`} className={active?'sca-signal is-voiced':'sca-signal'}>
    {[11,24,37,20,48,59,31,44,22,38,49,19,8].map((h,i)=>
      <line key={i} x1={i*5} x2={i*5} y1={-h*.5} y2={h*.5} strokeWidth="3.4" strokeLinecap="round" style={{'--bar-order':i/12} as CSSProperties}/>)}
  </g>;
}

type CopyState='received'|'scanning'|'insert'|'checked';
function RepairArt({state,caption,note,title}:{state:CopyState;caption:string;note?:string;title?:string}){
  const split=state==='insert'||state==='checked',checked=state==='checked';
  return <Illustration family="repair" state={state} description={caption}>
    <g transform="translate(23 27)">
      <rect x="4" y="12" width="675" height="171" rx="16" className="sca-paper-shadow" transform="rotate(-1 300 120)"/>
      <path d="M18 4h635l20 20v122q0 16-16 16H18q-15 0-15-15V19Q3 4 18 4Z" className="sca-paper"/>
      <path d="M652 4v22h21" className="sca-fold"/>
      <MessageCircle x={25} y={20} size={20} className="sca-blue"/>
      <Label x={54} y={36}>{title??(checked?'Prepared message':'Jamie’s donation')}</Label>
      <path d="M25 109h615" className="sca-rule"/>
      <g className="sca-proof">
        <text x="25" y="100" textLength="134.4" lengthAdjust="spacingAndGlyphs">Thanks</text>
        <g className={split?'sca-token-move':''}>
          <text x="159.4" y="100">for the stream!</text>
        </g>
        {split&&<g className="sca-space-bracket"><rect x="159" y="64" width="22.4" height="43" rx="4"/><path d="M163 94v5h14v-5" /></g>}
        {state==='scanning'&&<g className="sca-scan"><rect x="24" y="61" width="40" height="47" rx="5"/><path d="m57 106 8 9" /></g>}
      </g>
      <path d="M170 115v12h30" className="sca-note-rule" opacity={split?1:.45}/>
      <text x="208" y="135" className="sca-annotation">{note??(split?'One space separates the two words':state==='scanning'?'Finding the word boundary':'Two words run together')}</text>
    </g>
    <path d="M705 119h43m-8-8 9 8-9 8" className="sca-connector"/>
    <g transform="translate(764 41)">
      <path d="M15 2h172q14 0 14 14v120q0 13-13 13H15Q2 149 2 136V16Q2 2 15 2Z" className={checked?'sca-result-ready':'sca-result-idle'}/>
      <Volume2 x={18} y={19} size={23} className={checked?'sca-green':'sca-muted'}/><Label x={49} y={36}>Voice text</Label>
      {checked?<><Lines x={20} y={76} width={167} text="Thanks for the stream!" size={22}/><Check x={164} y={115} size={20} className="sca-green"/></>:
        <><path d="M23 70h135m-135 17h98" className="sca-placeholder"/><text x="23" y="119" className="sca-small">{state==='insert'?'Ready to inspect':'Awaiting the check'}</text></>}
    </g>
  </Illustration>;
}

type FilterState='input'|'clean'|'block'|'allow';
const routes={
  clean:{y:49,label:'Clean the words',Icon:PenLine},
  block:{y:122,label:'Block the alert',Icon:CircleStop},
  allow:{y:195,label:'Allow the message',Icon:Check},
};
function FilterArt({state,message,rule,result,caption}:{state:FilterState;message:string;rule:string;result:string;caption:string}){
  return <Illustration family="filter" state={state} description={caption}>
    <SpeechPaper x={12} y={54} width={260} height={137}>
      <MessageCircle x={18} y={16} size={20} className="sca-blue"/><Label x={47} y={33}>Message to check</Label>
      <Lines x={20} y={78} width={217} text={message} size={24}/>
    </SpeechPaper>
    <path d="M277 122h28" className="sca-connector"/>
    <g transform="translate(308 53)">
      <path d="M0 12Q0 0 13 0h195v104l-29 28H13Q0 132 0 119Z" className="sca-rule-box"/>
      <path d="M178 132v-16q0-12 12-12h18" className="sca-fold"/>
      <ShieldCheck x={17} y={17} size={23} className="sca-blue"/><Label x={49} y={35}>Match rule</Label>
      <Lines x={18} y={80} width={173} text={rule} size={24}/>
      {state!=='input'&&<path d="M20 91h97" pathLength="1" className="sca-ink-mark"/>}
    </g>
    {(Object.keys(routes) as Array<keyof typeof routes>).map(key=>{
      const {y,label,Icon}=routes[key], selected=state===key;
      const track=`M520 122h28q18 0 32 ${(y-122)*.55}T634 ${y}h27`;
      return <g key={key} data-route={key} data-selected={selected} className="sca-branch">
        <path d={track} className="sca-branch-rail"/>{selected&&<path d={track} pathLength="1" className="sca-route-trace"/>}
        <g transform={`translate(674 ${y-28})`}>
          <rect width="302" height="56" rx="11"/><Icon x={12} y={17} size={21}/>
          <text x="44" y={selected?23:34} className="sca-branch-label">{label}</text>
          {selected&&<text x="44" y={43} className="sca-branch-result">{result}</text>}
        </g>
      </g>;
    })}
  </Illustration>;
}

function TagArt({edit,step,caption}:{edit:boolean;step:number;caption:string}){
  const tag=edit?'[luck]':'[q]', misses=!edit&&step===3;
  const scanning=(!edit&&step===0)||(edit&&step<2), match=!scanning&&!misses;
  const prompt=edit?'Wish the viewer luck in one warm sentence.':'Answer the viewer’s question briefly.';
  const showPrompt=edit?step===1||step===3:step===2;
  return <Illustration family="opening-tag" state={misses?'no-match':scanning?'inspect':'matched'} description={caption}>
    <g transform="translate(18 26)">
      <rect x="0" y="0" width="570" height="169" rx="16" className="sca-paper"/>
      <Label x={23} y={34}>{edit&&step<2?'Custom action':'Donation message'}</Label>
      <text x="25" y="91" className="sca-tag-type">{misses?'Hi ':''}</text>
      <g transform={`translate(${misses?68:23} 58)`}>
        <rect width={edit?100:59} height="47" rx="7" className={misses?'sca-tag-missed':'sca-tag-match'}/>
        <text x="9" y="32" className="sca-tag-type">{tag}</text>
      </g>
      <text x={edit?135:misses?137:95} y="91" className="sca-message-words">{edit?(step<2?'Good luck':'Alex'):'What should we play?'}</text>
      <path d="M24 115v9h34" className="sca-origin-tick"/><text x="67" y="132" className="sca-small">{misses?'The opening characters are “Hi”':'Match from the start'}</text>
    </g>
    <g className="sca-matching-channel">
      <path d="M594 108h63" className="sca-connector"/>
      {match&&<path d="M594 108h62" pathLength="1" className="sca-route-trace"/>}
      <path d="m647 98 10 10-10 10" className="sca-connector"/>
    </g>
    <g transform="translate(673 24)">
      <path d="M12 12h256l16 16v139H12Z" className="sca-paper-shadow"/>
      <path d="M0 4h260l18 18v141H0Z" className={misses?'sca-result-idle':'sca-prompt-paper'}/><path d="M260 4v19h18" className="sca-fold"/>
      <Label x={18} y={34}>{misses?'Normal conversation':edit&&step<2?'Model instructions':'Action instructions'}</Label>
      <Lines x={18} y={70} width={247} text={misses?'Keep the entire message.':match||edit?(edit?'Good luck':'Question'):'Waiting for a tag match'} size={24}/>
      {(!scanning||edit&&step===1)&&<Lines x={18} y={111} width={239} size={17} text={misses?'No action tag was removed.':showPrompt?prompt:'Opening tag matched'}/>}
    </g>
    <text x="23" y="227" className="sca-small">{misses?'Tag preview · No opening match':showPrompt?(edit?'Text sent with the prompt · Alex':'Text sent with the prompt · What should we play?'):match?'Tag preview · The opening pattern selects the action':'The opening characters determine which action can match.'}</text>
  </Illustration>;
}

function CompanionArt({state,caption}:{state:'waiting'|'compose'|'answered'|'enabled'|'live';caption:string}){
  const answered=state==='answered'||state==='enabled'||state==='live';
  return <Illustration family="persona-reply" state={state} description={caption}>
    <SpeechPaper x={13} y={53} width={308} height={121}>
      <MessageCircle x={22} y={17} size={22} className="sca-blue"/><Label x={52} y={35}>Viewer question</Label>
      <Lines x={23} y={76} width={245} text="What are we playing next?" size={24}/>
    </SpeechPaper>
    <path d="M326 115h89m-8-8 8 8-8 8" className="sca-connector"/>
    <g transform="translate(490 108)" className="sca-host">
      <circle r="67" className="sca-host-halo"/>
      <path d="M-35 26v-47q0-23 32-24 35-1 37 23v46l-18 17h-30Z" className="sca-host-face"/>
      <path d="m-28-24 12-15 14 7 24-6 10 17q-10-5-16-13-16 13-44 10Z" fill="#273e68"/>
      <path d="M-16-2h3m23 0h3" stroke="#193956" strokeWidth="5" strokeLinecap="round"/>
      <path d={answered?'M-7 14q8 11 19-2':'M-7 13q9 4 18 0'} fill="none" stroke="#814331" strokeWidth="3.5" strokeLinecap="round"/>
      <path d="M-42-1v-17a41 41 0 0 1 82 0v20m-1 7q-2 18-22 18" fill="none" stroke="#334780" strokeWidth="5" strokeLinecap="round"/>
      <rect x="-48" y="-8" width="13" height="24" rx="5" fill="#475db4"/><rect x="33" y="-8" width="13" height="24" rx="5" fill="#475db4"/>
      <text x="0" y="89" textAnchor="middle" className="sca-owner">Board Buddy</text>
    </g>
    <path d="M565 115h74" className="sca-connector"/>{(answered||state==='compose')&&<path d="M565 115h74" pathLength="1" className="sca-route-trace"/>}
    <SpeechPaper x={651} y={37} width={336} height={149}>
      {state==='live'?<Monitor x={20} y={19} size={21} className="sca-blue"/>:<LockKeyhole x={20} y={19} size={21} className="sca-blue"/>}
      <Label x={51} y={35}>{state==='live'?'Live queue':'Private reply'}</Label>
      {answered?<Lines x={22} y={75} width={289} text="One more puzzle! Pull up a chair." size={23}/>:
        state==='compose'?<g className="sca-composing">
          {[0,1,2].map(i=><circle key={i} cx={35+i*20} cy="82" r="6" style={{'--dot-order':i*.19} as CSSProperties}/>)}
        </g>:<path d="M24 74h218m-218 21h151" className="sca-placeholder"/>}
    </SpeechPaper>
    <text x="675" y="217" className="sca-small">{state==='live'?'Delivery follows queue settings':state==='enabled'?'Companion on · Test destination still private':'Only the tester can see this reply'}</text>
  </Illustration>;
}

function NotebookArt({scene,beat,index}:{scene:StreamerScene;beat:StreamerBeat;index:number}){
  const items=beat.panels[0].items;
  const lastItems=beat.panels.at(-1)?.items??items;
  const left=items.find(row=>row[0]!=='Name')??items[0];
  const right=lastItems.find(row=>row!==left)??left;
  return <Illustration family="persona-notebook" state={index===0?'open':index===scene.beats.length-1?'reviewed':'writing'} description={beat.caption}>
    <g transform="translate(48 19)">
      <path d="M16 19q185-30 417-9 223-21 432 2l15 166q-226-18-444 8Q220 162 0 188Z" className="sca-notebook-back"/>
      <path d="M14 8q200-21 418 1 225-23 430-5l6 159q-220-14-435 13-233-30-427-4Z" className="sca-book-page"/>
      <path d="M432 9q-10 74 1 167" className="sca-fold"/>
      <path d="M31 132q181-11 365 3m63 0q162-11 364-11" className="sca-faint-rule"/>
      <BookOpen x={41} y={18} size={19} className="sca-muted"/><Label x={70} y={35}>{scene.id==='review-suggestions'?'Current answer':'Persona questionnaire'}</Label>
      <text x="42" y="67" className="sca-small">{left?.[0]}</text>
      <Lines x={43} y={94} size={23} width={343} text={left?.[1]??''}/>
      <Label x={464} y={35}>{beat.panels.at(-1)?.title??'Answer draft'}</Label>
      <text x="464" y="67" className="sca-small">{right?.[0]}</text>
      <Lines x={464} y={94} size={22} width={355} text={right?.[1]??''}/>
      {index===scene.beats.length-1?<MessageStamp x={823} y={145} done/>:<g className="sca-pencil-track">
        <path d="m470 141 16-4 56-57-11-11-57 56Z" fill="#eeb875" stroke="#6d4a31" strokeWidth="1.8"/><path d="m470 141 5-14 9 10Z" fill="#454556"/>
      </g>}
    </g>
  </Illustration>;
}

function ReadingArt({source,spoken,label,active,caption}:{source:string;spoken:string;label:string;active:boolean;caption:string}){
  return <Illustration family="reading" state={active?'spoken':'checking'} description={caption}>
    <SpeechPaper x={16} y={41} width={317} height={148}>
      <MessageCircle x={23} y={19} size={20} className="sca-blue"/><Label x={55} y={35}>Written message</Label>
      <Lines x={22} y={80} text={source} width={264} size={26}/>
    </SpeechPaper>
    <path d="M341 114h58m-8-8 8 8-8 8" className="sca-connector"/>
    <g transform="translate(410 45)">
      <rect width="172" height="136" rx="26" className="sca-reader-body"/>
      <Signal x={28} y={44} active={active}/><Volume2 x={107} y={31} size={26} className="sca-blue"/>
      <Lines x={18} y={93} width={142} size={16} text={label}/>
    </g>
    <path d="M593 114h52m-8-8 8 8-8 8" className="sca-connector"/>
    <SpeechPaper x={662} y={41} width={322} height={148}>
      <Headphones x={22} y={18} size={21} className="sca-green"/><Label x={54} y={35}>What the voice reads</Label>
      {active?<Lines x={22} y={80} text={spoken} width={273} size={24}/>:<path d="M23 75h232m-232 20h158" className="sca-placeholder"/>}
    </SpeechPaper>
  </Illustration>;
}

export function streamerContentIllustration(scene:StreamerScene,beat:StreamerBeat):ReactElement|null {
  const step=scene.beats.indexOf(beat), caption=beat.caption;
  switch(scene.id){
    case 'compare-words':return <RepairArt caption={caption} state={(['received','scanning','insert','checked'] as const)[step]}/>;
    case 'choose-language':case 'draft':return <RepairArt caption={caption} state={step<2?'received':'scanning'} title="Language & repair"
      note={step===0?'Donation language · English':step===1?'Restore missing spaces · On':'Local repair model · Ready to test'}/>;
    case 'activate':return <RepairArt caption={caption} state={step===0?'scanning':step===1?'insert':'checked'} note={step===0?'Draft changed · Check again':step===2?'Saved for future donations':undefined}/>;
    case 'history':return <RepairArt caption={caption} state={step===0?'received':step===1?'checked':'scanning'} title={step===2?'New private test':'Recent donation · Jamie'}
      note={step===0?'Original wording retained':step===2?'Try another setting on a private copy':undefined}/>;
    case 'compare-outcomes':return <FilterArt state={(['input','clean','block','allow'] as const)[step]} rule="spoiler"
      message={step===3?'Great game, everyone!':'No spoiler please'} result={step===3?'Great game, everyone!':step===2?'No display or speech':'No [filtered] please'} caption={caption}/>;
    case 'word-list':return <FilterArt state={step===2?'clean':'input'} message="No spoiler please" rule={step===0?'Filtering enabled':'spoiler · plot leak'} result="No [filtered] please" caption={caption}/>;
    case 'pattern':return <FilterArt state={step===0?'input':step===1?'block':'allow'} rule="spoile+r" message={step===2?'A spoiled ending':'A spoileeer ahead!'} result={step===2?'A spoiled ending':'Pattern matched'} caption={caption}/>;
    case 'character-rule':return <FilterArt state={step<2?'input':step===2?'clean':'allow'} rule="Block ★" message={step===3?'Great game! ♥':'Great★ game!'} result={step===3?'Great game! ♥':'Great game!'} caption={caption}/>;
    case 'opening-tag':case 'define':return <TagArt edit={scene.id==='define'} step={step} caption={caption}/>;
    case 'private-test':return <CompanionArt state={step===0?'waiting':step===1?'compose':'answered'} caption={caption}/>;
    case 'live-switch':return <CompanionArt state={step===2?'live':step===1?'enabled':'answered'} caption={caption}/>;
    case 'questionnaire':case 'personality':case 'review-suggestions':return <NotebookArt scene={scene} beat={beat} index={step}/>;
    case 'reading':return <ReadingArt source="Another game? 😂" spoken={step===1?'Another game question mark':'Another game? [laughter]'} label={['Use punctuation for pauses','Read punctuation names','Reaction sounds','Private preview'][step]} active={step>0} caption={caption}/>;
    case 'pronunciation':return <ReadingArt source="Great run, Nyx!" spoken="Great run, Nicks!" label={step===0?'Custom pronunciation':'Nyx → Nicks'} active={step===2} caption={caption}/>;
    case 'emote':return <ReadingArt source="Great game KEKW" spoken="Great game Big laugh" label={['Load the channel set','KEKW recognized','KEKW → Big laugh','Private preview'][step]} active={step===3} caption={caption}/>;
    default:return null;
  }
}
