import type {CSSProperties, ReactNode} from 'react';
import {AudioLines, Check, CirclePause, Coins, Eye, Flag, KeyRound, ListChecks, LockKeyhole, MessageSquare, Monitor, Send, ShieldCheck, SlidersHorizontal, Unplug, UserRound, Volume2, X} from 'lucide-react';
import type {StreamerScene, StreamerBeat} from '@/lib/tours/streamer-story';
import {GamePicture} from './streamer-game-picture';
import './streamer-live-illustration.css';
import './streamer-demo.css';

type Props = {scene: StreamerScene; beat: StreamerBeat};
type Point = readonly [number, number];
type Ink = 'blue' | 'green' | 'amber' | 'red' | 'gray' | 'violet';
type SvgStyle = CSSProperties & Record<`--${string}`, number | string>;
type Icon = typeof AudioLines;

function Symbol({icon: Glyph, x, y, size = 28}: {icon: Icon; x: number; y: number; size?: number}) {
  return <Glyph x={x} y={y} width={size} height={size} strokeWidth={1.65} aria-hidden="true"/>;
}

function Board({family, label, state, children}: {family: string; label: string; state?: string; children: ReactNode}) {
  return <svg className="live-process-art" data-live-illustration={family} data-delivery-state={state}
    role="img" aria-label={label} viewBox="0 0 960 264">
    <title>{label}</title>
    <rect className="lp-board" x="1" y="1" width="958" height="262" rx="19"/>
    <g className="lp-grid" aria-hidden="true">
      <path d="M36 26h9m-4.5-4.5v9m872-4.5h9m-4.5-4.5v9M36 240h9m-4.5-4.5v9m872-4.5h9m-4.5-4.5v9"/>
      <path d="M20 62h920M20 207h920" strokeDasharray="1 8"/>
    </g>
    {children}
  </svg>;
}

function Tag({x, y, text, tone = 'blue', width = 142}: {x: number; y: number; text: string; tone?: Ink; width?: number}) {
  return <g transform={`translate(${x} ${y})`} data-ink={tone}>
    <rect className="lp-tag-bg" width={width} height="26" rx="13"/>
    <circle cx="13" cy="13" r="3" fill="currentColor"/>
    <text className="lp-tag-text" x="23" y="17">{text}</text>
  </g>;
}

function Packet({from, to, text, tone = 'blue'}: {from: Point; to: Point; text: string; tone?: Ink}) {
  const style: SvgStyle = {'--packet-x': from[0], '--packet-y': from[1], '--travel-x': to[0] - from[0], '--travel-y': to[1] - from[1]};
  return <g className="lp-packet" data-ink={tone} data-packet={text} style={style}>
    <rect x="-35" y="-14" width="70" height="28" rx="8" fill="currentColor" stroke="white" strokeWidth="2"/>
    <path d="M-26-5h14v10h-14zm0 0 7 6 7-6" fill="none" stroke="#fff" strokeWidth="1.5" strokeLinejoin="round"/>
    <text className="lp-packet-label" x="6" y="4.5" textAnchor="middle">{text}</text>
  </g>;
}

function PulseWave({x, y, width, height = 34, active = true, tone = 'blue'}: {x: number; y: number; width: number; height?: number; active?: boolean; tone?: Ink}) {
  const levels=[.2,.43,.67,.32,.95,.49,.27,.82,.57,.29,.71,.42,.97,.67,.3,.52,.24,.78,.46,.19];
  return <g data-ink={tone} transform={`translate(${x} ${y})`}>
    <path d={`M0 0h${width}`} stroke="currentColor" strokeWidth="1" opacity=".42"/>
    {levels.map((level,index)=><path key={index} className={active?'lp-wave-bar':undefined}
      d={`M${(index+.5)*width/levels.length} ${-height * level / 2}v${height * level}`}
      style={{'--offset': `${index*43}deg`} as SvgStyle} stroke="currentColor" strokeWidth={Math.max(2,width/levels.length*.53)} strokeLinecap="round" opacity={active?1:.35}/>)}
  </g>;
}

// One pointer per user action. Automatic events show the queue state instead.
const demoActions: Record<string, readonly (string|null)[]> = {
  'incoming-tip':[null,null,'Open review queue','Approve alert'],
  'first-private-tip':['Try a private donation','Test donation','Open overlay preview'],
  'live-obs-test':['Set up test alert','Trigger test alert',null,'I checked this test alert in OBS'],
  'trace-test':['Open review queue',null,'Voice errors'],
  'review-alert':['Messages under review',null,'Approve alert','Reject alert'],
  'queue-delivery':['All pending alerts',null,null,'Recent queue activity'],
  'pause-delivery':['Pause upcoming alerts',null,'Resume upcoming alerts'],
  'review-policy':['Review mode',null,'Save queue settings'],
  'silent-alert':['Voice errors','Speech sandbox'],
  'prepared-scene-wait':[null,'OBS scene rules'],
  'clear-pending':['Clear pending alerts','Reject all pending alerts'],
};

function DemoAction({text,destructive}: {text:string;destructive:boolean}) {
  return <g transform="translate(36 205)">
    <g className="stream-demo-press" color={destructive?'#a13940':'var(--guide-accent, #006e61)'}>
      <rect width="360" height="45" rx="8" fill="currentColor"/>
      <text x="17" y="29" fill="white" fontSize="17" fontWeight="640">{text}</text>
      <path d="M324 23h17m-7-7 7 7-7 7" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round"/>
    </g>
    <g transform="translate(306 28)">
      <circle className="stream-demo-click" r="27" fill="none" stroke="white" strokeWidth="2"/>
      <path className="stream-demo-pointer" d="M0 0 4 32l7-8 8 13 6-4-8-13 11-2z" fill="#152636" stroke="#fff" strokeWidth="2" strokeLinejoin="round"/>
    </g>
  </g>;
}

type DeliveryState = 'arrival'|'held'|'inspect'|'queued'|'preparing'|'playing'|'delivered'|'rejected'|'paused'|'scene-hold'|'ready'|'voice-error'|'playback-error'|'unconfirmed'|'private'|'preview'|'policy'|'cleared';
const deliveryFrames: Record<string, readonly DeliveryState[]> = {
  'incoming-tip':['arrival','held','inspect','queued','preparing','playing'],
  'live-obs-test':['arrival','queued','playing','delivered'],
  'trace-test':['unconfirmed','queued','playback-error'],
  'first-private-tip':['arrival','private','preview'],
  'review-alert':['held','inspect','queued','rejected'],
  'queue-delivery':['queued','preparing','playing','delivered'],
  'pause-delivery':['playing','paused','ready'],
  'review-policy':['policy','held','held'],
  'silent-alert':['voice-error','voice-error','playback-error'],
  'prepared-scene-wait':['scene-hold','scene-hold','playing'],
  'clear-pending':['held','inspect','cleared'],
};
const states: Record<DeliveryState,{label:string;point:Point;tone:Ink}> = {
  arrival:{label:'Donation received',point:[114,161],tone:'blue'},
  held:{label:'Needs approval',point:[306,161],tone:'amber'},
  inspect:{label:'Under review',point:[340,161],tone:'amber'},
  queued:{label:'Queued for delivery',point:[458,161],tone:'blue'},
  preparing:{label:'Preparing speech',point:[571,161],tone:'violet'},
  playing:{label:'On air',point:[828,161],tone:'green'},
  delivered:{label:'Delivered',point:[839,161],tone:'green'},
  rejected:{label:'Rejected',point:[440,223],tone:'red'},
  cleared:{label:'Pending alerts rejected',point:[440,223],tone:'red'},
  paused:{label:'Upcoming alerts paused',point:[664,161],tone:'amber'},
  'scene-hold':{label:'Waiting for OBS',point:[664,161],tone:'amber'},
  ready:{label:'Delivery resumed',point:[828,161],tone:'green'},
  'voice-error':{label:'Speech unavailable',point:[568,161],tone:'red'},
  'playback-error':{label:'Check OBS playback',point:[814,161],tone:'amber'},
  unconfirmed:{label:'Submission unconfirmed',point:[202,161],tone:'amber'},
  private:{label:'Private analysis',point:[418,161],tone:'violet'},
  preview:{label:'Local preview',point:[824,161],tone:'violet'},
  policy:{label:'Review policy',point:[300,161],tone:'blue'},
};

function Delivery({id, frame}: {id:string;frame:number}) {
  const sequence=deliveryFrames[id], state=sequence[frame], current=states[state];
  const isPrivate=id==='first-private-tip', test=isPrivate||id==='live-obs-test'||id==='trace-test';
  const robin=id==='review-policy'||state==='rejected'||state==='cleared'||id==='silent-alert'&&frame===2||id==='pause-delivery'&&frame>0;
  const name=robin?'Robin':'Casey', amount=test?'TEST':robin?'£5':'£10';
  const prior=frame?states[sequence[frame-1]].point:[35,161] as Point;
  const from=state==='rejected'||state==='cleared'?[343,161] as Point:id==='pause-delivery'&&frame===1?[452,161] as Point:prior;
  const held=['held','inspect','policy','unconfirmed'].includes(state), stopped=state==='rejected'||state==='cleared';
  const wait=state==='paused'||state==='scene-hold';
  const air=['playing','ready','delivered','preview','playback-error','voice-error'].includes(state);
  const keepsCurrent=id==='clear-pending';
  const message=isPrivate?'Nice save!':test?'Checking the microphone.':id==='review-alert'?'Great final round!':'Great stream!';
  const action=demoActions[id]?.[frame];
  const breakScene=state==='scene-hold';
  const audible=keepsCurrent||state==='playing'||state==='ready';
  const visible=keepsCurrent||air&&state!=='delivered';
  const caption=keepsCurrent?'Active alert continues':isPrivate?(visible?'On this computer':'Local only'):
    state==='voice-error'?'Visual alert only':state==='playback-error'?'Check audio mixer':
    state==='delivered'?'Finished':audible?'Playing alert':'No alert on screen';
  const detail=stopped?'Kept off stream':keepsCurrent?'2 pending alerts':id==='review-policy'?(frame?'Human decision needed':'Local AI review, with human fallback'):
    state==='inspect'?'Human review requested':state==='paused'?'Casey finished · Robin waits':
    breakScene?'Break scene · Audio ready':state==='playback-error'?'Speech ready · Check source and volume':
    id==='queue-delivery'&&state==='playing'?'Next alert waits for cooldown':current.label;
  const heading=isPrivate?(frame?'Speech sandbox':'Dashboard'):id==='review-policy'?'Queue settings':
    id==='review-alert'?'Review queue':keepsCurrent?'Pending alerts':id==='silent-alert'?'Voice errors':
    id==='live-obs-test'?'Test alert':state==='arrival'?'Latest donations':'Alert queue';
  const label=heading+'. '+name+' · '+amount+'. '+detail+'. '+(action?action+'. ':'')+caption;
  const destination=stopped?320:current.point[0];
  const transfer=visible||state==='delivered';
  const icon=stopped?X:wait?CirclePause:transfer?Volume2:held?ShieldCheck:MessageSquare;
  return <svg className="live-process-art stream-demo-desk" data-live-illustration="delivery"
    data-delivery-state={state} role="img" aria-label={label} viewBox="0 0 960 360">
    <title>{label}</title>
    <rect x="16" y="14" width="400" height="258" rx="13" fill="white" stroke="#bbcfce" strokeWidth="1.5"/>
    <text x="36" y="53" className="lp-title">{heading}</text>
    <path d="M16 70H416" stroke="#d6e3e2"/>
    <g className={state==='arrival'?'stream-demo-arrival':undefined}>
      <circle cx="61" cy="116" r="25" fill="var(--guide-wash, #d2f7eb)"/>
      <Symbol icon={UserRound} x={47} y={102} size={28}/>
      <text x="100" y="109" fontSize="20" fontWeight="720" fill="currentColor">{name}</text>
      <text x="394" y="109" fontSize="19" textAnchor="end" fontWeight="720" fill="currentColor">{amount}</text>
      <text x="100" y="137" fontSize="17" fill="#415963">{message}</text>
    </g>
    <g data-ink={current.tone}>
      <circle cx="44" cy="173" r="5" fill="currentColor"/>
      <text x="61" y="179" fill="currentColor" fontSize="16" fontWeight="630">{detail}</text>
    </g>
    {action?<DemoAction text={action} destructive={action.startsWith('Reject')}/>:
      state==='preparing'||audible?<PulseWave x={40} y={226} width={350} height={42} tone="green"/>:
      <g transform="translate(36 202)">
        <rect width="360" height="48" rx="7" fill="#eff4f3"/>
        <Symbol icon={held||wait?CirclePause:stopped?X:ListChecks} x={12} y={12} size={24}/>
        <text x="48" y="30" fill="currentColor" fontSize="16">{stopped?current.label:held?'Waiting for a decision':wait?'Delivery paused':state==='queued'?'Approved · Waiting for playback':'Check delivery status'}</text>
      </g>}
    <g data-ink={stopped?'red':transfer?'green':wait||held?'amber':'gray'}>
      <path className={transfer?'stream-demo-wire':undefined} d="M416 139H526" stroke="currentColor" strokeWidth="2.5" strokeDasharray="5 5"/>
      <circle cx="471" cy="139" r="24" className="lp-tint-shape"/>
      <Symbol icon={icon} x={458} y={126} size={26}/>
    </g>
    <rect x="526" y="14" width="418" height="258" rx="13" fill="var(--guide-ink, #162839)"/>
    <g color="#fff"><Symbol icon={isPrivate?Eye:Monitor} x={543} y={26} size={20}/></g>
    <text x="574" y="42" fill="#fff" fontSize="16" fontWeight="620">{isPrivate?'Private preview':'OBS preview'}</text>
    <text x="925" y="42" fill="#cce2e0" textAnchor="end" fontSize="14">{isPrivate?'Local only':breakScene?'Break':'Gameplay'}</text>
    <svg aria-hidden="true" x="535" y="59" width="400" height="160" viewBox="0 0 400 160" overflow="hidden">
      <GamePicture className="stream-demo-scene"/>
      {breakScene&&<g>
        <rect width="400" height="160" fill="#102d37" opacity=".78"/>
        <text x="200" y="88" textAnchor="middle" fill="white" fontSize="26" fontWeight="680">Back soon</text>
      </g>}
      {visible&&<g className={keepsCurrent?'':'stream-demo-alert'}>
        <rect x="42" y="12" width="316" height="66" fill="#fff" rx="8"/>
        <circle cx="75" cy="45" r="19" fill="var(--guide-wash, #d2f7eb)"/>
        <Symbol icon={Coins} x={64} y={34} size={22}/>
        <text x="105" y="39" fill="currentColor" fontSize="17" fontWeight="720">{keepsCurrent?'Jules · £3':name+' · '+amount}</text>
        <text x="105" y="61" fill="#405561" fontSize="15">{keepsCurrent?'Good luck with the final!':message}</text>
      </g>}
    </svg>
    <text x="546" y="251" fill="white" fontWeight="600" fontSize="15">{caption}</text>
    <g className="stream-demo-sound" data-active={audible}>
      <PulseWave x={775} y={246} width={140} height={30} active={audible} tone={audible?'green':'gray'}/>
    </g>
    <path d="M50 309H886" fill="none" stroke="#cddad8" strokeWidth="4" strokeLinecap="round"/>
    <path className="stream-demo-route" d="M50 309h836" fill="none" stroke="currentColor" strokeWidth="3"
      style={{'--route-start':from[0]-50,'--route-distance':destination-from[0]} as SvgStyle}/>
    {[114,320,571,828].map(x=><circle key={x} cx={x} cy={309} r="6" fill={destination>=x?'var(--guide-accent, #006e61)':'#91a7ab'} stroke="white" strokeWidth="2"/>)}
    <Packet from={[from[0],309]} to={[destination,309]} text={amount} tone={current.tone}/>
    <g className="lp-station-captions"><text x="114" y="348">{isPrivate?'Sample donation':'Incoming tip'}</text>
      <text x="320" y="348">{isPrivate?'Speech sandbox':'Review queue'}</text>
      <text x="571" y="348">{isPrivate?'Text analysis':'Voice engine'}</text>
      <text x="828" y="348">{isPrivate?'Private preview':'OBS Browser Source'}</text>
    </g>
  </svg>;
}

const timingScenes=new Set(['queue-timing','rule-timing','prepare-next','intro-sound','voice-styles','queue-recordings']);
type Clip = {track:number;start:number;end:number;name:string;tone:Ink;wave?:boolean};

function Timing({id,frame}: {id:string;frame:number}) {
  const introOnly=id==='intro-sound',intro=introOnly||id==='rule-timing', ahead=id==='prepare-next', archive=id==='queue-recordings', styles=id==='voice-styles';
  const scale=(second:number)=>190+second*(introOnly?132:55);
  const timed=id==='queue-timing'||id==='rule-timing'||id==='intro-sound';
  const duration=id==='rule-timing'?8:introOnly?3.5:7;
  const gap=id==='rule-timing'?2:3;
  const labels=styles?['Source words','Everyday take','Excited take']:archive?['Recording','Playback','Cleanup']:ahead?['On air','Up next','Captions']:introOnly?['Alert sound','Spoken audio','On stream']:['Alert visible',intro?'Intro + speech':'Spoken audio','Next alert'];
  const title=styles?'One voice, two performances':archive?'Listen and keep a recording':ahead?'Prepare the next voice':intro?'Intro, speech and time on screen':'Alert playback timeline';
  const clips:Clip[]=styles?[
    {track:0,start:0,end:9,name:'We won the round!',tone:'gray'},
    {track:1,start:0,end:6,name:'Everyday',tone:'blue',wave:true},
    {track:2,start:0,end:7,name:'Excited',tone:'violet',wave:true},
  ]:archive?[
    {track:0,start:0,end:10,name:'Casey · Delivered alert',tone:'blue'},
    {track:1,start:0,end:7,name:'Recorded audio',tone:'violet',wave:true},
    {track:2,start:0,end:10,name:frame>0?'Kept · protected from cleanup':'Available recording',tone:frame>0?'green':'gray'},
  ]:ahead?[
    {track:0,start:0,end:7,name:'Casey · playing',tone:'green',wave:true},
    {track:1,start:2,end:6,name:'Prepare Robin',tone:'violet',wave:true},
    {track:1,start:6,end:8,name:'Ready',tone:'amber'},
    {track:1,start:8,end:12,name:'Robin · plays next',tone:'blue'},
    {track:2,start:8,end:12,name:frame===2?'Timed words':'Robin’s captions',tone:'gray'},
  ]:introOnly?[
    {track:0,start:0,end:2,name:'Chime · 2 s',tone:'amber',wave:true},
    {track:1,start:2,end:duration,name:'Good luck!',tone:'violet',wave:true},
    {track:2,start:0,end:2,name:'Intro plays once',tone:'blue'},
    {track:2,start:2,end:duration,name:'Alex speaks',tone:'green'},
  ]:[
    {track:0,start:0,end:frame===0&&!intro?5:duration,name:frame===0&&!intro?'Saved minimum · 5 s':id==='queue-timing'?'Stays for speech · 7 s':'Alert visible',tone:'blue'},
    ...(intro?[{track:1,start:0,end:2,name:'Chime',tone:'amber' as Ink}]:[]),
    {track:1,start:intro?2:0,end:duration,name:intro?'Voice after intro':'Speech · 7 s',tone:'violet',wave:true},
    {track:2,start:duration,end:duration+gap,name:`Gap · ${gap} s`,tone:'amber'},
    {track:2,start:duration+gap,end:12,name:'Next alert',tone:'green'},
  ];
  const sections=introOnly?[0,1,2,duration]:ahead?[0,2,7,10]:styles||archive?[0,1,7,10]:[0,intro?2:5,duration,duration+gap+1];
  const start=sections[frame]??0,end=sections[frame+1]??12;
  const headline=styles?['Recorded styles','Private audition','Manage recordings']:archive?['Find the alert','Keep recording','Retention policy']:ahead?['Prepare ahead','Parallel preparation','Live caption timing']:['Configure timing','Check the audio','Delivery sequence'];
  return <Board family="playback-timeline" state={id} label={title+'. '+headline[frame]+'. '+labels.join(', ')+'.'}>
    <text className="lp-title" x="55" y="38">{title}</text>
    <Tag x={700} y={20} width={203} text={headline[frame]} tone={frame===0?'blue':frame===1?'violet':'green'}/>
    {labels.map((label,i)=><g key={label}>
      <rect x="42" y={76+i*46} width="875" height="40" rx="8" fill={i%2===0?'#eef4fa':'#f6f8fc'}/>
      <text className="lp-track-name" x="56" y={101+i*46}>{label}</text>
    </g>)}
    {(introOnly?[0,1,2,3,4,5]:[0,2,4,6,8,10,12]).map(second=><g key={second}>
      <path d={`M${scale(second)} 69v147`} stroke="#9bafc1" strokeDasharray="2 5"/>
      {timed&&<text className="lp-tick" x={scale(second)} y="233">{second} s</text>}
    </g>)}
    {clips.map(clip=>{
      const x=scale(clip.start),width=scale(clip.end)-x-3,y=79+clip.track*46;
      return <g key={clip.track+'-'+clip.start} data-ink={clip.tone}>
        <rect className="lp-clip-bg" x={x} y={y} width={width} height="33" rx="6"/>
        {clip.wave&&width>195&&<PulseWave x={x+width-90} y={y+16} width={75} height={23} tone={clip.tone}/>}
        <text className="lp-clip-label" x={x+10} y={y+21}>{clip.name}</text>
      </g>;
    })}
    <g className="lp-playhead" data-playhead="clock" style={{'--head-x':scale(start),'--head-travel':scale(end)-scale(start)} as SvgStyle}>
      <path d="M-5 63h10v6l-5 5-5-5z" fill="#182f4a"/><path d="M0 73v142" stroke="#182f4a" strokeWidth="2"/>
    </g>
    {!timed&&<text x="190" y="235" className="lp-footnote">{styles?'Illustrated performances':archive?'Example recording':'Approved alerts keep their place in the queue'}</text>}
  </Board>;
}

const widgetScenes=new Set(['goal-setup','goal-source','goal-pause','latest-supporter','currency-widget','contribution-totals','donation-history']);
function Widgets({id,frame}: {id:string;frame:number}) {
  const goal=id.startsWith('goal-'), supporter=id==='latest-supporter', history=id==='donation-history', ledger=id==='contribution-totals';
  const name=goal?'Studio microphone':supporter?'Latest supporter':history?'Latest donations':ledger?'Recent contributions':'Contribution total';
  const current=goal?(id==='goal-source'&&frame===2||id==='goal-pause'?25:id==='goal-setup'&&frame<3?0:10):frame===2?25:20;
  const previous=id==='goal-source'&&frame===2?10:id==='goal-setup'&&frame===3?0:id==='currency-widget'&&frame===2?20:current;
  const paused=id==='goal-pause'&&frame<2;
  const isPublic=id==='goal-source'||id==='currency-widget'||supporter;
  const amount=id==='goal-pause'?'£5':goal||supporter?'£10':'€5';
  const before=goal?'Previously counted':supporter?'Previously on air':'Retained EUR tips';
  const result=supporter?frame<2?'Robin · £5':'Casey · £10':goal?`£${current} of £100`:`€${current}`;
  const track:SvgStyle={'--from-level':previous/100,'--to-level':current/100};
  const counterStep=goal?frame===3||id==='goal-source'&&frame===2:frame===2;
  const copying=isPublic&&frame===1, incoming=counterStep||id==='goal-pause'&&frame===1;
  if(history||ledger)return <Board family="history-ledger" state={id} label={name}>
    <text className="lp-title" x="55" y="38">{name}</text>
    <Tag x={703} y={20} width={200} text={ledger?(frame===1?'Show test alerts · On':'Real contributions'):(frame?'Expanded history':'Latest five')}/>
    {ledger?<>{[['GBP','£30','£10'],['EUR','€20','€5']].map(([currency,total,today],i)=><g key={currency} transform={`translate(${85+i*415} 85)`}>
      <rect className="lp-paper-front" width="370" height="117" rx="14"/><Symbol icon={Coins} x={20} y={20}/>
      <text className="lp-subtitle" x="65" y="37">{currency}</text><text className="lp-large" x="24" y="85">{total}</text>
      <text className="lp-body-small" x="246" y="80">Today · {today}</text>
    </g>)}{frame===1&&<Tag x={90} y={209} width={202} text="Test alerts included" tone="amber"/>}</>:
    <g>{(frame===0?[['Casey','Great stream!','£10'],['Robin','Good luck!','£5']]:[['Robin','Good luck!','£5'],['Jules','Good luck with the final!','£3']]).map(([sender,message,value],i)=><g key={sender} transform={`translate(90 ${76+i*65})`}>
      <rect className="lp-paper-front" width="780" height="57" rx="8"/>
      <circle cx="29" cy="28" r="17" fill="#dfebf7"/><Symbol icon={UserRound} x={18} y={17} size={22}/>
      <text x="62" y="35" className="lp-subtitle">{sender}</text><text x="237" y="35" className="lp-body">{message}</text>
      <text x="742" y="35" textAnchor="end" className="lp-number">{value}</text></g>)}</g>}
  </Board>;
  return <Board family="donation-widget" state={paused?'paused':goal?'goal':supporter?'latest-supporter':'total'} label={`${name}. ${result}. ${paused?'Paused.':''}`}>
    <text className="lp-title" x="55" y="38">{name}</text>
    <Tag x={705} y={20} width={198} text={paused?'Goal paused':isPublic?'OBS Browser Source':frame<2?'Goal draft':'Dashboard goal'} tone={paused?'amber':'blue'}/>
    <g transform="translate(63 77)">
      <rect className="lp-paper" x="7" y="6" width="219" height="109" rx="10"/>
      <rect className="lp-paper-front" width="219" height="109" rx="10"/>
      <Symbol icon={goal?Flag:Coins} x={17} y={14} size={24}/>
      <text x="55" y="31" className="lp-subtitle">{incoming?'Contribution':copying?'Browser source URL':goal?'Goal details':'Widget settings'}</text>
      <text x="20" y="64" className="lp-number">{incoming?(id==='goal-pause'?'Robin · £5':goal||supporter?'Casey · £10':'Jules · €5'):copying?(goal?'Copy goal URL':'Copy URL'):goal?'GBP · £100 target':supporter?'Latest supporter':'Currency · EUR'}</text>
      <text x="20" y="89" className="lp-body-small">{copying?'Paste in OBS':goal?(paused?'Counting is paused':'Real contributions only'):supporter?(incoming?'Released to the stream':'Current · Robin'):'Retained contributions'}</text>
    </g>
    <path className="lp-rail" d="M289 145h222"/><path className="lp-rail-inner" d="M289 145h222"/>
    <text x="399" y="108" textAnchor="middle" className="lp-body-small">{paused?'Counting paused':supporter?'After it goes on air':goal?'Matching currency':'EUR contributions'}</text>
    {(copying||incoming)&&<Packet from={[304,145]} to={[paused?392:500,145]} text={copying?'URL':amount} tone={copying?'blue':paused?'amber':'green'}/>}
    {paused&&<g data-ink="amber"><Symbol icon={CirclePause} x={427} y={128} size={34}/></g>}
    <g transform="translate(525 64)">
      <rect className={isPublic?'lp-monitor-border':'lp-paper-front'} width="354" height="150" rx="14"/>
      {isPublic&&<><rect x="7" y="7" width="340" height="136" rx="8" fill="#263e55"/><path d="M10 108 51 69 100 106 168 36 221 96 274 55 344 102v36H10Z" fill="#395d69"/><path d="M157 151h40v8h-40m-28 2h96" stroke="#576d81" strokeWidth="3"/></>}
      <rect x="15" y={isPublic?53:14} width="324" height={isPublic?80:119} rx="8" fill="#fff"/>
      <text x="31" y={isPublic?77:42} className="lp-subtitle">{name}</text>
      <text x="31" y={isPublic?109:86} className="lp-large">{result}</text>
      {goal&&<g style={track}><rect x="31" y={isPublic?117:104} width="278" height="8" rx="4" fill="#dce6ee"/>
        <rect className="lp-goal-progress" x="31" y={isPublic?117:104} width="278" height="8" rx="4" fill="#117f66"/></g>}
    </g>
    <text className="lp-footnote" x="63" y="237">{before} · {supporter?'Robin':goal?`£${previous}`:`€${previous}`}</text>
  </Board>;
}

const routingScenes=new Set(['default-reader','visual-only','threshold-routing','rule-priority','recover-reader']);
function Routing({id,frame}: {id:string;frame:number}) {
  const priority=id==='rule-priority', threshold=id==='threshold-routing', visual=id==='visual-only', repair=id==='recover-reader';
  const title=priority?'Resolve overlapping rules':threshold?'Route a donation amount':repair?'Restore a missing reader':'Select the default delivery';
  const lower=visual||priority;
  const both=threshold&&frame===2;
  const first=priority?(frame===2?'First matching rule':'Minimum 10'):(visual?'Spoken alert':'Default reader');
  const second=priority?(frame===2?'Later matching rule':'Minimum 25'):(threshold?'Minimum 10':'Visual alert');
  const topText=priority?(frame===2?'Chosen first':'Subscriber tier'):repair&&frame===0?'Unavailable voice':'Alex';
  const bottomText=priority?(frame===2?'Same minimum':'!cheer command'):threshold?'Jamie':'Overlay only';
  const activeTop=both||priority&&frame===2||!lower&&!repair||repair&&frame>0;
  const activeBottom=both||visual||priority&&frame===1;
  const origin:Point=[115,147], junction:Point=[410,147], top:Point=[638,96], bottom:Point=[638,196];
  const unresolved=repair&&frame===0||frame===0&&(priority||threshold);
  return <Board family="voice-routing" state={priority?'priority':threshold?'minimum':visual?'visual-only':repair?'recovery':'default'} label={title+'. '+first+' · '+topText+'. '+second+' · '+bottomText+'.'}>
    <text className="lp-title" x="55" y="38">{title}</text>
    <Tag x={686} y={20} width={219} text={priority?'Highest minimum wins':threshold?'Minimum is inclusive':visual?'Visual alerts only':repair?'Voice availability':'Voice Rules'} tone={repair&&frame===0?'red':'blue'}/>
    <path className="lp-rail" d="M115 147H410l217-52h87M410 147l217 49h87"/>
    <path className="lp-rail-inner" d="M115 147H410l217-52h87M410 147l217 49h87"/>
    <g transform="translate(54 88)">
      <rect className="lp-paper-front" width="176" height="103" rx="12"/>
      <Symbol icon={Coins} x={14} y={13} size={22}/><text x="45" y="30" className="lp-subtitle">Donation</text>
      <text x="16" y="63" className="lp-number">{priority?'Casey · £25':both?'£9 and £10':visual||repair?'Robin · £5':'Robin · £9'}</text>
      <text x="16" y="87" className="lp-body-small">{priority?'Subscriber · !cheer':'Incoming alert'}</text>
    </g>
    <g transform="translate(410 147)" data-ink={unresolved&&repair?'red':'blue'}>
      <path className="lp-tint-shape" d="m0-36 43 36-43 36-43-36z"/>
      <Symbol icon={SlidersHorizontal} x={-13} y={-13} size={26}/>
    </g>
    <text x="410" y="208" textAnchor="middle" className="lp-body-small">{priority?'Match conditions':threshold?'Amount ≥ 10?':'Saved default'}</text>
    {[[first,topText,activeTop],[second,bottomText,activeBottom]].map(([heading,value,active],i)=><g key={i} transform={`translate(690 ${i?159:63})`} data-ink={active?(i?'violet':'green'):repair&&!i&&frame===0?'red':'gray'}>
      <rect className="lp-result-box" width="219" height="75" rx="10"/>
      <circle cx="32" cy="38" r="21" className="lp-icon-field"/>
      <Symbol icon={repair&&frame===0&&!i?Unplug:!i||priority||threshold?UserRound:Monitor} x={20} y={26} size={24}/>
      <text x="63" y="29" className="lp-body-small">{String(heading)}</text>
      <text x="63" y="53" className="lp-subtitle">{String(value)}</text>
      {active&&<Symbol icon={Check} x={192} y={10} size={15}/>}
    </g>)}
    {unresolved?<Packet from={[248,147]} to={junction} text={priority?'£25':threshold?'£9':'£5'} tone={repair?'red':'blue'}/>:
      <>{activeTop&&<Packet from={junction} to={top} text={priority?'£25':both?'£9':repair?'£5':'£9'} tone="green"/>}
        {activeBottom&&<Packet from={junction} to={bottom} text={priority?'£25':both?'£10':'£5'} tone="violet"/>}</>}
    <text x={origin[0]} y="232" className="lp-footnote">{priority&&frame===2?'At equal minimums, order decides.':threshold?'Amounts use the donated currency.':repair?'Choose an available voice or a visual alert.':'Unmatched donations follow the saved default.'}</text>
  </Board>;
}

const connectionScenes=new Set(['elements-auth','labs-auth','streamelements-state','streamlabs-state','unconfirmed-connection','provider-counters']);
function Connection({id,frame}: {id:string;frame:number}) {
  const counters=id==='provider-counters', uncertain=id==='unconfirmed-connection';
  const login=id.endsWith('-auth'), elements=id.startsWith('elements')||id.startsWith('streamelements');
  const provider=elements?'StreamElements':id.startsWith('labs')||id.startsWith('streamlabs')?'Streamlabs':'Donation provider';
  const ready=login?frame===3:uncertain?frame===1:counters||frame===2;
  const disconnected=login&&frame===0||uncertain&&frame===2;
  const authenticating=login&&frame===2;
  const status=disconnected?'Disconnected':ready?'Ready':authenticating?'Connecting':uncertain?'Unconfirmed':login?'Enter details':'Recovering';
  const tokenStage=login&&frame<3, credential=elements?'Channel ID + JWT':'Socket API token';
  return <Board family="provider-connection" state={status.toLowerCase()} label={`${provider}. ${status}. ${counters?'Accepted events, filtered events, and duplicates are counted separately.':''}`}>
    <text className="lp-title" x="55" y="38">{counters?'Trace a provider event':uncertain?'Check the connection request':provider+' connection'}</text>
    <Tag x={727} y={20} width={176} text={status} tone={ready?'green':disconnected?'gray':'amber'}/>
    <path className="lp-rail" d="M195 137h220m103 0h237"/><path className="lp-rail-inner" d="M195 137h220m103 0h237"/>
    <g transform="translate(59 78)">
      <rect className="lp-paper-front" width="193" height="109" rx="12"/>
      <rect x="17" y="16" width="38" height="36" rx="8" fill="#2a4f79"/>
      <text className="lp-provider-symbol" x="36" y="39" textAnchor="middle">{elements?'SE':provider==='Streamlabs'?'SL':'TIP'}</text>
      <text x="16" y="78" className="lp-subtitle">{provider}</text><text x="16" y="96" className="lp-body-small">{tokenStage?credential:counters?'Incoming event':'Donation account'}</text>
    </g>
    <g transform="translate(467 131)" data-ink={ready?'green':authenticating?'blue':'amber'}>
      <circle className="lp-hub-ring" r="50"/><circle className="lp-tint-shape" r="40"/>
      <Symbol icon={disconnected?Unplug:ready?ShieldCheck:tokenStage?KeyRound:LockKeyhole} x={-18} y={-18} size={36}/>
    </g>
    <text x="467" y="209" textAnchor="middle" className="lp-subtitle">Mymio Heart</text>
    <text x="467" y="230" textAnchor="middle" className="lp-body-small">{tokenStage?'Local credentials':counters?'Saved alert rules':'Delivery status'}</text>
    <g transform="translate(712 80)">
      <rect className="lp-paper-front" width="194" height="116" rx="12"/>
      <Symbol icon={counters?ListChecks:Send} x={15} y={14} size={22}/>
      <text x="48" y="31" className="lp-subtitle">{counters?'Events':'Alert delivery'}</text>
      {counters?<><text x="17" y="61" className="lp-body">Accepted · {frame===0?4:5}</text><text x="17" y="84" className="lp-body-small">Blocked · 1</text><text x="17" y="103" className="lp-body-small">Duplicates · {frame===2?1:0}</text></>:
        <><circle cx="22" cy="63" r="5" fill={ready?'#178066':'#bf8b40'}/><text x="37" y="68" className="lp-body">{ready?'Ready':'Waiting'}</text>
          <text x="17" y="94" className="lp-body-small">{ready?'Can accept new tips':'No test sent'}</text></>}
    </g>
    {!disconnected&&<Packet from={tokenStage?[287,137]:[529,137]} to={tokenStage?[404,137]:ready?[672,137]:[597,137]}
      text={tokenStage?'KEY':counters?(frame===2?'COPY':'TIP'):ready?'OK':'WAIT'} tone={tokenStage?'violet':ready?'green':'amber'}/>}
    <text x="57" y="235" className="lp-footnote">{login?'Credentials stay in local memory.':uncertain?'Check status before reconnecting.':counters?'A duplicate does not enter the queue twice.':'Authentication and delivery have separate states.'}</text>
  </Board>;
}

function Checklist({id,frame}: {id:string;frame:number}) {
  const resume=id==='resume-setup', checked=resume?(frame===2?5:3):[0,2,4,5][frame];
  const stations:[string,Icon][]=[['Alert voice',Volume2],['Message rules',ShieldCheck],['OBS source',Monitor],['Off-air test',Eye],['Connect tips',Coins]];
  const endX=92+Math.min(checked,4)*190, startX=resume?endX:92+Math.min([0,0,2,4][frame],4)*190;
  return <Board family="setup-checklist" state={resume?'resume':'setup'} label={`Stream setup checklist. ${checked} of five ready.`}>
    <text className="lp-title" x="55" y="38">{resume?'Resume stream setup':'Set up a stream'}</text>
    <Tag x={718} y={20} width={185} text={`${checked} of 5 ready`} tone={checked===5?'green':'blue'}/>
    <path className="lp-rail" d="M92 138h760"/><path className="lp-rail-inner" d="M92 138h760"/>
    {stations.map(([label,icon],index)=><g key={label} transform={`translate(${92+index*190} 138)`} data-ink={index<checked?'green':index===checked?'blue':'gray'}>
      <circle className="lp-tint-shape" r="37"/><Symbol icon={icon} x={-16} y={-16} size={32}/>
      {index<checked&&<g transform="translate(26 -26)"><circle fill="#168268" r="12"/><g color="#fff"><Symbol icon={Check} x={-8} y={-8} size={16}/></g></g>}
      <text className="lp-station-caption" x="0" y="63" textAnchor="middle">{label}</text>
      <text className="lp-footnote" x="0" y="83" textAnchor="middle">{index<checked?'Checked':index===checked?'Next':'Upcoming'}</text></g>)}
    <g className="lp-checkpoint" style={{'--head-x':startX,'--head-travel':endX-startX} as SvgStyle}><path d="m-6 77 6 8 6-8z" fill="#355a9b"/></g>
  </Board>;
}

export function hasLiveWorkflowIllustration(sceneId: string): boolean {
  return Object.hasOwn(deliveryFrames,sceneId)||timingScenes.has(sceneId)||widgetScenes.has(sceneId)||routingScenes.has(sceneId)
    ||connectionScenes.has(sceneId)||sceneId==='setup-checklist'||sceneId==='resume-setup';
}

export function LiveWorkflowIllustration({scene,beat}: Props) {
  const id=scene.id, frame=scene.beats.indexOf(beat);
  if (frame<0)return null;
  if (Object.hasOwn(deliveryFrames,id)&&deliveryFrames[id][frame])return <Delivery id={id} frame={frame}/>;
  if (timingScenes.has(id))return <Timing id={id} frame={frame}/>;
  if (widgetScenes.has(id))return <Widgets id={id} frame={frame}/>;
  if (routingScenes.has(id))return <Routing id={id} frame={frame}/>;
  if (connectionScenes.has(id))return <Connection id={id} frame={frame}/>;
  if (id==='setup-checklist'||id==='resume-setup')return <Checklist id={id} frame={frame}/>;
  return null;
}
