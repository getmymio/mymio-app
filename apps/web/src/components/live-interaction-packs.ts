import {api,mediaUrl,saveFile} from '@/lib/api';
import {interactionHeaders,interactionPath,type InteractionSettings,type Layer} from './live-interactions-types';

const artworkPattern=/^\/api\/production\/interactions\/media\/[a-f0-9]{32}\.(png|jpg|webp|gif)$/;
const types:Record<string,string>={png:'image/png',jpg:'image/jpeg',webp:'image/webp',gif:'image/gif'};
const artworkLimit=12*1024*1024;
const fileLimit=8*1024*1024;
export const interactionPackLimit=17*1024*1024;
type Artwork={src:string;data:string};

function artworkPaths(layers:Layer[]){
  return [...new Set(layers.flatMap(layer=>layer.src&&artworkPattern.test(layer.src)?[layer.src]:[]))];
}

async function fetchArtwork(src:string){
  const response=await fetch(mediaUrl(src),{cache:'no-store',signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw new Error('Find and replace the missing artwork in Scene & motion.');
  return response.blob();
}

function encode(blob:Blob){
  return new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror=()=>reject(new Error('Artwork could not be saved into the pack.'));
    reader.readAsDataURL(blob);
  });
}

export async function exportInteractionPack(settings:InteractionSettings){
  let size=0;
  const artwork:Artwork[]=[];
  for(const src of artworkPaths(settings.layers)){
    const file=await fetchArtwork(src);
    size+=file.size;
    if(file.size>fileLimit||size>artworkLimit)throw new Error('Keep total artwork under 12 MB to export this pack.');
    artwork.push({src,data:await encode(file)});
  }
  saveFile('mymio-interactions.json',JSON.stringify({version:1,layers:settings.layers,recipes:settings.recipes,artwork},null,2),'application/json');
}

export async function restoreInteractionArtwork(layers:Layer[],input:unknown):Promise<Layer[]>{
  const paths=artworkPaths(layers);
  if(!paths.length)return layers;
  if(input!==undefined&&!Array.isArray(input))throw new Error('The artwork list in this pack is damaged.');
  const entries=new Map<string,string>();
  let encodedSize=0;
  for(const entry of input??[]){
    if(!entry||typeof entry.src!=='string'||!artworkPattern.test(entry.src)||
      typeof entry.data!=='string'||entry.data.length>Math.ceil(fileLimit/3)*4||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(entry.data)||entries.has(entry.src))throw new Error('The pack contains invalid artwork.');
    if(!paths.includes(entry.src))continue;
    encodedSize+=entry.data.length;
    if(encodedSize>Math.ceil(artworkLimit/3)*4)throw new Error('The pack artwork exceeds 12 MB.');
    entries.set(entry.src,entry.data);
  }
  const replacements=new Map<string,string>();
  for(const src of paths){
    const data=entries.get(src);
    if(!data){await fetchArtwork(src);continue;}
    const response=await fetch(`data:${types[artworkPattern.exec(src)![1]]};base64,${data}`);
    const body=new FormData();
    body.append('file',await response.blob(),src.split('/').at(-1));
    const result=await api<{src:string}>(interactionPath+'/media',{method:'POST',headers:interactionHeaders,body,
      signal:AbortSignal.timeout(12000)});
    replacements.set(src,result.src);
  }
  return layers.map(layer=>layer.src&&replacements.has(layer.src)?{...layer,src:replacements.get(layer.src)}:layer);
}
