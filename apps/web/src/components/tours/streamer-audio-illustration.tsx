import type {CSSProperties} from 'react';
import {AudioLines, BellRing, Check, GitFork, Mic2, Music2, VolumeX} from 'lucide-react';
import type {StreamerBeat, StreamerScene} from '@/lib/tours/streamer-story';
import './streamer-audio-illustration.css';

const channels=[
  {id:'intro',name:'Intro sound',icon:BellRing},
  {id:'voice',name:'Cloned voice',icon:Mic2},
  {id:'bed',name:'Background track',icon:Music2},
] as const;
const envelope=[.08,.6,.32,.85,.23,.12,.68,.53,.1,.14,.96,.46,.28,.63,.12,.35,.83,.2,.1,.24,.7,.92,.53,.4,.04,.09,.88,.74,.6,.2,.03];

function waveform(width:number,start:number,step:number,height:number) {
  return Array.from({length:Math.floor(width/step)},(_,i)=>{
    const x=start+i*step;
    const y=envelope[i%envelope.length]*height;
    return `M${x} ${25-y}v${y*2}`;
  }).join('');
}

const intro=waveform(118,3,5,19);
const voice=waveform(404,126,5,22);
const background=waveform(709,5,5,14);
const quietBackground=waveform(709,5,5,4);

function Signal({channel,mode}:{channel:typeof channels[number]['id'];mode:string}) {
  const combined=mode==='mixed'||mode==='ended';
  const signal=channel==='intro'?intro:channel==='voice'?voice:background;
  const enabled=combined||channel===mode;
  return <svg className="story-mix-signal" viewBox="0 0 720 50" preserveAspectRatio="none" aria-hidden="true">
    {channel==='bed'&&combined&&<path className="story-mix-duck-window" d="M120 0h420v50H120z"/>}
    <path className="story-mix-baseline" d="M0 25h720"/>
    {enabled&&<>
      <path className="story-mix-signal-ghost" d={signal}/>
      <g className="story-mix-heard">
        {channel!=='bed'||!combined?<path d={signal}/>:<>
          <path d={background} className="story-mix-bed-full story-mix-bed-start"/>
          <path d={quietBackground} className="story-mix-bed-quiet"/>
          <path d={background} className="story-mix-bed-full story-mix-bed-end"/>
          <path className="story-mix-level-envelope" d="M0 7H108q10 0 19 12H528q8 0 19-12h96q51 0 77 15"/>
        </>}
      </g>
    </>}
  </svg>;
}

function MixTimeline({beat,index}:{beat:StreamerBeat; index:number}) {
  const mode=['intro','bed','mixed','ended'][index]??'ended';
  return <figure className="story-mix" data-audio-illustration="mix-timeline" data-mix={mode} aria-label="Three tracks on one example alert timeline">
    <figcaption className="story-mix-title">
      <span><AudioLines aria-hidden="true" size={20}/>{mode==='intro'?'Intro audition':mode==='bed'?'Background audition':mode==='mixed'?'One complete alert':'End of the alert'}</span>
      <small><VolumeX size={15} aria-hidden="true"/> Silent demonstration</small>
    </figcaption>
    <div className="story-mix-ruler" aria-hidden="true">
      <span>0s</span><span style={{left:'16.67%'}}>2s</span><span style={{left:'75%'}}>9s</span><span>12s</span>
    </div>
    <div className="story-mix-tracklist">
      {channels.map(({id,name,icon:Icon})=>{
        const lane=beat.panels.find(panel=>panel.id===id);
        const detail=lane?.items[0]?.[1];
        return <div key={id} className="story-mix-track" data-channel={id} data-panel={id} data-kind="wave">
          <div className="story-mix-track-info"><h4><Icon size={16} aria-hidden="true"/>{name}</h4><p>{detail}</p></div>
          <Signal channel={id} mode={mode}/>
          <div className="story-mix-meter" aria-hidden="true" style={{'--lane-level':(lane?.level??0)/100} as CSSProperties}><i/></div>
        </div>;
      })}
      <div className="story-mix-transport" aria-hidden="true"><i className="story-mix-cursor"/></div>
    </div>
    <div className="story-mix-phases" aria-hidden="true">
      <span>Intro</span><span>Speech · background lowered</span><span>Exit</span>
    </div>
  </figure>;
}

function IntroPriority({index}:{index:number}) {
  const override=index>0;
  return <figure className="story-intro-route" data-audio-illustration="intro-priority" data-override={override} aria-label="Which intro the example donation uses">
    <div className="story-intro-sources">
      <div data-selected={!override}><Music2 aria-hidden="true"/><b>Default donation sound</b><span>Chime before speech</span></div>
      <div data-selected={override}><GitFork aria-hidden="true"/><b>Matching amount rule</b><span>£10 and above · Silence</span></div>
    </div>
    <svg viewBox="0 0 180 150" preserveAspectRatio="none" aria-hidden="true">
      <path data-selected={!override} d="M2 34H30C94 34 94 75 147 75H175"/>
      <path data-selected={override} d="M2 116H30C94 116 94 75 147 75H175"/>
      <path d="m161 63 14 12-14 12"/>
    </svg>
    <div className="story-intro-outcome" data-panel="alert">
      <b>{override?'Example £15 tip':'Example donation'}</b>
      <div><span><BellRing aria-hidden="true" size={17}/>{override?'No intro':'Default chime'}</span><span><Mic2 aria-hidden="true" size={17}/>Speech</span></div>
      {index===2&&<p><Check aria-hidden="true" size={16}/>Future matching alerts use the saved rule.</p>}
    </div>
  </figure>;
}

export function renderAudioIllustration(scene:StreamerScene,beat:StreamerBeat) {
  const index=scene.beats.indexOf(beat);
  if(scene.id==='balance-the-sound')return <MixTimeline beat={beat} index={index}/>;
  if(scene.id==='choose-the-intro-source')return <IntroPriority index={index}/>;
  return null;
}
