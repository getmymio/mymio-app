import {wavBlob} from './audio';

type Channel='intro'|'background';
const MiB=1024*1024;

/** Only read the container header. Heart validates the complete file on upload. */
async function pcmDuration(file:File){
  const bytes=new DataView(await file.slice(0,65536).arrayBuffer());
  if(bytes.byteLength<44||bytes.getUint32(0)!==0x52494646||bytes.getUint32(8)!==0x57415645)return;
  let bytesPerSecond=0,frameBytes=0;
  for(let at=12;at+8<=bytes.byteLength;){
    const id=bytes.getUint32(at),size=bytes.getUint32(at+4,true),start=at+8;
    if(start+size>file.size)return;
    if(id===0x666d7420){
      if(size<16||start+16>bytes.byteLength||bytes.getUint16(start,true)!==1)return;
      const channels=bytes.getUint16(start+2,true),rate=bytes.getUint32(start+4,true),bits=bytes.getUint16(start+14,true);
      if(![1,2].includes(channels)||![8,16,24,32].includes(bits)||rate<8000||rate>96000)return;
      frameBytes=channels*bits/8;
      bytesPerSecond=rate*frameBytes;
      if(bytes.getUint16(start+12,true)!==frameBytes||bytes.getUint32(start+8,true)!==bytesPerSecond)return;
    }else if(id===0x64617461&&bytesPerSecond&&size>0&&size%frameBytes===0)return size/bytesPerSecond;
    at=start+size+(size%2);
  }
}

async function readDuration(file:File,signal:AbortSignal){
  const url=URL.createObjectURL(file),probe=new Audio();probe.preload='metadata';
  let timer=0;
  let abort:()=>void=()=>{};
  try{
    return await new Promise<number>((resolve,reject)=>{
      abort=()=>reject(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
      if(signal.aborted){abort();return;}
      timer=window.setTimeout(()=>reject(new Error('The audio length could not be read. Try a WAV file.')),8000);
      probe.onloadedmetadata=()=>resolve(probe.duration);
      probe.onerror=()=>reject(new Error('This audio format could not be opened. Try WAV, MP3, M4A or Ogg.'));
      probe.src=url;
    });
  }finally{
    window.clearTimeout(timer);signal.removeEventListener('abort',abort);
    probe.onloadedmetadata=null;probe.onerror=null;probe.removeAttribute('src');probe.load();URL.revokeObjectURL(url);
  }
}

export async function prepareOverlayAudio(file:File,channel:Channel,signal:AbortSignal){
  const seconds=channel==='intro'?10:120;
  if(!file.size||file.size>24*MiB)throw new Error('Choose an audio file up to 24 MB.');
  signal.throwIfAborted();
  const pcm=await pcmDuration(file);
  signal.throwIfAborted();
  const duration=pcm??await readDuration(file,signal);
  if(!Number.isFinite(duration)||duration<=0||duration>seconds+(pcm===undefined ? .05 : 0))
    throw new Error(`Choose a ${channel==='intro'?'sound':'track'} up to ${seconds} seconds long.`);
  if(pcm!==undefined&&file.size<=(channel==='intro'?4:24)*MiB)return file;

  // Use the broadcast sample rate. Surround uploads get a speaker-aware stereo mix.
  const source=await file.arrayBuffer();
  signal.throwIfAborted();
  const decoder=new OfflineAudioContext(2,1,48000);
  let audio=await decoder.decodeAudioData(source);
  signal.throwIfAborted();
  if(audio.duration>seconds||!audio.length)throw new Error(`Choose a recording up to ${seconds} seconds long.`);
  if(audio.numberOfChannels>2){
    const renderer=new OfflineAudioContext(2,audio.length,audio.sampleRate);
    const input=renderer.createBufferSource();input.buffer=audio;input.connect(renderer.destination);input.start();
    audio=await renderer.startRendering();
    signal.throwIfAborted();
  }
  const left=audio.getChannelData(0);
  if(audio.numberOfChannels===1)return wavBlob(left,audio.sampleRate);
  const right=audio.getChannelData(1),samples=new Float32Array(left.length*2);
  for(let i=0;i<left.length;i++){samples[i*2]=left[i];samples[i*2+1]=right[i];}
  return wavBlob(samples,audio.sampleRate,2);
}
