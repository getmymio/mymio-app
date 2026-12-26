import type {CSSProperties,ReactNode} from 'react';
import type {WorkspaceArtPhase} from './workspace-art-phase';

export type Phase = WorkspaceArtPhase;
export const ink='var(--guide-ink,#162839)', sea='var(--guide-accent,#006e61)', wash='var(--guide-wash,#d2f7eb)',
  paper='var(--guide-paper,#f7faf9)', signal='var(--guide-signal,#f17a4f)', muted='#47616b', rule='#bbd1d1';

export function Text({x,y,children,size=18,color=ink,weight=550,center=false}:{x:number;y:number;children:ReactNode;size?:number;color?:string;weight?:number;center?:boolean}){
  return <text x={x} y={y} fill={color} fontSize={size} fontWeight={weight} textAnchor={center?'middle':'start'}>{children}</text>;
}
export function Sheet({x,y,w,h,fill='white',children}:{x:number;y:number;w:number;h:number;fill?:string;children:ReactNode}){
  return <g transform={'translate('+x+' '+y+')'}><rect width={w} height={h} rx="13" fill={fill} stroke={rule}/>{children}</g>;
}
export function Press({x,y,w,children,phase}:{x:number;y:number;w:number;children:ReactNode;phase:Phase}){
  return <g transform={'translate('+x+' '+y+')'}>
    <rect width={w} height="45" rx="8" fill={phase==='result'?wash:sea}/>
    <Text x={w/2} y={29} size={18} center weight={700} color={phase==='result'?sea:'white'}>{children}</Text>
    {phase==='action'&&<g transform={'translate('+(w-22)+' 26)'}>
      <g className="sga-click"><circle r="17" stroke={signal} strokeWidth="4" fill="none"/>
        <path d="m0 0 5 28 7-9 8 11 6-4-8-11 11-1z" stroke="white" fill={ink} strokeWidth="2" strokeLinejoin="round"/>
      </g>
    </g>}
  </g>;
}
export function Tick({x,y,on=true}:{x:number;y:number;on?:boolean}){
  return <g transform={'translate('+x+' '+y+')'}><rect x="-10" y="-10" width="20" height="20" rx="5" fill={on?sea:'white'} stroke={on?sea:rule}/>
    {on&&<path d="m-5 0 4 4 7-8" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round"/>}
  </g>;
}

// A fixed illustration of the same journey at different edit points. Nested SVGs
// clip the artwork to the chosen aspect ratio, including the vertical crop.
export function Journey({x=0,y=0,w,h,frame}:{x?:number;y?:number;w:number;h:number;frame?:number}){
  return <svg x={x} y={y} width={w} height={h} viewBox="0 0 460 240" overflow="hidden" preserveAspectRatio="xMidYMid slice">
    <rect width="460" height="240" fill="#fbe7bd"/>
    <path fill="#f7d3a3" d="M0 89q53-12 90-4t104 0q110-24 266 6v70H0z"/>
    <circle className={frame===undefined?'sga-dawn':''} cx="252" cy={frame===undefined?61:84-frame*28} r="41" fill="#f68b58"/>
    <path d="M0 46h100m-65 8h83m184-7h62m-7-9h82M183 72h68" stroke="#fff9e9" strokeWidth="4" strokeLinecap="round"/>
    <path d="m0 62 37 11 21-1 35 19 26-11 57 24 61-10 36 12 41-23 13 3 45-21 25 9 63-28v117H0z" fill="#adc9bc"/>
    {Array.from({length:23},(_,i)=>{
      const top=78+(i*19%30);
      return <g key={i} transform={'translate('+20*i+' '+top+')'}>
        <path d="M0 56V0h17v56" fill={i%2?'#7baba2':'#629c98'}/>
        <path d="M4 6h3m3 0h3M4 13h3m3 0h3" stroke="#e9dec0" strokeWidth="3"/>
      </g>;
    })}
    <path d="M170 103V54h4V33h3v21h6v47m-38 8V80h19v29m146 6V74h28v41" fill="#4a7b7c"/>
    <g fill="none" stroke={ink} strokeWidth="2" strokeLinecap="round">
      <path d="M86 30q7-3 12 4 2-7 10-7m-33 13q4-2 8 3 2-5 7-5m191-15q5-2 10 4 3-7 9-7"/>
    </g>
    <rect y="149" width="460" height="91" fill="#80c9c3"/>
    <path d="M0 161h460m-411 16h82m-65 6h96m178 11h121M296 219h129m-281-12h56" stroke="#559e9e" strokeWidth="5"/>
    <path d="M212 158h69m-82 8h61m-31 8h61m-85 9h51m-22 8h31m-59 14h37m-7 9h47m-55 12h24" stroke="#f9d9ab" strokeWidth="4" strokeLinecap="round"/>
    <path d="M0 142h460v36q-12-18-36-18-35 0-35 37h-16q0-37-45-37t-45 37h-16q0-37-45-37t-45 37h-16q0-37-45-37t-45 37H55q0-37-55-37z" fill="#295362"/>
    <g stroke={ink} fill="none"><path d="M0 105h460M32 144V98m146 46V98m146 46V98m-146 10 19 13" strokeWidth="2"/></g>
    <g className={frame===undefined?'sga-train':''} transform={frame===undefined?undefined:'translate('+(-122+frame*272)+' 0)'}>
      {[0,98,196].map(i=><g key={i} transform={'translate('+i+' 113)'}>
        <path d={i===196?'M0 28V4Q0 0 5 0h70l25 18q6 10-5 10z':'M0 28V5Q0 0 4 0H92q4 0 4 5v23z'} fill="#fff9e8"/>
        <path d="M0 23h96" stroke={signal} strokeWidth="6"/>
        <path d="M5 11h65" stroke={ink} strokeDasharray="13 4" strokeWidth="10"/>
        {i===196?<path d="m74 4 14 12H74z" fill={ink}/>:<path d="M80 5v21" stroke={signal} strokeWidth="11"/>}
      </g>)}
    </g>
    <path d="M0 142h460" stroke={ink} strokeWidth="5"/>
    <path d="M0 111q57 2 49 47 37-6 49 41 54-13 82 41H0zm460 16q-41 8-37 41-39 0-50 38-57-6-78 34h165z" fill="#21505a"/>
    <path d="M0 140q31 21 34 45 36-5 38 27 45-5 72 28H0zm460 26q-38 23-36 45-45-22-56 29h92z" fill={ink}/>
  </svg>;
}

export function Voice({x,y,r=32}:{x:number;y:number;r?:number}){
  return <g transform={'translate('+x+' '+y+') scale('+r/40+')'}>
    <circle r="40" fill="#ffdfb7"/>
    <path d="M-28 30Q-23 9-3 10q20 0 31 20Q0 51-28 30" fill={sea}/>
    <path d="M-18-2v-16l26-6 10 12-4 14q0 9-9 10v6q-10 5-16-3l1-9" fill="#bf724f"/>
    <path d="M-14 7Q-30-5-23-18q-2-13 12-11 16-11 30 3 16 20-17 12L-7-6q-9-6-7 2" fill={ink}/>
    <path d="M-21-9c0-27 40-28 40-3m-37 8q0 15 20 14" stroke={ink} strokeWidth="3" fill="none"/>
    <rect x="-25" y="-10" width="11" height="19" rx="5" fill={signal}/><circle cx="8" cy="-6" r="2" fill={ink}/>
  </g>;
}
export function Wave({x,y,w,h,color=sea,seed=0}:{x:number;y:number;w:number;h:number;color?:string;seed?:number}){
  const count=Math.floor(w/5);
  const bars=Array.from({length:count},(_,i)=>{
    const t=i+seed;
    const amp=1+Math.round((h/2-2)*Math.abs(Math.sin(t*.165)*Math.cos(t*.71)*(.72+.28*Math.sin(t*1.17))));
    return 'M'+(i*5+2)+' '+(-amp)+'v'+2*amp;
  });
  return <path transform={'translate('+x+' '+y+')'} d={bars.join('')} fill="none" stroke={color} strokeWidth="3.3" strokeLinecap="round"/>;
}
export function Head({x,y,w,h}:{x:number;y:number;w:number;h:number}){
  return <g transform={'translate('+x+' '+y+')'}><g className="sga-head" style={{'--travel':w+'px'} as CSSProperties}>
    <path d={'M0 0v'+h} stroke={signal} strokeWidth="3"/><path d="M-7-5H7V3L0 10-7 3z" fill={signal}/>
  </g></g>;
}
export function Reels({x,y,w=838}:{x:number;y:number;w?:number}){
  return <g transform={'translate('+x+' '+y+')'}>
    {Array.from({length:9},(_,i)=><Journey key={i} x={i*w/9} w={w/9-2} h={47} frame={i/8}/>)}
    <rect y="51" width={w-2} height="32" rx="4" fill={wash}/><Wave x={4} y={67} w={w-10} h={30}/>
  </g>;
}
