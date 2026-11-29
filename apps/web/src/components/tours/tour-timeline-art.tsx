import {useEffect,useRef,type CSSProperties} from 'react';
import {AudioLines,Captions,Clapperboard,Hourglass,MessageCircle,Scissors} from 'lucide-react';
import type {ScreenDemo} from './screen-demo-types';
import './tour-timeline-art.css';

/** Fixed illustrative audio. The playhead and selected range move independently
 * of the ink, so scrubbing the example never needs another canvas draw. */
function TrackInk(){
  const ref=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const el=ref.current,draw=el?.getContext('2d');
    if(!el||!draw)return;
    draw.strokeStyle=getComputedStyle(el).color;draw.lineWidth=3;draw.lineCap='round';draw.beginPath();
    for(let x=3;x<el.width;x+=5){
      const t=x/el.width,beat=Math.abs(Math.sin(t*9.8)*Math.cos(t*4.3));
      const amplitude=2+18*beat*(.3+.7*Math.abs(Math.sin(x*1.9)));
      draw.moveTo(x,24-amplitude);draw.lineTo(x,24+amplitude);
    }
    draw.stroke();
  },[]);
  return <canvas width={670} height={48} ref={ref}/>;
}

export function TimelineArt({demo}:{demo:ScreenDemo}){
  const value=(label:RegExp)=>demo.fields.find(field=>label.test(field.label))?.value;
  const gap=value(/^(gap between alerts|gap)$/i),duration=value(/^visible duration$/i);
  if(gap&&duration){
    const ratio=parseFloat(duration)/(parseFloat(duration)+parseFloat(gap));
    return <div className="tour-time-art tour-time-delivery" style={{'--played-width':(Number.isFinite(ratio)?Math.min(88,Math.max(35,ratio*100)):70)+'%'} as CSSProperties}>
      <div className="tour-time-ruler"><span>Alert begins</span><span>Next alert</span></div>
      <div className="tour-delivery-lane"><div className="tour-delivery-alert"><MessageCircle/>{duration}</div><div className="tour-delivery-gap"><Hourglass/>{gap}</div></div>
      <div className="tour-time-readout">{demo.result}</div>
    </div>;
  }
  const start=value(/^start$/i),end=value(/^end$/i);
  const range=value(/^(interval|start \/ end|range|unused sample)$/i);
  const bounds=(range??'').match(/\d{1,2}:\d{2}(?:\.\d+)?/g);
  const latestTime=(v:string|undefined)=>v?.match(/\d{1,2}:\d{2}(?:\.\d+)?/g)?.at(-1);
  const a=latestTime(start)??bounds?.[0],b=latestTime(end)??bounds?.[1];
  const isSelection=Boolean(a&&b);
  const phrases=demo.example.match(/[^.!?/,]+[.!?/,]*/g)?.map(p=>p.trim()).filter(Boolean)??[demo.example];
  const typedWords=demo.example.split(/\s+/);
  return <div className="tour-time-art" data-selection={isSelection}>
    <div className="tour-time-ruler"><span>{isSelection?a:'Start'}</span><i/><span>{isSelection?b:'End'}</span></div>
    <div className="tour-time-lanes">
      <div className="tour-time-track"><AudioLines/><div className="tour-time-wave"><TrackInk/>{isSelection&&<div className="tour-time-selection"><i/><i/></div>}</div></div>
      <div className="tour-time-track"><span className="tour-time-icon">{isSelection?<Scissors/>:phrases.length===1?<Clapperboard/>:<Captions/>}</span>
        <div className="tour-time-cues">{isSelection?<strong className="tour-time-range">{a} – {b}</strong>:phrases.slice(0,3).map((phrase,i)=><span key={i}>{phrase}</span>)}</div></div>
      <div className="tour-time-needle"><i/></div>
    </div>
    <div className="tour-time-readout">{typedWords.map((word,i)=><span key={i} style={{'--word':i/typedWords.length} as CSSProperties}>{word}{i<typedWords.length-1?' ':''}</span>)}</div>
  </div>;
}
