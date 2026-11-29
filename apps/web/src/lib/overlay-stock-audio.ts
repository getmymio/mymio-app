import {wavBlob} from './audio';

export const stockSounds = [
  {id:'bell-pair',name:'Glass bells',channel:'intro',seconds:1.35,notes:[660,880]},
  {id:'arcade-rise',name:'Arcade rise',channel:'intro',seconds:.9,notes:[392,494,587,784]},
  {id:'felt-keys',name:'Felt keys',channel:'intro',seconds:1.65,notes:[330,392,494]},
  {id:'evening-pad',name:'Evening pad',channel:'background',seconds:6,notes:[110,165,220]},
  {id:'tidal-glass',name:'Tidal glass',channel:'background',seconds:8,notes:[147,220,294]},
  {id:'lantern-room',name:'Lantern room',channel:'background',seconds:6,notes:[131,196,262,330]},
] as const;
export type StockSound=(typeof stockSounds)[number];

/** Original cues generated only when selected. Whole cycles make the ambient tracks loop cleanly. */
export function createStockSound(cue:StockSound):File {
  const rate=24000,tau=2*Math.PI,count=Math.round(rate*cue.seconds);
  const pcm=new Float32Array(count);
  const bed=cue.channel==='background';
  for(let i=0;i<count;i++){
    const t=i/rate;
    let value=0;
    for(let j=0;j<cue.notes.length;j++){
      const hz=cue.notes[j];
      if(bed){
        const swell=.6+.4*Math.cos(tau*t/cue.seconds+j);
        value+=swell*Math.sin(tau*hz*t)/cue.notes.length;
      }else{
        const elapsed=t-j*(cue.seconds*.42/Math.max(1,cue.notes.length-1));
        if(elapsed<0)continue;
        const envelope=Math.min(1,elapsed/.013)*Math.exp(-elapsed*(cue.id==='arcade-rise'?10:5));
        const tone=Math.sin(tau*hz*elapsed)+.12*Math.sin(tau*hz*2*elapsed);
        value+=envelope*tone;
      }
    }
    const end=bed?1:Math.min(1,(count-1-i)/(rate*.035));
    pcm[i]=value*(bed ? .32 : .24)*end;
  }
  return new File([wavBlob(pcm,rate)],'Mymio - '+cue.name+'.wav',{type:'audio/wav'});
}
