// References can be 8/16/24/32-bit PCM. Attenuate on the original sample grid.
type Reading = {data: DataView; start:number; bytes:number; width:number; level:number};

function pcmValue(data:DataView,at:number,width:number){
  if(width===1)return data.getUint8(at)-128;
  if(width===2)return data.getInt16(at,true);
  if(width===4)return data.getInt32(at,true);
  return (data.getUint16(at,true)|(data.getInt8(at+2)<<16));
}
function inspectPcm(buffer:ArrayBuffer):Reading{
  const data=new DataView(buffer);
  const fourCC=(at:number)=>String.fromCharCode(...new Uint8Array(buffer,at,4));
  if(data.byteLength<44||fourCC(0)!=='RIFF'||fourCC(8)!=='WAVE')throw new Error('Matching needs two PCM WAV readings.');
  let channels=0,rate=0,start=-1,bytes=0,width=0;
  for(let offset=12;offset+8<=data.byteLength;){
    const chunk=fourCC(offset),length=data.getUint32(offset+4,true),body=offset+8;
    if(length>data.byteLength-body)throw new Error('A reading is incomplete. Generate the pair again.');
    if(chunk==='fmt '){
      if(length<16||data.getUint16(body,true)!==1)throw new Error('Matching needs PCM WAV readings.');
      width=data.getUint16(body+14,true)/8;
      if(![1,2,3,4].includes(width))throw new Error('Matching needs an 8–32 bit PCM recording.');
      channels=data.getUint16(body+2,true);rate=data.getUint32(body+4,true);
    }else if(chunk==='data'){start=body;bytes=length;}
    offset=body+length+(length%2);
  }
  if(start<0||!channels||!rate||!bytes||bytes%(width*channels))throw new Error('A reading has no usable audio.');
  const windowBytes=Math.max(1,Math.round(rate*0.05))*width*channels;
  const scale=2**(width*8-1);
  const windows:{energy:number;count:number}[]=[];
  let loudest=0;
  for(let pos=start;pos<start+bytes;pos+=windowBytes){
    const end=Math.min(pos+windowBytes,start+bytes);
    let energy=0,count=0;
    for(let at=pos;at<end;at+=width*channels){
      let frameEnergy=0;
      for(let ch=0;ch<channels;ch++)frameEnergy+=(pcmValue(data,at+ch*width,width)/scale)**2;
      if(frameEnergy){energy+=frameEnergy;count+=channels;}
    }
    if(count){loudest=Math.max(loudest,energy/count);windows.push({energy,count});}
  }
  // Ignore silences and very quiet tails when comparing active speech RMS.
  const floor=Math.max(1e-7,loudest*10**(-35/10));
  let energy=0,count=0;
  for(const window of windows)if(window.energy/window.count>=floor){energy+=window.energy;count+=window.count;}
  if(!count)throw new Error('One reading is too quiet to match reliably. Listen at its original level.');
  return {data,start,bytes,width,level:Math.sqrt(energy/count)};
}

export function levelMatchedPair(buffers:[ArrayBuffer,ArrayBuffer]){
  const readings=buffers.map(inspectPcm);
  const target=Math.min(...readings.map(reading=>reading.level));
  return readings.map(({data,start,bytes,width,level},index)=>{
    const gain=Math.min(1,target/level);
    if(gain===1)return {gain,blob:null};
    const copy=buffers[index].slice(0),output=new DataView(copy);
    for(let at=start;at<start+bytes;at+=width){
      const value=Math.round(pcmValue(data,at,width)*gain);
      if(width===1)output.setUint8(at,value+128);
      else if(width===2)output.setInt16(at,value,true);
      else if(width===4)output.setInt32(at,value,true);
      else{output.setUint16(at,value&65535,true);output.setInt8(at+2,value>>16);}
    }
    return {gain,blob:new Blob([copy],{type:'audio/wav'})};
  });
}
