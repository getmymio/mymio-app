import {AudioLines, Check, Mic2, MousePointer2, Palette, Play, Video} from 'lucide-react';
import type {CSSProperties} from 'react';
import {schemes} from '@/lib/appearance';
import type {WorkspaceArtPhase} from './workspace-art-phase';
import './guide-instruments.css';

const bands=Array.from({length:68},(_,i)=>{
  const distance=Math.abs(i-33)/34;
  const signal=(1-distance*distance)*Math.abs(Math.cos(i*.17)*.57+Math.sin(i*4.8)*.38);
  return Math.round(2+signal*25);
});

function Trace(){
  return <svg viewBox="0 0 272 60" className="guide-trace">
    {bands.map((h,i)=><path key={i} strokeWidth="2.5" strokeLinecap="round" stroke="currentColor"
      d={`M${i*4+2} ${30-h}v${2*h}`}/>)}
  </svg>;
}

function Window({studio,scheme}:{studio?:boolean;scheme:string}){
  return <div className="guide-desk" data-scheme={scheme}>
    <div><b>Yap!</b><span>{studio?'Studio':'Live'}</span><Palette size={17}/></div>
    <div className="guide-desk-body">
      {studio?<Video size={24}/>:<Mic2 size={24}/>}
      <b>{studio?'Voiceover':'Speech sandbox'}</b>
      <Trace/>
      <span><Play size={14} fill="currentColor"/>{studio?'Preview timeline':'Generate preview'}</span>
    </div>
  </div>;
}

export function AppearanceArt({phase,shared}:{phase:WorkspaceArtPhase;shared:boolean}){
  const selected=shared?'light':phase==='input'?'console':phase==='action'?'warm':'light';
  return <figure data-tool-art="schemes" className="guide-desks">
    {shared?<Window scheme="light"/>:<div className="guide-swatches">
      {schemes.map(scheme=><div key={scheme.id} data-scheme={scheme.id} data-selected={scheme.id===selected}>
        <Trace/><span><b>{scheme.name}</b><small>{scheme.description}</small></span>
        {selected===scheme.id&&<Check size={18}/>}
      </div>)}
      <MousePointer2 className="guide-picker-hand" size={32} strokeWidth={1.4}/>
    </div>}
    <div className="guide-transfer"><Palette/><i/><small>{shared?'Same browser':'Preview'}</small></div>
    <Window studio={shared} scheme={selected}/>
  </figure>;
}

export function Workstation({phase}:{phase:WorkspaceArtPhase}){
  const active=phase==='action',ready=phase==='result';
  return <div className="tool-art-machine guide-device">
    <svg viewBox="0 0 342 142" fill="none">
      <path d="M156 111h30l4 16h23v6h-84v-6h23z" fill="#aec1c2" stroke="#749395"/>
      <rect x="68" y="4" width="206" height="112" rx="9" fill="#142d35"/>
      <rect x="76" y="12" width="190" height="94" rx="4" fill="#244951"/>
      <path d="M76 79h190M76 59h190M76 39h190" stroke="#37616a"/>
      <g className="guide-test-signal">
        {bands.map((h,i)=><path stroke={ready?'#89ecc8':active?'#f1d08e':'#7aa5af'} strokeWidth="1.8" key={i}
          d={`M${84+i*2.6} ${57-h}v${2*h}`}/>)}
      </g>
      <path d="M85 96h172" strokeWidth="3" stroke="#617b81"/>
      <path className="guide-device-load" d="M85 96h172" pathLength="1" stroke="#81efc0" strokeWidth="3"/>
      {active&&<path d="M87 20v67" className="guide-test-scan" stroke="#f5ffff" strokeWidth="2"/>}
      {ready&&<g className="guide-device-ok"><circle cx="257" cy="93" r="20" fill="#067362" stroke="white" strokeWidth="3"/><path d="m248 93 6 6 12-13" stroke="white" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round"/></g>}
      {[0,1].map(side=><g key={side} transform={`translate(${side?286:12} 46)`}>
        <rect width="44" height="70" rx="6" fill="#334f57"/>
        <circle cx="22" cy="15" r="6" fill="#1c343a"/>
        <circle cx="22" cy="45" r="16" fill="#1c343a" stroke="#718589"/>
        <circle cx="22" cy="45" r="9" fill="#42606a"/>
        <circle cx="22" cy="45" r="4" fill={ready?'#7ce3c0':'#a5c2c7'}/>
      </g>)}
    </svg>
    <span>{active?'Checking the local setup':ready?'Local check complete':'Yap! runs here'}</span>
  </div>;
}

export function SignalPacket(){
  return <div className="guide-packet">
    <AudioLines size={18}/>
    {Array.from({length:6},(_,i)=><i key={i} style={{'--delay':i*.06} as CSSProperties}/>)}
  </div>;
}
