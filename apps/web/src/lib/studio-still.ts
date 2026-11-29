import type {CropFocus,VideoFormat,VideoRange} from './studio-video';

type StillFormat=Exclude<VideoFormat,'channel_pair'>;
function dimensions(sw:number,sh:number,format:StillFormat){
  const scale=Math.max(1,sw/1920,sh/1920);
  if(format==='source')return [Math.max(1,Math.round(sw/scale)),Math.max(1,Math.round(sh/scale))];
  return format==='landscape'?[1280,720]:format==='vertical'?[720,1280]:[720,720];
}

function drawFrame(ctx:CanvasRenderingContext2D,video:HTMLVideoElement,crop:boolean,focus:CropFocus){
  const {width,height}=ctx.canvas,sw=video.videoWidth,sh=video.videoHeight;
  const scale=crop?Math.max(width/sw,height/sh):Math.min(width/sw,height/sh);
  const w=sw*scale,h=sh*scale;
  const x=crop&&focus==='left'?0:crop&&focus==='right'?width-w:(width-w)/2;
  const y=crop&&focus==='top'?0:crop&&focus==='bottom'?height-h:(height-h)/2;
  ctx.fillStyle='#000';ctx.fillRect(0,0,width,height);ctx.drawImage(video,x,y,w,h);
  return {x:Math.max(0,Math.ceil(x)),y:Math.max(0,Math.ceil(y)),w:Math.min(width,Math.floor(w)),h:Math.min(height,Math.floor(h))};
}

export async function savePreviewStill(video:HTMLVideoElement,name:string,format:StillFormat,crop:boolean,focus:CropFocus){
  const sw=video.videoWidth,sh=video.videoHeight;
  if(video.readyState<2||video.seeking||!sw||!sh)throw new Error('Pause on a visible frame, let it load, and try again.');
  const time=Math.round(video.currentTime*1000);
  const [width,height]=dimensions(sw,sh,format);
  const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext('2d');
  if(!ctx)throw new Error('This browser could not prepare the cover image.');
  drawFrame(ctx,video,crop,focus);
  const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/jpeg',.92));
  if(!blob)throw new Error('The browser could not save this frame. Try another frame.');
  const url=URL.createObjectURL(blob);
  const link=document.createElement('a');link.href=url;link.download=(name.replace(/\.[^.]*$/,'')||'studio')+'-'+format+'-'+time+'ms.jpg';
  link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function coverSampleTimes(ranges:VideoRange[]){
  const total=ranges.reduce((sum,r)=>sum+r.end-r.start,0);
  if(total<=0)return [];
  const count=Math.min(9,Math.max(1,Math.ceil(total/1.5)));
  return Array.from({length:count},(_,i)=>{
    let remaining=total*(i+.5)/count;
    for(const range of ranges){
      const length=range.end-range.start;
      if(remaining<length){
        const padding=Math.min(.12,length/3);
        return Math.round((range.start+Math.min(length-padding,Math.max(padding,remaining)))*1000)/1000;
      }
      remaining-=length;
    }
    return ranges.at(-1)!.start;
  });
}

export function coverFrameScore({data,width,height}:ImageData){
  if(width<3||height<3)return 0;
  const luma=new Float32Array(width*height);
  let sum=0,clipped=0;
  for(let i=0;i<luma.length;i++){
    const value=.2126*data[i*4]+.7152*data[i*4+1]+.0722*data[i*4+2];
    luma[i]=value;
    sum+=value;
    if(value<=14||value>=242)clipped++;
  }
  const average=sum/luma.length;
  if(average<25||average>230||clipped/luma.length>.9)return 0;
  let edges=0;
  for(let row=1;row<height-1;row++)for(let col=1;col<width-1;col++){
    const i=row*width+col;
    const detail=Math.abs(4*luma[i]-luma[i-width]-luma[i+width]-luma[i-1]-luma[i+1]);
    edges+=Math.min(detail,70);
  }
  return edges/((width-2)*(height-2))*(1-.65*clipped/luma.length);
}

function waitForFrame(video:HTMLVideoElement,event:'loadeddata'|'seeked',signal:AbortSignal){
  signal.throwIfAborted();
  return new Promise<void>((resolve,reject)=>{
    const clean=()=>{
      video.removeEventListener(event,ready);
      video.removeEventListener('error',broken);
      signal.removeEventListener('abort',abort);
    };
    const ready=()=>{clean();resolve();};
    const broken=()=>{clean();reject(new Error('The source could not be read. Pick a frame in the monitor or use an MP4.'));};
    const abort=()=>{clean();reject(signal.reason);};
    video.addEventListener(event,ready,{once:true});
    video.addEventListener('error',broken,{once:true});
    signal.addEventListener('abort',abort,{once:true});
  });
}

/** Rank a small, evenly distributed sample of the actual output crop. */
export async function findCoverFrame(url:string,ranges:VideoRange[],format:StillFormat,crop:boolean,focus:CropFocus,signal:AbortSignal){
  const source=document.createElement('video');
  source.crossOrigin='anonymous';
  source.preload='auto';
  source.muted=true;
  source.playsInline=true;
  const stop=AbortSignal.any([signal,AbortSignal.timeout(18000)]);
  const canvas=document.createElement('canvas');
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  if(!ctx)throw new Error('This browser could not inspect cover frames.');
  try{
    const loaded=waitForFrame(source,'loadeddata',stop);
    source.src=url;
    await loaded;
    if(!source.videoWidth||!source.videoHeight)throw new Error('This recording has no available picture to use as a cover.');
    const [w,h]=dimensions(source.videoWidth,source.videoHeight,format);
    canvas.width=Math.max(3,Math.round(144*w/Math.max(w,h)));
    canvas.height=Math.max(3,Math.round(144*h/Math.max(w,h)));
    let best:{time:number;score:number}|null=null;
    for(const time of new Set(coverSampleTimes(ranges))){
      stop.throwIfAborted();
      if(Math.abs(source.currentTime-time)>.001){
        const sought=waitForFrame(source,'seeked',stop);
        source.currentTime=time;
        await sought;
      }
      if(source.readyState<2||source.seeking)continue;
      const area=drawFrame(ctx,source,crop,focus);
      if(area.w<3||area.h<3)continue;
      const score=coverFrameScore(ctx.getImageData(area.x,area.y,area.w,area.h));
      if(score>=1.5&&(!best||score>best.score))best={time,score};
    }
    return best?.time??null;
  }finally{source.removeAttribute('src');source.load();}
}
