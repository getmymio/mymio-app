'use client';

import {useEffect, useRef, useState} from 'react';
import {api} from '@/lib/api';

export const lensRoot='/api/chat-lens';
export const lensHeaders={'X-Mymio-Chat-Lens':'1'};
export const lensPlatforms={twitch:'Twitch',youtube:'YouTube',kick:'Kick'} as const;
export const lensLanguages={auto:'Automatic',en:'English',pl:'Polish',de:'German',fr:'French',it:'Italian',sv:'Swedish',es:'Spanish'} as const;
export type LensPlatform=keyof typeof lensPlatforms;
export type LensLanguage=keyof typeof lensLanguages;
export type LensMode='browser'|'connected'|'paste';
export type LensChannel={platform:LensPlatform;channel:string};
export type LensMessage={id:string;user:string;text:string;role?:'viewer'|'moderator'|'broadcaster';timestamp?:string;platform?:LensPlatform;channel?:string;sequence?:number};
export type LensSource={messages:LensMessage[];cursor:number;status:'waiting'|'reading'|'stopped';platform?:LensPlatform;channel?:string;capability?:string;channels?:LensChannel[]};
export type LensModel={id:string;name:string;installed:boolean;languages?:string[]};
export type LensConfig={models:LensModel[];recommended_model_id?:string|null;language?:LensLanguage;runtime_available:boolean};
type LensHighlight={id:string;reason:string;priority:number};
type LensRanking={highlights:LensHighlight[];mode:'ai'|'rules';message?:string;model_id?:string};
export type LensResult=LensHighlight & {row:LensMessage};
export type LensSettings={username:string;keywords:string;language:LensLanguage;model:string};
const preferencesKey='mymio:chat-lens:v1:focus';
const queueLimit=72;

export const emptyLensSettings:LensSettings={username:'',keywords:'',language:'auto',model:''};

export function lensKeywords(value:string){
  return [...new Set(value.split(/[,\n]/u).map(item=>item.trim().slice(0,80)).filter(Boolean))].slice(0,20);
}

export function readLensSettings():LensSettings {
  try{
    const value=JSON.parse(localStorage.getItem(preferencesKey)??'null');
    if(!value||typeof value.username!=='string'||typeof value.keywords!=='string'||typeof value.model!=='string'||!Object.hasOwn(lensLanguages,value.language))return emptyLensSettings;
    return {username:value.username.slice(0,64),keywords:value.keywords.slice(0,800),language:value.language,model:value.model.slice(0,100)};
  }catch{return emptyLensSettings;}
}

export function saveLensSettings(settings:LensSettings){
  try{localStorage.setItem(preferencesKey,JSON.stringify(settings));}catch{/* The current tab can still use these settings. */}
}

function personalWeight(row:LensMessage,settings:LensSettings){
  const text=row.text.toLowerCase();
  const user=settings.username.trim().replace(/^@/,'').toLowerCase();
  if(user&&text.includes('@'+user))return 3;
  if(row.role==='broadcaster'||row.role==='moderator')return 2;
  return lensKeywords(settings.keywords).some(word=>text.includes(word.toLowerCase()))?1:0;
}

function cleanMessage(row:LensMessage):LensMessage {
  return {id:row.id.slice(0,100),user:row.user.slice(0,80),text:row.text.slice(0,500),role:row.role,timestamp:row.timestamp?.slice(0,64)};
}

export function pastedMessages(value:string){
  return value.split(/\r?\n/u).map(line=>line.trim()).filter(Boolean).slice(-160).map((line,index):LensMessage=>{
    const parts=/^([^:\n]{1,48}):\s+(.+)$/u.exec(line);
    return {id:`paste-${index}`,user:parts?.[1]??'Viewer',text:(parts?.[2]??line).slice(0,500)};
  });
}

export function useLensFeed(mode:LensMode,target:LensChannel|null,settings:LensSettings,paused:boolean){
  const [source,setSource]=useState<LensSource|null>(null);
  const [sourceError,setSourceError]=useState('');
  const [rankingError,setRankingError]=useState('');
  const [messages,setMessages]=useState<LensMessage[]>([]);
  const [results,setResults]=useState<LensResult[]>([]);
  const [ranking,setRanking]=useState<LensRanking|null>(null);
  const [running,setRunning]=useState(false);
  const [skipped,setSkipped]=useState(0);
  const [revision,signalQueue]=useState(0);
  const [sourceRevision,refreshSource]=useState(0);
  const pending=useRef<LensMessage[]>([]);
  const recent=useRef<LensMessage[]>([]);
  const known=useRef(new Set<string>());
  const cursor=useRef(0);
  const epoch=useRef(0);
  const operation=useRef<{controller:AbortController;batch:LensMessage[]} | null>(null);
  const sourceOperation=useRef<AbortController|null>(null);
  const mounted=useRef(false);
  const currentSettings=useRef(settings);
  currentSettings.current=settings;

  function enqueue(rows:LensMessage[]){
    const items=[...pending.current,...rows];
    if(items.length>queueLimit){
      const selected=items.map((row,index)=>({row,index,weight:personalWeight(row,currentSettings.current)}))
        .sort((a,b)=>b.weight-a.weight||b.index-a.index).slice(0,queueLimit).sort((a,b)=>a.index-b.index);
      pending.current=selected.map(item=>item.row);
      setSkipped(value=>value+items.length-selected.length);
    }else pending.current=items;
    if(rows.length)signalQueue(value=>value+1);
  }

  function add(rows:LensMessage[]){
    const unique:LensMessage[]=[];
    for(const row of rows){
      if(typeof row.id!=='string'||typeof row.text!=='string'||typeof row.user!=='string'||known.current.has(row.id))continue;
      known.current.add(row.id);
      unique.push(row);
    }
    if(!unique.length)return;
    unique.sort((a,b)=>(a.sequence??0)-(b.sequence??0));
    if(known.current.size>480)known.current=new Set([...known.current].slice(-360));
    recent.current=[...unique.toReversed(),...recent.current].slice(0,120);
    setMessages(recent.current);
    enqueue(unique);
  }

  function reset(clearCursor=false){
    epoch.current++;
    operation.current?.controller.abort();
    operation.current=null;
    sourceOperation.current?.abort();
    pending.current=[];
    recent.current=[];
    known.current.clear();
    if(clearCursor)cursor.current=0;
    setRunning(false);
    setMessages([]);
    setResults([]);
    setSkipped(0);
    setRanking(null);
    setRankingError('');
  }

  function replace(rows:LensMessage[]){reset();add(rows);}

  function recheck(){
    if(!recent.current.length)return;
    const rows=[...recent.current].reverse();
    reset();
    add(rows);
  }

  useEffect(()=>{
    mounted.current=true;
    return ()=>{mounted.current=false;operation.current?.controller.abort();sourceOperation.current?.abort();};
  },[]);

  useEffect(()=>{
    if(!paused||!operation.current)return;
    const active=operation.current;
    operation.current=null;
    active.controller.abort();
    const queued=pending.current;
    pending.current=[];
    enqueue([...active.batch,...queued]);
    setRunning(false);
  },[paused]);

  const platform=target?.platform;
  const channel=target?.channel;
  useEffect(()=>{
    if(mode==='paste'||paused)return;
    let active=true;
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function tick(){
      const controller=new AbortController();
      sourceOperation.current=controller;
      const position=epoch.current;
      let interval=2400;
      try{
        const query=new URLSearchParams({after:String(cursor.current),mode});
        if(mode==='connected'&&platform&&channel){query.set('platform',platform);query.set('channel',channel);}
        const result=await api<LensSource>(`${lensRoot}/source?${query}`,{cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(4500)])});
        if(!active||controller.signal.aborted)return;
        setSource(result);
        setSourceError('');
        interval=result.status==='reading'?1050:2400;
        if(position===epoch.current){
          cursor.current=result.cursor;
          add(result.messages??[]);
        }
      }catch(error){
        if(active&&!controller.signal.aborted)setSourceError(error instanceof Error?error.message:'Could not read the source.');
      }finally{
        if(sourceOperation.current===controller)sourceOperation.current=null;
        if(active)timer=setTimeout(()=>void tick(),interval);
      }
    }
    const onVisibility=()=>{
      if(document.visibilityState==='visible'&&!sourceOperation.current){clearTimeout(timer);void tick();}
    };
    void tick();
    document.addEventListener('visibilitychange',onVisibility);
    return ()=>{active=false;clearTimeout(timer);document.removeEventListener('visibilitychange',onVisibility);sourceOperation.current?.abort();};
  },[mode,paused,platform,channel,sourceRevision]);

  useEffect(()=>{
    if(paused||operation.current||!pending.current.length)return;
    const timer=setTimeout(()=>{
      if(!mounted.current||operation.current||!pending.current.length)return;
      const batch=pending.current.splice(0,24);
      const controller=new AbortController();
      const active={controller,batch};
      const position=epoch.current;
      const config=currentSettings.current;
      operation.current=active;
      setRunning(true);
      setRankingError('');
      const payload={messages:batch.map(cleanMessage),username:config.username.trim(),keywords:lensKeywords(config.keywords),language:config.language,
        ...(config.model?{model_id:config.model}:{})};
      void api<LensRanking>(`${lensRoot}/rank`,{method:'POST',headers:lensHeaders,body:JSON.stringify(payload),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(22000)])})
        .then(value=>{
          if(!mounted.current||controller.signal.aborted||position!==epoch.current)return;
          setRanking(value);
          const lookup=new Map(value.highlights.map(hit=>[hit.id,hit]));
          const hits=batch.toReversed().flatMap(row=>{
            const hit=lookup.get(row.id.slice(0,100));
            return hit?[{...hit,row}]:[];
          });
          if(hits.length)setResults(current=>[...hits,...current.filter(row=>!lookup.has(row.id))].slice(0,48));
        }).catch(error=>{
          if(mounted.current&&!controller.signal.aborted&&position===epoch.current)setRankingError(error instanceof Error?error.message:'Could not highlight this batch.');
        }).finally(()=>{
          if(operation.current!==active)return;
          operation.current=null;
          if(!mounted.current||position!==epoch.current)return;
          setRunning(false);
          signalQueue(value=>value+1);
        });
    },260);
    return ()=>clearTimeout(timer);
  },[revision,paused]);

  return {source,sourceError,rankingError,ranking,messages,results,running,skipped,reset,replace,recheck,
    refresh:()=>refreshSource(value=>value+1),resetSource:()=>{setSource(null);setSourceError('');}};
}
