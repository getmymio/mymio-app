export function wavBlob(samples: Float32Array, rate: number, channels: 1|2 = 1) {
  const buffer = new ArrayBuffer(44 + samples.length * 2); const view = new DataView(buffer);
  const string = (at:number, value:string) => { for(let i=0;i<value.length;i++) view.setUint8(at+i,value.charCodeAt(i)); };
  string(0,'RIFF');view.setUint32(4,36+samples.length*2,true);string(8,'WAVE');string(12,'fmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,channels,true);view.setUint32(24,rate,true);view.setUint32(28,rate*channels*2,true);view.setUint16(32,channels*2,true);view.setUint16(34,16,true);string(36,'data');view.setUint32(40,samples.length*2,true);
  for(let i=0;i<samples.length;i++){ const x = Math.max(-1,Math.min(1,samples[i]));view.setInt16(44+i*2,x<0?x*32768:x*32767,true); } return new Blob([buffer],{type:'audio/wav'});
}
export type Recording = (() => Promise<Blob>) & { setGain: (gain: number) => void };
// Each consumer can run under its own base path without the compatibility
// app's /capture-worklet.js. The processor is entirely local, auditable source.
const CAPTURE_PROCESSOR=`class MymioCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channels=inputs[0];
    if(channels?.length){
      const frames=channels[0].length,count=Math.min(2,channels.length);
      const samples=new Float32Array(frames*count);
      for(let i=0;i<frames;i++)for(let c=0;c<count;c++)samples[i*count+c]=channels[c][i];
      this.port.postMessage({samples,channels:count},[samples.buffer]);
    }
    return true;
  }
}
registerProcessor('mymio-capture',MymioCapture);`;
export async function startRecording(gain: number, onLevel: (level: number) => void): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone recording needs a browser on localhost or HTTPS. You can also upload a WAV recording.');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, autoGainControl: false, noiseSuppression: false } });
  let context: AudioContext | undefined;
  try {
    context = new AudioContext();
    const activeContext = context;
    const chunks: {samples:Float32Array;channels:1|2}[] = [];
    const moduleUrl=URL.createObjectURL(new Blob([CAPTURE_PROCESSOR],{type:'text/javascript'}));
    try{await activeContext.audioWorklet.addModule(moduleUrl);}finally{URL.revokeObjectURL(moduleUrl);}
    const source = activeContext.createMediaStreamSource(stream);
    const input = activeContext.createGain();
    input.gain.value = gain;
    const recorder = new AudioWorkletNode(activeContext, 'mymio-capture');
    source.connect(input).connect(recorder);
    recorder.connect(activeContext.destination);
    recorder.port.onmessage = ({ data }: { data: {samples:Float32Array;channels:1|2} }) => {
      chunks.push(data);
      let sum = 0;
      for (const value of data.samples) sum += value * value;
      onLevel(Math.sqrt(sum / data.samples.length));
    };
    await activeContext.resume();
    let stopped: Promise<Blob> | null = null;
    const stop = () => stopped ??= (async () => {
      recorder.port.onmessage = null;
      recorder.disconnect(); input.disconnect(); source.disconnect();
      stream.getTracks().forEach(track => track.stop());
      await activeContext.close();
      const channels = chunks.some(chunk=>chunk.channels===2) ? 2 : 1;
      const all = new Float32Array(chunks.reduce((sum, chunk) => sum + chunk.samples.length / chunk.channels, 0) * channels);
      let offset = 0;
      for (const chunk of chunks) {
        if(chunk.channels===channels){all.set(chunk.samples,offset);offset+=chunk.samples.length;}
        else for(const value of chunk.samples){all[offset++]=value; all[offset++]=value;}
      }
      return wavBlob(all, activeContext.sampleRate,channels);
    })();
    return Object.assign(stop, { setGain: (value: number) => {
      if (!stopped) input.gain.setTargetAtTime(Math.max(0, Math.min(4, value)), activeContext.currentTime, 0.015);
    } });
  } catch (error) {
    stream.getTracks().forEach(track => track.stop());
    if (context && context.state !== 'closed') await context.close();
    throw error;
  }
}
