'use client';

import {useEffect,useRef} from 'react';
import {AudioLines,Captions} from 'lucide-react';
import type {TourStep} from '@/lib/tours/types';
import type {ScreenDemo} from './screen-demo-types';
import './tour-audio-art.css';

type Delivery='record'|'import'|'inspect'|'compare'|'listen';

function audioJourney(demo:ScreenDemo,step:TourStep):Delivery {
  const action=demo.action+' '+step.title;
  const labels=demo.fields.map(field=>field.label);
  if(/compar|cleanup|listen to original wav/i.test(action)||labels.some(label=>/take b|adapter|comparison/i.test(label))||
    (labels.includes('Generated WAV')&&labels.includes('Reference WAV')))return 'compare';
  if(/interval|trim|audio tracks|inspect|timestamp/i.test(action)||labels.some(label=>/selected interval|audio track/i.test(label)))return 'inspect';
  if(/choose wav|upload.*wav|download wav/i.test(action))return 'import';
  if(/record (?:your|one|with)|start with one recording|save recording|choose speech type/i.test(action))return 'record';
  return 'listen';
}

function Instrument({mode}:{mode:Delivery}) {
  return <svg className="tour-sound-instrument" viewBox="0 0 116 104" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <ellipse className="tour-sound-halo" cx="55" cy="52" rx="49" ry="44"/>
    {mode==='record'?<>
      <g className="tour-sound-mic">
        <path className="sound-paper" d="M40 24q0-15 16-15t16 15v24q0 17-16 17T40 48Z"/>
        <path className="sound-fill" d="M42 48h28q0 14-14 15-13 0-14-15Z"/>
        <path className="sound-ink" d="M40 27h9m-9 7h9m-9 7h9m14-14h9m-9 7h9m-9 7h9"/>
        <path className="sound-accent" d="M35 43v4q0 24 21 24t21-24v-4M56 72v15m-13 2h27"/>
        <path className="sound-fine" d="M48 21q2-6 7-6"/>
      </g>
      <g className="tour-sound-air"><path className="sound-accent" d="M83 32q8 8 2 20m5-27q15 14 5 33"/><path className="sound-fine" d="M28 37q-6 7-2 14"/></g>
    </>:mode==='import'?<>
      <path className="sound-paper" d="M31 15h33l13 14v51q0 5-5 5H32q-5 0-5-5V20q0-5 4-5Z"/><path className="sound-fine" d="M63 16v15h13"/>
      <path className="sound-accent" d="M36 54h5l3-11 6 23 6-29 5 21 3-8h5"/>
      <g className="tour-sound-transfer"><circle cx="80" cy="72" r="16" className="sound-fill"/><path className="sound-accent" d="M71 72h17m-7-7 7 7-7 7"/></g>
    </>:mode==='inspect'?<>
      <path className="sound-paper" d="M15 38q0-4 5-4h69q5 0 5 4v33q0 4-5 4H20q-5 0-5-4Z"/>
      <path className="sound-fine" d="M21 55h5l4-8 5 18 5-26 6 30 5-23 4 11h7m11-2h13"/>
      <g className="tour-sound-glass"><circle cx="63" cy="43" r="17" className="sound-tint"/><circle cx="63" cy="43" r="12" className="sound-paper"/><path className="sound-accent" d="m76 57 15 17m-38-30h4l3-7 4 11 4-8 3 3"/><path className="sound-fine" d="M57 35q2-2 6-2"/></g>
    </>:mode==='compare'?<>
      <g className="tour-sound-first-card"><rect x="16" y="20" width="67" height="37" rx="7" className="sound-paper"/><path className="sound-fine" d="M24 38h4l4-7 4 11 6-17 5 20 4-10 4 5h18"/></g>
      <g className="tour-sound-second-card"><rect x="35" y="45" width="68" height="36" rx="7" className="sound-tint"/><path className="sound-accent" d="M42 62h5l3-8 4 17 5-20 4 23 6-19 4 12 3-6h17"/></g>
      <path className="sound-fine" d="M22 65v10h7m-4-4 4 4-4 4"/>
    </>:<>
      <path className="sound-paper" d="M24 58v-6q0-37 33-37t33 37v7h-7v-7q0-29-26-29T31 52v6Z"/>
      <g className="tour-sound-headphones"><rect x="20" y="48" width="16" height="31" rx="6" className="sound-tint"/><path className="sound-ink" d="M33 51v25"/>
      <rect x="78" y="48" width="16" height="31" rx="6" className="sound-tint"/><path className="sound-ink" d="M81 51v25"/></g>
      <g className="tour-sound-air"><path className="sound-accent" d="M42 60h4l4-10 5 22 5-27 5 20 4-9h5"/></g>
    </>}
  </svg>;
}

// Use the same sampling pattern when the guide is paused or replayed.
function waveEnvelope(index:number,count:number,take:number) {
  const x=index/count;
  const syllables=.2*Math.sin(x*97+take*.25)+.19*Math.cos(x*43+.5)+.55*Math.sin(x*19+take*.39);
  const emphasis=Math.max(.018,Math.abs(syllables)-.12);
  return Math.min(.95,.034+emphasis*(.64+.35*Math.abs(Math.sin(index*2.7+take))));
}
function WaveInk({take}:{take:number}) {
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const el=canvas.current;
    const ctx=el?.getContext('2d');
    if(!el||!ctx)return;
    const {width,height}=el;
    ctx.clearRect(0,0,width,height);
    ctx.lineWidth=4.2;
    ctx.strokeStyle=getComputedStyle(el).color;
    ctx.lineCap='round';
    ctx.beginPath();
    const count=119;
    for(let i=0;i<count;i++){
      const x=4+i*(width-8)/(count-1),h=waveEnvelope(i,count,take)*height*.49;
      ctx.moveTo(x,height/2-h);
      ctx.lineTo(x,height/2+h);
    }
    ctx.stroke();
    el.dataset.drawn='true';
  },[take]);
  return <div className="tour-sound-ink tour-waveform-poster">
    <canvas ref={canvas} width={760} height={128}/><AudioLines className="tour-sound-fallback" aria-hidden="true"/>
  </div>;
}

export function AudioArt({demo,step}:{demo:ScreenDemo;step:TourStep}) {
  const mode=audioJourney(demo,step);
  const value=(labels:RegExp)=>demo.fields.find(field=>labels.test(field.label))?.value;
  const interval=value(/interval|range|audio track/i);
  const selected=value(/test sentence|sandbox message|expected words|spoken words|exact transcript|^transcript$|^phrase$/i);
  const transcript=selected&&!selected.includes('…')?selected:demo.example;
  const tracks=mode==='compare'?
    [value(/^take a$|^base$|^original(?: recording)?$|^reference (?:wav|recording)$/i) || 'Original',
     value(/^take b$|^adapter$|^generated (?:wav|preview)$|^prepared recording$/i) || (/cleanup/i.test(demo.action)?'Cleaned take':'Comparison')]:
    [mode==='inspect'?interval||demo.fields[0]?.value:mode==='import'?value(/file|wav/i):undefined];
  return <div className="tour-sound-art" data-delivery={mode}>
    <div className="tour-sound-stage">
      <Instrument mode={mode}/>
      <div className="tour-sound-lanes">
        {tracks.map((label,i)=><div key={i} className={'tour-sound-lane tour-sound-lane-'+i}>
          {label&&<div className="tour-sound-track-label"><i/>{label}</div>}
          <div className="tour-sound-graph"><div className="tour-sound-grid"/><div className="tour-sound-selection"/>
            <WaveInk take={i+1}/><div className="tour-sound-head"/><div className="tour-sound-boundary"/>
          </div>
        </div>)}
      </div>
    </div>
    <div className="tour-sound-transcript"><Captions size={19}/><span>{transcript}</span></div>
  </div>;
}