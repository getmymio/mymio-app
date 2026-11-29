import {test,expect} from '@playwright/test';
import {readStudioOutput,saveStudioOutput,studioFingerprint,STUDIO_OUTPUT_KEY} from '../src/lib/studio-output';

class MemoryStorage implements Storage{
  private values=new Map<string,string>();
  get length(){return this.values.size;}
  clear(){this.values.clear();}
  getItem(key:string){return this.values.get(key)??null;}
  key(index:number){return [...this.values.keys()][index]??null;}
  removeItem(key:string){this.values.delete(key);}
  setItem(key:string,value:string){this.values.set(key,String(value));}
}
const clip={id:'saved-audio',audio_url:'/api/audio/saved-audio.wav',duration:2.5,sample_rate:24000};
const timeline={...clip,blocks:[{id:'cue-1',text:'Cześć! 👩🏽‍💻',start:0,end:2.5}],srt_url:'/api/audio/saved-audio.srt',vtt_url:'/api/audio/saved-audio.vtt'};
let previous:PropertyDescriptor|undefined;
test.beforeEach(()=>{previous=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:new MemoryStorage()});});
test.afterEach(()=>{if(previous)Object.defineProperty(globalThis,'sessionStorage',previous);else Reflect.deleteProperty(globalThis,'sessionStorage');});

test('clip and aligned timeline recovery keep the original measured timings and Unicode',()=>{
  expect(saveStudioOutput('same-settings','clip',clip)).toBe(true);
  expect(readStudioOutput()?.output).toEqual(clip);
  expect(saveStudioOutput('same-settings','timeline',timeline)).toBe(true);
  expect(readStudioOutput()?.output).toEqual(timeline);
});

test('corrupt, foreign or incomplete stored results cannot become a recovered audio source',()=>{
  const valid={version:1,fingerprint:'same-settings',kind:'timeline',output:timeline};
  const candidates:unknown[]=[null,[],{}, {...valid,version:2},{...valid,kind:'video'},
    {...valid,output:{...timeline,audio_url:'https://example.invalid/audio.wav'}},
    {...valid,output:{...timeline,id:'../outside'}},
    {...valid,output:{...timeline,audio_url:'/api/audio/another.wav'}},
    {...valid,output:{...timeline,duration:0}},
    {...valid,output:{...timeline,sample_rate:0}},
    {...valid,output:{...timeline,srt_url:'https://example.invalid/subtitles.srt'}},
    {...valid,output:{...timeline,blocks:null}},
    {...valid,output:{...timeline,blocks:[{id:'bad',text:'Keep',start:2,end:1}]}},
    {...valid,output:{...timeline,blocks:[{id:'bad',text:'Keep',start:0,end:200}]}},
    {...valid,output:{...timeline,blocks:Array.from({length:101},()=>timeline.blocks[0])}},
  ];
  for(const candidate of candidates){sessionStorage.setItem(STUDIO_OUTPUT_KEY,JSON.stringify(candidate));expect(readStudioOutput(),JSON.stringify(candidate)).toBeNull();}
  for(const raw of ['{invalid','x'.repeat(750001)]){sessionStorage.setItem(STUDIO_OUTPUT_KEY,raw);expect(readStudioOutput()).toBeNull();}
});

test('blocked browser storage fails safely without deleting a previous completed result',()=>{
  saveStudioOutput('original','clip',clip);const retained=sessionStorage.getItem(STUDIO_OUTPUT_KEY);
  sessionStorage.setItem=()=>{throw new DOMException('Storage full','QuotaExceededError');};
  expect(saveStudioOutput('new-settings','clip',{...clip,id:'new-audio',audio_url:'/api/audio/new-audio.wav'})).toBe(false);
  expect(sessionStorage.getItem(STUDIO_OUTPUT_KEY)).toBe(retained);
  sessionStorage.getItem=()=>{throw new DOMException('Site data blocked','SecurityError');};
  expect(readStudioOutput()).toBeNull();
});

test('render identity ignores object key order but changes for words, voice and delivery',()=>{
  const first={script:'Cześć!',voice:'polish',generation:{seed:7,language_id:'pl'},delivery:{pace:'normal',emotion:'happy'}};
  const reordered={delivery:{emotion:'happy',pace:'normal'},generation:{language_id:'pl',seed:7},voice:'polish',script:'Cześć!'};
  expect(studioFingerprint(first)).toBe(studioFingerprint(reordered));
  for(const changed of [{...first,script:'Czesc!'},{...first,voice:'another'},{...first,generation:{seed:8,language_id:'pl'}},{...first,delivery:{pace:'slow',emotion:'happy'}}])expect(studioFingerprint(changed)).not.toBe(studioFingerprint(first));
});
