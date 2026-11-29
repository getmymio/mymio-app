import {test,expect} from '@playwright/test';
import {wavBlob} from '../src/lib/audio';
import {levelMatchedPair} from '../src/lib/private-comparison-audio';

test('private level matching attenuates the louder speech and preserves source files and pauses',async()=>{
  const quiet=new Float32Array(4000),loud=new Float32Array(8000);
  quiet.fill(.12,1000,3000);
  loud.fill(.36,4000,6000);
  const a=await wavBlob(quiet,8000).arrayBuffer(),b=await wavBlob(loud,8000).arrayBuffer();
  const original=b.slice(0);
  const [unchanged,matched]=levelMatchedPair([a,b]);
  expect(unchanged).toEqual({gain:1,blob:null});
  expect(matched.gain).toBeCloseTo(1/3,3);
  const out=new DataView(await matched.blob!.arrayBuffer());
  expect(out.byteLength).toBe(b.byteLength);
  expect(out.getInt16(44+3999*2,true)).toBe(0);
  expect(out.getInt16(44+4000*2,true)).toBe(new DataView(a).getInt16(44+1000*2,true));
  expect(Buffer.from(b)).toEqual(Buffer.from(original));
});

test('private matching refuses missing or silent audio and handles inverted stereo polarity',async()=>{
  const stereo=Float32Array.from({length:4000},(_,i)=>i%2?.8:-.8);
  const a=await wavBlob(stereo,8000,2).arrayBuffer(),silence=await wavBlob(new Float32Array(4000),8000).arrayBuffer();
  expect(levelMatchedPair([a,a]).every(reading=>reading.gain===1)).toBe(true);
  expect(()=>levelMatchedPair([a,silence])).toThrow(/too quiet/);
  expect(()=>levelMatchedPair([a,new ArrayBuffer(10)])).toThrow(/PCM WAV/);
  expect(()=>levelMatchedPair([a,a.slice(0,-4)])).toThrow(/incomplete/);
});

for(const width of [1,3,4]){
  test(`private listening preserves signed peaks in ${width*8}-bit reference audio`,async()=>{
    const samples=4000,rate=8000,scale=2**(8*width-1);
    const quiet=await wavBlob(new Float32Array(samples).fill(.125),rate).arrayBuffer();
    const reference=new ArrayBuffer(44+width*samples);
    const bytes=Buffer.from(reference);
    Buffer.from(quiet,0,44).copy(bytes);
    bytes.writeUInt32LE(bytes.length-8,4);
    bytes.writeUInt32LE(rate*width,28);
    bytes.writeUInt16LE(width,32);
    bytes.writeUInt16LE(width*8,34);
    bytes.writeUInt32LE(samples*width,40);
    for(let i=0;i<samples;i++){
      const value=(i%2?-1:1)*scale/2;
      if(width===1)bytes.writeUInt8(value+128,44+i);
      else bytes.writeIntLE(value,44+i*width,width);
    }
    const [unchanged,matched]=levelMatchedPair([quiet,reference]);
    expect(unchanged.gain).toBe(1);
    expect(matched.gain).toBeCloseTo(.25,3);
    const output=Buffer.from(await matched.blob!.arrayBuffer());
    const valueAt=(index:number)=>width===1?output.readUInt8(44+index)-128:output.readIntLE(44+index*width,width);
    expect(output.length).toBe(bytes.length);
    expect(valueAt(0)/scale).toBeCloseTo(.125,3);
    expect(valueAt(1)/scale).toBeCloseTo(-.125,3);
  });
}
