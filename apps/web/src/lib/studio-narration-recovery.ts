import {API} from './api';
import {durableOutputKey} from './studio-output';

const current = 'mymio-draft';
const prefix = 'yap:narration:v1:' + API + ':';
const tab = prefix + 'working';
const versions = prefix + 'copy:';
const videoId = /^[a-f0-9]{32}$/;
export const newAttachment = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join('');
export type Mix = {start:string; end:string; volume:number; burn:boolean};
export const defaultMix: Mix = {start:'0',end:'',volume:0,burn:false};

export function readMix(mix?:Partial<Mix>):Mix {
  const field=(value:unknown) => typeof value==='string' && /^-?[0-9.]{0,16}$/.test(value);
  return {
    start:field(mix?.start) ? mix!.start! : '0', end:field(mix?.end) ? mix!.end! : '',
    volume:typeof mix?.volume==='number' && mix.volume>=0 && mix.volume<=100 ? mix.volume : 0,
    burn:mix?.burn===true,
  };
}

// Files stay in IndexedDB. A revision references the same immutable file as the
// active draft until the user replaces or removes it.
function attachment<T>(id:string, action:(store:IDBObjectStore)=>IDBRequest<T>):Promise<T> {
  return new Promise((resolve,reject)=>{
    if(!videoId.test(id))return reject(new Error('Invalid attachment'));
    const request=indexedDB.open('yap-studio-narration',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('attachments');
    request.onerror=request.onblocked=()=>reject(new Error('Video storage is unavailable.'));
    request.onsuccess=()=>{
      const db=request.result;
      try {
        const tx=db.transaction('attachments','readwrite');
        const op=action(tx.objectStore('attachments'));
        tx.oncomplete=()=>resolve(op.result);
        tx.onabort=()=>reject(tx.error);
      }catch(error){reject(error)}
      finally{db.close()}
    };
  });
}
export const keepAttachment=(id:string,file:File)=>attachment(id,store=>store.put(file,id));
export async function openAttachment(id:string):Promise<File>{
  const file=await attachment(id,store=>store.get(id));
  if(!(file instanceof File)||!file.size||file.size>250*1024*1024||!(/\.(mp4|webm)$/i.test(file.name)||['video/mp4','video/webm'].includes(file.type)))throw new Error('Reattach the original MP4 or WebM.');
  await file.slice(0,1).arrayBuffer();
  return file;
}

export type DraftVersion={key:string; label:string; savedAt:number; name:string; excerpt:string};
function keys() {
  const names=[current];
  for(let i=0;i<localStorage.length;i++) {
    const key=localStorage.key(i);
    if(key?.startsWith(versions)&&videoId.test(key.slice(versions.length)))names.push(key);
  }
  return names;
}
function parse(raw:string) {
  const data=JSON.parse(raw);
  if(!data||typeof data!=='object'||Array.isArray(data))throw new Error('Cannot read this draft');
  return data;
}

function releaseUnused(raw:string|null) {
  // A saved version, main draft or concurrent editor can still own the media.
  if(!raw)return;
  try{
    const prior=parse(raw);
    if(!prior.videoId&&!prior.outputId)return;
    const refs=keys().map(key=>parse(localStorage.getItem(key)??'{}'));
    if(prior.videoId && !refs.some(v=>v.videoId===prior.videoId)){
      void attachment(prior.videoId,store=>store.delete(prior.videoId)).catch(()=>{});
    }
    if(prior.outputId && !refs.some(v=>v.outputId===prior.outputId)){
      localStorage.removeItem(durableOutputKey(prior.outputId));
    }
  }catch{/* Leave the media in place when ownership is unclear. */}
}

export class NarrationDraft {
  private key=current;
  private seen:string|null=null;
  private unreadable=false;
  private lastContent='';
  get privateCopy(){return this.key!==current}
  read(){
    const fork=sessionStorage.getItem(tab);
    if(fork?.startsWith(versions)&&videoId.test(fork.slice(versions.length))&&localStorage.getItem(fork))this.key=fork;
    this.seen=localStorage.getItem(this.key);
    this.unreadable=true;
    const data=parse(this.seen??'{}');
    // Simply opening a second tab must not claim the active draft and
    // force the original editor to branch on its next keystroke.
    const {savedAt: _savedAt, label: _label, ...content}=data;
    this.lastContent=JSON.stringify(content);
    this.unreadable=false;
    return data;
  }
  write(snapshot:object) {
    const content=JSON.stringify(snapshot);
    if(content===this.lastContent)return;
    const old=this.seen;
    const fork=this.unreadable||localStorage.getItem(this.key)!==old;
    const key=fork ? versions+newAttachment() : this.key;
    const raw=JSON.stringify({...snapshot,savedAt:Date.now(),...(key!==current?{label:'Separate working copy'}:{})});
    localStorage.setItem(key,raw);
    this.key=key;
    this.seen=raw;
    this.unreadable=false;
    this.lastContent=content;
    if(fork)sessionStorage.setItem(tab,key);
    if(!fork&&old) {
      const previous=parse(old), now=parse(raw);
      if(previous.videoId!==now.videoId||previous.outputId!==now.outputId)releaseUnused(old);
    }
  }
  snapshot(label:string){
    if(!this.seen||this.unreadable)throw new Error('Draft unavailable');
    const data=parse(this.seen);
    localStorage.setItem(versions+newAttachment(),JSON.stringify({...data,label,savedAt:Date.now()}));
  }
  list():DraftVersion[] {
    return keys().flatMap(key=>{
      if(key===this.key)return [];
      try{
        const item=parse(localStorage.getItem(key)??'{}');
        if(typeof item.script!=='string')return [];
        return [{key,name:typeof item.project==='string'&&item.project||'Untitled project',
          label:key===current?'Main draft':typeof item.label==='string'?item.label:'Saved version',
          savedAt:Number.isFinite(item.savedAt)?item.savedAt:0,excerpt:item.script.slice(0,110)}];
      }catch{return []}
    }).sort((a,b)=>b.savedAt-a.savedAt);
  }
  open(key:string) {
    if(key===this.key||!keys().includes(key))throw new Error('Refresh saved projects.');
    const source=parse(localStorage.getItem(key)??'null');
    if(typeof source.script!=='string')throw new Error('Invalid version');
    this.snapshot('Before opening a version');
    if(key===current)sessionStorage.removeItem(tab);
    else this.write(source);
  }
  delete(key:string) {
    if(key===current||key===this.key||!keys().includes(key))throw new Error('Cannot delete the current draft.');
    const raw=localStorage.getItem(key);
    localStorage.removeItem(key);
    releaseUnused(raw);
  }
}
