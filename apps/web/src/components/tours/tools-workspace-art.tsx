import type {CSSProperties, ReactNode} from 'react';
import {Activity, ArrowRight, AudioLines, Captions, Check, CircleAlert, CirclePlay, Cpu, FileAudio, FileText, FolderOpen, HardDrive, Layers3, ListFilter, Microchip, Monitor, Package, Search, Sparkles, Wifi, type LucideIcon} from 'lucide-react';
import type {TourStep} from '@/lib/tours/types';
import type {ScreenDemo} from './screen-demo-types';
import type {WorkspaceArtPhase} from './workspace-art-phase';
import './tools-workspace-art.css';

type Props={id:string;demo:ScreenDemo;step:TourStep;phase:WorkspaceArtPhase};
type Marker='ready'|'active'|'wait';
const samples=[12,28,19,42,31,9,20,36,47,21,13,29,23,39,17,12,28,38,45,21,9,22,37,46,25,11,12,8];

function Heading({icon:Icon,children}:{icon:LucideIcon;children:ReactNode}) {
  return <h4><Icon size={18} aria-hidden="true"/>{children}</h4>;
}

function Pane({icon,title,children}:{icon:LucideIcon;title:string;children:ReactNode}) {
  return <section className="tool-art-pane"><Heading icon={icon}>{title}</Heading><div>{children}</div></section>;
}

function Moment({demo,phase}:{demo:ScreenDemo;phase:WorkspaceArtPhase}) {
  const label=phase==='input'?demo.fields[0]?.value:phase==='action'?demo.action:demo.result;
  return <div className="tool-art-moment" data-result={phase==='result'}>
    {phase==='result'?<Check size={15}/>:<ArrowRight size={15}/>}<span>{label}</span>
  </div>;
}

function Waveform({offset=0}:{offset?:number}) {
  return <svg className="tool-art-wave" viewBox="0 0 560 64" preserveAspectRatio="none">
    <path d="M0 32h560" stroke="currentColor" opacity=".25"/>
    {samples.map((_,i)=>{
      const height=samples[(i+offset)%samples.length];
      return <rect key={i} x={4+i*20} y={32-height/2} width="9" height={height} rx="3" fill="currentColor"/>;
    })}
  </svg>;
}

function WelcomePreference({demo,phase}:Props) {
  const automatic=phase==='input';
  return <figure className="tool-art-systems" data-tool-art="guide-preference">
    <Pane icon={Monitor} title="Guide preference">
      <div className="tool-art-switch" data-on={automatic}><i/><b>Show screen guides automatically</b><span>{automatic?'On':'Off'}</span></div>
      <Moment demo={demo} phase={phase}/>
    </Pane>
    <SignalPath>{automatic?'First visit':'When you ask'}</SignalPath>
    <Pane icon={CirclePlay} title={automatic?'First visit to a screen':'Manual replay'}>
      <div className="tool-art-guide-preview" data-open={phase!=='action'}>
        <div><CirclePlay size={18}/>Show me how</div>
        <p>{automatic?'This screen’s guide opens automatically.':phase==='action'?'The screen opens directly.':'Show me how opens the guide any time.'}</p>
      </div>
    </Pane>
  </figure>;
}

function SignalPath({children}:{children?:ReactNode}) {
  return <div className="tool-art-path">
    <svg viewBox="0 0 138 43" preserveAspectRatio="none"><path d="M1 22h134m-12-11 12 11-12 11"/><path d="M2 22h122" pathLength="1" className="tool-art-pulse"/></svg>
    {children&&<span>{children}</span>}
  </div>;
}

function Status({label,value,tone}:{label:string;value:string;tone:Marker}) {
  const Icon=tone==='ready'?Check:tone==='wait'?CircleAlert:Activity;
  return <div className="tool-art-status" data-tone={tone}><span>{label}</span><b><Icon size={14}/>{value}</b></div>;
}

function SystemArt({id,demo,step,phase}:Props) {
  const testing=phase==='action',ready=phase==='result';
  const repair=step.title==='Find setup help';
  const runtime=id==='settings-processor'||id==='settings-backend';
  const device=id==='settings-processor'?['Automatic','CPU','GPU when available']:
    step.title==='Check Vulkan'?['Graphics runtime','Vulkan','Compatibility check']:['PyTorch','Vulkan','OpenVINO'];
  return <figure className="tool-art-systems" data-tool-art="system" data-mode={id}>
    <Pane icon={Monitor} title="This computer">
      <div className="tool-art-machine">
        <Microchip size={60}/><i/><i/><i/>
        <span>{testing?'Checking the local setup':ready?'Local check complete':'Mymio runs here'}</span>
      </div>
    </Pane>
    <SignalPath>{runtime?'Select a supported option':'Check locally'}</SignalPath>
    <Pane icon={runtime?Cpu:Activity} title={demo.surface}>
      {runtime?<div className="tool-art-device">{device.map((label,index)=><Status key={label} label={label}
        value={index===0?'Selected':index===1?'Check readiness':'If supported'} tone={index===0&&ready?'ready':index===0?'active':'wait'}/>)}</div>:
        ['Speech runtime','Speech model','Audio tools'].map((label,index)=><Status key={label} label={label}
          value={index===2&&repair?'Needs repair':testing?'Checking':ready?'Ready':'Awaiting check'} tone={index===2&&repair?'wait':ready?'ready':testing?'active':'wait'}/>)}
      <Moment demo={demo} phase={phase}/>
    </Pane>
  </figure>;
}

function StorageArt({id,demo,step,phase}:Props) {
  const memory=id==='settings-memory';
  if(step.title==='Manage retained Live audio')return <figure className="tool-art-storage" data-tool-art="retention">
    <Pane icon={FolderOpen} title="Generated Live audio">
      <Status label="Recent alert.wav" value="Inside retention period" tone="ready"/>
      <Status label="Saved highlight.wav" value="Kept recording" tone="ready"/>
      <Status label="Old alert.wav" value={phase==='result'?'Eligible for cleanup':'Outside example limit'} tone="wait"/>
    </Pane>
    <SignalPath>Check retention</SignalPath>
    <Pane icon={HardDrive} title="Live audio and queue settings">
      <Status label="Keep generated Live audio" value={phase==='input'?'Until changed':'7 days'} tone="active"/>
      <Status label="Reference recordings" value="Stored separately" tone="ready"/>
      <Moment demo={demo} phase={phase}/>
    </Pane>
  </figure>;
  return <figure className="tool-art-storage" data-tool-art={memory?'memory':'storage'}>
    <Pane icon={memory?Microchip:Monitor} title={memory?'Working memory':'This browser'}>
      {memory?<div className="tool-art-ram" data-cleared={phase==='result'}><Microchip size={42}/><b>Speech model</b><span>Loaded for the current request</span></div>:
        <div className="tool-art-file"><FileAudio size={30}/><b>Unfinished take</b><span>Draft in this browser</span></div>}
    </Pane>
    <SignalPath>{memory?'After use':'Save recording'}</SignalPath>
    <Pane icon={HardDrive} title={memory?'Hot and Cold':'Local recordings'}>
      {memory?<>
        <Status label="Hot" value="Ready for the next request" tone="ready"/>
        <Status label="Cold" value={phase==='result'?'Memory released':'Unload after use'} tone={phase==='result'?'ready':'wait'}/>
      </>:<div className="tool-art-file" data-wait={phase!=='result'}><FolderOpen size={30}/><b>My Voices</b><span>{phase==='result'?'WAV saved locally':'Awaiting a saved take'}</span></div>}
      <Moment demo={demo} phase={phase}/>
    </Pane>
  </figure>;
}

const eventExamples=[
  ['18:40:03','Info','Speech preview requested'],['18:40:04','Warning','Voice needs a transcript'],['18:40:08','Info','Overlay connected'],['18:40:12','Warning','A speech preview was interrupted'],
] as const;

function LogArt({id,demo,step,phase}:Props) {
  const filter=id!=='settings-logs'&&/history|filter|level|evidence/i.test(step.title);
  const progress=step.title==='Find the operation'||step.title==='Use the live drawer';
  const filtered=filter&&phase==='result';
  const operationEvents:(readonly [time:string,level:string,message:string])[]=[eventExamples[0]];
  if(phase!=='input')operationEvents.push(['18:40:04','Info','Generating audio']);
  if(phase==='result')operationEvents.push(['18:40:08','Info','Speech preview ready']);
  const rows=progress?operationEvents:eventExamples.filter(event=>!filtered||event[1]==='Warning');
  const callout=progress&&phase==='input'?{...demo,fields:[{label:'Operation',value:'Find your speech preview'}]}:demo;
  return <figure className="tool-art-observe" data-tool-art="logs" data-mode={progress?'operation':filtered?'filtered':'feed'}>
    <div className="tool-art-log-controls">
      <Heading icon={progress?Activity:ListFilter}>{progress?'Operations and progress':id==='settings-logs'?'Logging preferences':'Log history'}</Heading>
      {progress?<div className="tool-art-job"><div><span>Speech preview</span><b>{phase==='result'?'Complete':phase==='action'?'Generating audio':'Queued'}</b></div><div className="tool-art-fill"><i/></div></div>:
        <div className="tool-art-filter"><Search size={15}/><span>{filter?'Speech':''}</span><b>{filter?'Warnings':'All events'}</b></div>}
      <Moment demo={callout} phase={phase}/>
    </div>
    <div className="tool-art-log-sheet">
      <header><span><Wifi size={16}/>{progress?'Current job and recent events':'Recorded events'}</span>{filtered&&<b>2 matching entries</b>}</header>
      {rows.map(([time,level,event])=>
        <div key={time} data-level={level}><time>{time}</time><span>{level}</span><b>{event}</b></div>)}
    </div>
  </figure>;
}

function PackageArt({id,demo,phase}:Props) {
  const selected=phase!=='input',ending=phase==='result';
  const blocked=id.endsWith('review')||id.endsWith('unavailable');
  const current=id.endsWith('installed')?'On this device':id.endsWith('downloadable')?'Ready to download':blocked?'Needs attention':'Available choices';
  return <figure className="tool-art-packages" data-tool-art="catalog" data-mode={id}>
    <Pane icon={Search} title={demo.surface}>
      <div className="tool-art-filter"><Search size={15}/><span>{demo.fields[0]?.value}</span></div>
      <div className="tool-art-models">
        {[['OmniVoice','Speech model'],['Example variant',current]].map(([name,status],index)=>
          <div key={name} data-picked={index===0&&selected}><Package size={25}/><b>{name}</b><small>{status}</small></div>)}
      </div>
    </Pane>
    <SignalPath>{selected?'Open details':'Pick a weight'}</SignalPath>
    <Pane icon={FolderOpen} title="Required files">
      {['Model weights','Text tokenizer','Audio decoder'].map((file,index)=>
        <Status key={file} label={file} value={ending&&index===2&&blocked?'Check compatibility':ending?'Checked':'Inspect this file'} tone={ending&&!(index===2&&blocked)?'ready':'wait'}/>)}
      <Moment demo={demo} phase={phase}/>
    </Pane>
  </figure>;
}

function TrainingArt({id,demo,step,phase}:Props) {
  const compare=id==='training-evaluate'||id==='settings-experiment'||step.title==='Check training readiness'&&phase==='result';
  const prepare=id==='training-setup'||id==='training-sessions';
  const aligned=id==='training-aligned-import'||step.title==='Import a longer recording';
  const chosen=phase!=='input';
  return <figure className="tool-art-training" data-tool-art={compare?'comparison':prepare?'training-run':'dataset'}>
    <header><Heading icon={compare?AudioLines:prepare?Cpu:FileAudio}>{compare?'Compare the same sentence':demo.surface}</Heading>
      <Moment demo={demo} phase={phase}/></header>
    {compare?<div className="tool-art-test-lanes">
      {['Base voice',id==='settings-experiment'?'OpenVINO trial':'Trained adapter'].map((label,index)=><div key={label}>
        <b>{label}</b><div><Waveform offset={3*index}/><i className="tool-art-playhead"/></div>
      </div>)}<p>“We will meet at eight tomorrow.”</p>
    </div>:prepare?<div className="tool-art-training-steps">
      {['Check recordings','Check hardware','Train adapter','Evaluate'].map((name,index)=>{
        const Icon=[FileAudio,Cpu,Layers3,AudioLines][index];
        return <div key={name} data-done={index<(phase==='result'?3:chosen?2:1)}><Icon size={30}/><b>{name}</b><span>{index===2?'Separate adapter':index===3?'New test sentence':''}</span></div>;
      })}
    </div>:<div className="tool-art-sample-lanes">
      <div className="tool-art-sample-audio"><b>{aligned?'Long recording':'Example WAV recording'}</b><Waveform/><i className="tool-art-playhead"/>
        {chosen&&aligned&&<div className="tool-art-cut-marks"><b>00:04</b><b>00:10</b></div>}</div>
      <div className="tool-art-transcript"><FileText size={22}/><div><b>{aligned?'Aligned transcript':'Exact transcript'}</b><p>We will meet at eight tomorrow.</p></div>
        {phase==='result'&&<span><Check size={16}/>{aligned?'Slice ready for review':'Matching words'}</span>}</div>
    </div>}
  </figure>;
}

function TimingArt({id,demo,phase}:Props) {
  const expression=id==='settings-expression';
  const words=(expression?'Really? That was amazing!':'Welcome back to the stream!').split(' ');
  return <figure className="tool-art-word-clock" data-tool-art="word-clock" data-mode={expression?'expression':'timing'}>
    <header><Heading icon={expression?Sparkles:Captions}>{demo.surface}</Heading><Moment demo={demo} phase={phase}/></header>
    <div className="tool-art-timed-wave"><Waveform/><i className="tool-art-playhead"/></div>
    <div className="tool-art-word-track" style={{'--word-count':words.length} as CSSProperties}>
      {words.map((word,index)=><span key={word} style={{'--word-start':index/words.length,'--word-end':(index+1)/words.length} as CSSProperties}>
        {word}
      </span>)}
    </div>
    {expression?<div className="tool-art-cues"><b>Question</b><b>Excited delivery</b></div>:<div className="tool-art-cues"><b>Generated audio</b><b>Words on the same timeline</b></div>}
  </figure>;
}

export function renderToolsWorkspaceArt(id:string,demo:ScreenDemo,step:TourStep,phase:WorkspaceArtPhase) {
  const props={id,demo,step,phase};
  if(id==='settings-status'&&step.title==='Set your guide preference')return <WelcomePreference {...props}/>;
  if(id==='observability'||id==='menu-observability'||id==='settings-logs')return <LogArt {...props}/>;
  if(id==='settings-memory'||id==='settings-data')return <StorageArt {...props}/>;
  if(id==='word-timing'||id==='settings-expression')return <TimingArt {...props}/>;
  if(id==='training-intro'||id.startsWith('training-')||id==='settings-experiment'||id==='menu-models'&&demo.activeTab==='Fine-tuning')return <TrainingArt {...props}/>;
  if(id==='speech-models'||id==='menu-models'||id.startsWith('models-'))return <PackageArt {...props}/>;
  if(id.startsWith('settings-'))return <SystemArt {...props}/>;
  return null;
}
