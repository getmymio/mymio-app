import {Head,Journey,Press,Reels,Sheet,Text,Tick,Voice,Wave,ink,muted,paper,rule,sea,signal,wash,type Phase} from './studio-guide-illustrations';

export type VideoScene='cut'|'suggest'|'sequence'|'formats'|'buffer'|'sources'|'match'|'ingest'|'scan'|'review'|'frame'|'decide'|'publish';

function TimeStrip({trim=false}:{trim?:boolean}){
  return <Sheet x={22} y={237} w={886} h={130} fill={ink}>
    {['00:08','00:12','00:16','00:20','00:24','00:28','00:32'].map((s,i)=>
      <Text key={s} x={20+i*132} y={25} color={paper} size={15}>{s}</Text>)}
    <Reels x={24} y={34}/>
    {trim&&<>
      <rect x="24" y="34" width="132" height="84" fill={ink} opacity=".64"/>
      <rect x="684" y="34" width="177" height="84" fill={ink} opacity=".64"/>
      <g className="sga-range"><rect x="156" y="34" width="528" height="84" stroke={signal} strokeWidth="4" fill="none"/>
        {[156,684].map(x=><g key={x}><rect x={x-7} y="56" width="14" height="36" rx="3" fill={signal}/>
          <path d={'M'+x+' 66v16'} stroke={ink} strokeWidth="2"/></g>)}
      </g>
    </>}
    <Head x={trim?156:30} y={31} w={trim?528:820} h={89}/>
  </Sheet>;
}

function Frame({short,phase}:{short:boolean;phase:Phase}){
  const done=phase==='result';
  return <>
    <Text x={32} y={44} weight={700} size={22}>{short?'Layout · camera and stream':'Landscape · 16:9'}</Text>
    <Journey x={32} y={65} w={503} h={265}/>
    {short&&<g><rect x="393" y="75" width="130" height="98" fill={ink} rx="5"/><Voice x={458} y={124} r={39}/>
      <rect x="391" y="73" width="134" height="102" stroke={signal} fill="none" strokeWidth="3" rx="4"/></g>}
    <g className="sga-crop">
      <path d="M32 65h170v265H32zm319 0h184v265H351z" fill={ink} opacity=".42"/>
      <rect x="202" y="65" width="149" height="265" stroke="white" fill="none" strokeWidth="2" strokeDasharray="8 5"/>
      <path d="M201 82V65h18m113 0h19v18M202 312v18h18m112 0h19v-18" stroke={signal} strokeWidth="5" fill="none"/>
    </g>
    <path d="M561 199h65l-9-9m9 9-9 9" stroke={sea} strokeWidth="3" fill="none"/>
    <circle cx="588" cy="199" r="6" fill={signal} className="sga-transfer"/>
    <g transform="translate(657 19)">
      <rect width="196" height="342" rx="13" fill={ink}/>
      {short&&<Voice x={98} y={58} r={40}/>}
      <Journey x={6} y={short?110:8} w={184} h={short?224:326}/>
      {short&&<g className="sga-after"><rect x="13" y="245" width="170" height="34" rx="6" fill={ink}/>
        <Text x={98} y={268} center color="white" size={16}>Just in time!</Text></g>}
    </g>
    <Text x={32} y={357} size={17} color={sea} weight={650}>{short?'Regions · keep the camera clear of captions':done?'Landscape and vertical exports':'Preview the 9:16 crop before exporting'}</Text>
  </>;
}

function Score({phase}:{phase:Phase}){
  const done=phase==='result';
  return <>
    <Text x={30} y={44} size={23} weight={700}>Recording + Twitch</Text>
    <Text x={30} y={77} color={muted}>Three bursts of chat activity</Text>
    <g transform="translate(32 93)">
      <rect width="496" height="166" rx="10" fill={ink}/>
      {[72,232,401].map((x,i)=><rect key={x} x={x} y="10" width="65" height="146" rx="4" fill={i===1?signal:wash} opacity=".15"/>)}
      <path d="M15 104h466" stroke={rule} opacity=".4"/>
      {Array.from({length:77},(_,i)=>{
        const peak=(p:number)=>Math.exp(-.5*((i-p)/2.5)**2);
        const h=3+Math.round((39*peak(15)+84*peak(40)+55*peak(69)+11)*(.73+.25*Math.sin(i*7)));
        return <path key={i} d={'M'+(20+6*i)+' 100v-'+h} stroke={h>48?signal:wash} strokeWidth="4"/>;
      })}
      <Wave x={15} y={132} w={470} h={47} color={wash}/>
      <Head x={14} y={6} w={464} h={154}/>
    </g>
    <Text x={32} y={294} color={muted}>15–45 seconds</Text>
    <Text x={289} y={294} color={muted}>Minimum score · 65</Text>
    <Press x={32} y={312} w={202} phase={phase}>{done?'2 clips found':'Find clips'}</Press>
    <Sheet x={564} y={20} w={346} h={340}>
      <Text x={20} y={36} size={21} weight={700}>Review by score</Text>
      {['Just in time!','Chat spots the train','Quiet platform'].map((t,i)=><g key={t} transform={'translate(16 '+(59+i*89)+')'}>
        <rect width="314" height="75" rx="8" fill={i===2?paper:wash}/>
        <Text x={20} y={46} weight={750} size={25} color={i===2?muted:sea}>{[94,77,42][i]}</Text>
        <Text x={75} y={30} weight={650}>{t}</Text>
        <Text x={75} y={56} size={16} color={muted}>{['12:44 · 22 sec','06:18 · 19 sec','Below minimum'][i]}</Text>
        <g className="sga-scan-mask"><rect width="314" height="75" fill="white"/></g>
      </g>)}
    </Sheet>
  </>;
}

function Review({phase,exporting}:{phase:Phase;exporting:boolean}){
  const done=phase==='result';
  return <>
    <Sheet x={20} y={20} w={414} h={340}>
      <Text x={20} y={37} size={23} weight={700}>{exporting?'Exports':'Review'}</Text>
      <Text x={288} y={36} size={17} color={sea}>{exporting?'Accepted':done?'2 of 2':'1 of 2'}</Text>
      {['Just in time!','Chat spots the train'].map((t,i)=><g key={t} transform={'translate(20 '+(60+i*95)+')'}>
        <rect width="374" height="83" rx="6" fill={i?paper:wash}/>
        <Journey x={8} y={8} w={115} h={67} frame={i ? .12 : .95}/>
        <Text x={139} y={34} weight={650}>{t}</Text>
        <Text x={139} y={61} size={16} color={muted}>{i?'06:18 · 19 sec':'12:44 · 22 sec'}{!i||exporting||done?'  ✓':''}</Text>
      </g>)}
      {exporting?<Press x={20} y={267} w={242} phase={phase}>{done?'MP4 ready':'Export 2 clips'}</Press>:<>
        <Text x={31} y={297} color={muted}>Reject · R</Text><Press x={177} y={267} w={192} phase={phase}>{done?'Accepted':'Accept · A'}</Press>
      </>}
    </Sheet>
    <Journey x={464} y={20} w={445} h={249}/>
    {exporting?<g>
      <rect x="464" y="288" width="444" height="8" rx="4" fill={rule}/>
      <rect x="464" y="288" width="444" height="8" rx="4" fill={sea} className="sga-write"/>
      <Text x={464} y={337} size={20} weight={650}>{done?'Download MP4':'Just in time! · 22 sec'}</Text>
    </g>:<><Wave x={465} y={311} w={440} h={60}/><Head x={476} y={276} h={78} w={408}/></>}
  </>;
}

export function VideoGuide({kind,phase}:{kind:VideoScene;phase:Phase}){
  const done=phase==='result';
  if(kind==='frame'||kind==='formats')return <Frame short={kind==='frame'} phase={phase}/>;
  if(kind==='scan')return <Score phase={phase}/>;
  if(kind==='decide'||kind==='publish')return <Review phase={phase} exporting={kind==='publish'}/>;
  if(kind==='ingest')return <>
    <Sheet x={22} y={21} w={480} h={338}>
      <Text x={24} y={44} size={25} weight={700}>Twitch VOD</Text>
      <Text x={24} y={83} color={muted}>Paste the video link</Text>
      <rect x="24" y="99" width="430" height="47" rx="6" fill={paper} stroke={sea}/>
      <g className="sga-type"><Text x={39} y={130} size={19}>twitch.tv/videos/123456789</Text></g>
      <Tick x={36} y={184}/><Text x={59} y={190}>Download chat replay</Text>
      <Tick x={36} y={224}/><Text x={59} y={230}>Include channel and global 7TV emotes</Text>
      <Press x={24} y={269} w={211} phase={phase}>{done?'Imported':'Import VOD'}</Press>
    </Sheet>
    <Journey x={524} y={21} w={384} h={214}/>
    <g className="sga-after">
      <Text x={526} y={270} color={sea}>12:44   Sam</Text><Text x={645} y={270}>Just in time!</Text>
      <Text x={526} y={305} color={sea}>12:45   Jules</Text><Text x={645} y={305}>Clip that!</Text>
      <Text x={526} y={340} color={sea}>12:47   Jo</Text><Text x={645} y={340}>What a view.</Text>
    </g>
  </>;
  const sources=kind==='sources',match=kind==='match',buffer=kind==='buffer',sequence=kind==='sequence',suggest=kind==='suggest',review=kind==='review';
  const headline=buffer?'OBS Replay Buffer':sources?'Stream sources':match?'Align a known moment':sequence?'Preview edit':suggest?'Make an edit draft':review?'Cut · Just in time!':'Morning ride.mp4';
  const detail=buffer?'Start the buffer before the action.':sources?'Twitch clips include the video.':match?'Broadcast marker     12:44':sequence?'Opening  →  Train  →  Skyline':suggest?'Highlights · review before adding':review?'Start  12:44         End  13:06':'In   00:12             Out   00:28';
  const detail2=buffer?'Save the last moments as a file.':sources?'Markers need your local recording.':match?'Same frame in file    00:12':sequence?'Save a version before trimming again.':suggest?'Preview each suggestion.':review?'Keep the reaction after the train passes.':'16 seconds selected';
  const button=buffer?(done?'Edit replay':'Save replay to Studio'):match?'Add to edit':sequence?'Save version':suggest?'Make an edit draft':sources?'Choose recording':review?'Preview cut':done?'Added to edit':'Add to edit';
  return <>
    <Journey x={20} y={16} w={424} h={205}/>
    <Text x={473} y={51} size={25} weight={700}>{headline}</Text>
    <Text x={473} y={92} size={20}>{detail}</Text>
    <Text x={473} y={127} color={muted}>{detail2}</Text>
    <Press x={473} y={157} w={251} phase={phase}>{button}</Press>
    {sequence?<Sheet x={22} y={237} w={886} h={130} fill={ink}>
      {[0,1,2].map(i=><g key={i} className={i===1?'sga-forward':i===2?'sga-back':''}>
        <Journey x={20+286*i} y={14} w={265} h={63} frame={[0,1,.5][i]}/>
        <Text x={20+286*i} y={107} color="white">{['Opening','Skyline','Train'][i]}</Text>
      </g>)}
    </Sheet>:match||sources?<Sheet x={22} y={237} w={886} h={130} fill={ink}>
      {['Broadcast','Recording'].map((label,i)=><g key={label} transform={'translate(18 '+(43+i*53)+')'}>
        <Text x={0} y={6} color="white">{label}</Text>
        <Wave x={135} y={0} w={696} h={45} seed={i*25} color={wash}/>
        <path d={'M'+(i?395:520)+'-22v44'} stroke={signal} strokeWidth="4" className={i&&match?'sga-align':''}/>
      </g>)}
    </Sheet>:review?<Sheet x={22} y={237} w={886} h={130} fill={ink}>
      <Reels x={24} y={31}/><Head x={32} y={20} w={810} h={99}/>
      <rect x="24" y="67" width="836" height="13" fill={signal} opacity=".68"/>
    </Sheet>:<TimeStrip trim={!buffer}/>}
    {done&&suggest&&<Text x={762} y={186} color={sea}>3 cuts</Text>}
  </>;
}
