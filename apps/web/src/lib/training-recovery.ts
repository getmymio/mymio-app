'use client';
import {useEffect,useRef,useState} from 'react';
import {API,api} from './api';

export type TrainingPayload={reserve_evaluation_sentence?:boolean;name:string;checkpoint_id:string;reference_ids:string[];dataset_ids:string[];epochs:number;language_id?:string|null;lora_r?:number;lora_alpha?:number;lora_dropout?:number;learning_rate?:number};
export type TrainingFile={name:string;size:number;type:string;last_modified:number};
export type ImportPayload={name:string;mode:'aligned'|'clip';transcript:string;file:TrainingFile;manifest:TrainingFile|null;language_id?:string|null};
type Receipt<P>={version:1;request_id:string;created_at:number;payload:P};
type Resource={id:string;request_id?:string;kind?:string;clip_count?:number;clips?:unknown[]};
export const trainingReceiptKey=(kind:'import'|'training')=>`mymio:training-request:v1:${kind}:${API}`;
export const trainingFile=(file:File):TrainingFile=>({name:file.name,size:file.size,type:file.type,last_modified:file.lastModified});
export const sameTrainingFile=(file:File|null,expected:TrainingFile|null)=>Boolean(file&&expected&&file.name===expected.name&&file.size===expected.size&&file.type===expected.type);
const text=(value:unknown,limit:number)=>typeof value==='string'&&value.length<=limit&&!value.includes('\0');
const ids=(value:unknown)=>Array.isArray(value)&&value.length<=1000&&value.every(id=>typeof id==='string'&&/^[-a-zA-Z0-9_]{1,100}$/.test(id));
const file=(value:unknown):value is TrainingFile=>Boolean(value&&typeof value==='object'&&text((value as TrainingFile).name,255)&&typeof(value as TrainingFile).size==='number'&&Number.isFinite((value as TrainingFile).size)&&(value as TrainingFile).size>=0&&(value as TrainingFile).size<=256*1024*1024&&text((value as TrainingFile).type,100)&&Number.isFinite((value as TrainingFile).last_modified));
const language=(value:unknown)=>value===undefined||value===null||typeof value==='string'&&/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(value);
const bounded=(value:unknown,min:number,max:number,integer=false)=>value===undefined||typeof value==='number'&&Number.isFinite(value)&&value>=min&&value<=max&&(!integer||Number.isInteger(value));
export function validTrainingPayload(value:unknown):value is TrainingPayload{
  const data=value as TrainingPayload;return Boolean(data&&(data.reserve_evaluation_sentence===undefined||typeof data.reserve_evaluation_sentence==="boolean")&&text(data.name,80)&&data.name.trim()&&text(data.checkpoint_id,100)&&data.checkpoint_id&&ids(data.reference_ids)&&ids(data.dataset_ids)&&Number.isInteger(data.epochs)&&data.epochs>=1&&data.epochs<=1000&&language(data.language_id)&&bounded(data.lora_r,4,64,true)&&bounded(data.lora_alpha,1,128,true)&&bounded(data.lora_dropout,0,.3)&&bounded(data.learning_rate,.000001,.001));
}
export function validImportPayload(value:unknown):value is ImportPayload{
  const data=value as ImportPayload;return Boolean(data&&text(data.name,80)&&data.name.trim()&&['aligned','clip'].includes(data.mode)&&text(data.transcript,5000)&&file(data.file)&&language(data.language_id)&&(data.mode==='aligned'?file(data.manifest):data.manifest===null&&data.transcript.trim()));
}
const message=(error:unknown)=>error instanceof Error?error.message:'Heart did not confirm this request.';
export function useTrainingRequest<P,R extends Resource>({kind,validPayload,onAdopt}:{kind:'import'|'training';validPayload:(value:unknown)=>value is P;onAdopt:(value:R,payload:P)=>void}){
  const key=trainingReceiptKey(kind),endpoint=kind==='import'?'/api/training/datasets':'/api/training';
  const [receipt,setReceipt]=useState<Receipt<P>|null>(null),[ready,setReady]=useState(false),[busy,setBusy]=useState<'send'|'check'|''>(''),[elapsed,setElapsed]=useState(0),[checked,setChecked]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const active=useRef(false),operation=useRef<AbortController|null>(null),version=useRef(0),current=useRef<Receipt<P>|null>(null),callbacks=useRef({validPayload,onAdopt});callbacks.current={validPayload,onAdopt};
  useEffect(()=>{
    active.current=true;
    try{const raw=sessionStorage.getItem(key);if(raw){if(raw.length>200000)throw new Error('Oversized request shortcut.');const saved=JSON.parse(raw) as Receipt<P>;if(saved.version!==1||!/^[a-f0-9]{32}$/.test(saved.request_id)||!Number.isFinite(saved.created_at)||!callbacks.current.validPayload(saved.payload))throw new Error('Invalid request shortcut.');current.current=saved;setReceipt(saved);setNotice('An earlier request was not confirmed here. Check the saved result before retrying.');}}
    catch{setError('This browser could not restore a pending request shortcut. Check your saved imports or training sessions before submitting again.');}
    setReady(true);return()=>{active.current=false;version.current++;operation.current?.abort();};
  },[key]);
  useEffect(()=>{if(!busy){setElapsed(0);return;}const start=Date.now();const timer=setInterval(()=>setElapsed(Math.floor((Date.now()-start)/1000)),1000);return()=>clearInterval(timer);},[busy]);
  function forget(){current.current=null;setReceipt(null);setChecked(false);try{sessionStorage.removeItem(key);}catch{setNotice('The result is confirmed, but this browser could not clear its shortcut. Checking it again will recover the same saved result.');}}
  function adopt(value:R,saved:Receipt<P>){
    if(value.request_id!==saved.request_id||typeof value.id!=='string'||!/^[-a-zA-Z0-9_]{1,100}$/.test(value.id)||kind==='training'&&value.kind!=='training'||kind==='import'&&(!Number.isInteger(value.clip_count)||!Array.isArray(value.clips)||value.clips.length!==value.clip_count))throw new Error('Heart did not confirm this specific request. Check the saved result before retrying.');
    forget();setError('');setNotice('Heart confirmed the saved result.');callbacks.current.onAdopt(value,saved.payload);
  }
  function stop(){version.current++;operation.current?.abort();operation.current=null;setBusy('');setChecked(false);setError('');setNotice('Stopped waiting. Heart may still finish this request. Check the saved result before retrying; your submitted details are kept.');}
  function stopTracking(){
    const saved=current.current;if(kind!=='import'||!saved||operation.current||!checked)return;
    const name=(saved.payload as {name:string}).name;
    try{sessionStorage.setItem(`${key}:previous`,JSON.stringify({version:1,request_id:saved.request_id,name,stopped_at:Date.now()}));sessionStorage.removeItem(key);}
    catch{setError('This browser could not update the recovery shortcut. The previous import is still being tracked; check its saved result again.');return;}
    current.current=null;setReceipt(null);setChecked(false);setError('');setNotice(`Stopped tracking “${name}”. Its earlier import may still finish in Heart. Refresh Imported datasets to find it. Stopping tracking does not cancel that work.`);
  }
  async function send(payload:P,body:FormData|Record<string,unknown>){
    if(!ready||operation.current)return;
    let saved=current.current;
    if(saved&&(!checked||JSON.stringify(saved.payload)!==JSON.stringify(payload))){setError('Check the pending request first. A retry must use its original submitted details.');return;}
    if(!saved)saved={version:1,request_id:crypto.randomUUID().replaceAll('-',''),created_at:Date.now(),payload};
    try{sessionStorage.setItem(key,JSON.stringify(saved));}catch{setError('This browser cannot keep a recovery shortcut. Nothing was submitted. Free browser storage before trying again.');return;}
    current.current=saved;setReceipt(saved);setChecked(false);
    const controller=new AbortController(),token=++version.current;operation.current=controller;let expired=false;
    const timeout=setTimeout(()=>{expired=true;controller.abort();},kind==='import'?60000:30000);setBusy('send');setError('');setNotice('');
    if(body instanceof FormData)body.set('request_id',saved.request_id);else body={...body,request_id:saved.request_id};
    try{const value=await api<R>(endpoint,{method:'POST',body:body instanceof FormData?body:JSON.stringify(body),signal:controller.signal});if(active.current&&token===version.current&&!controller.signal.aborted)adopt(value,saved);}
    catch(failure){if(active.current&&token===version.current){const status=(failure as {status?:number})?.status;if([400,401,403,404,413,415,422,503].includes(status??0)){forget();setError(message(failure));}else setError(expired?'Heart did not confirm this request in time. Your submitted details are kept; check the saved result before retrying.':`${message(failure)} Check the saved result before retrying.`);}}
    finally{clearTimeout(timeout);if(active.current&&token===version.current){operation.current=null;setBusy('');}}
  }
  async function check(){
    const saved=current.current;if(!saved||operation.current)return;
    const controller=new AbortController(),token=++version.current;operation.current=controller;let expired=false;const timeout=setTimeout(()=>{expired=true;controller.abort();},8000);
    setBusy('check');setError('');setNotice('');setChecked(false);
    try{const values=await api<R[]>(kind==='import'?'/api/training/datasets':'/api/jobs',{signal:controller.signal});if(!active.current||token!==version.current||controller.signal.aborted)return;const match=values.find(value=>value.request_id===saved.request_id);if(match)adopt(match,saved);else{setChecked(true);setNotice('No saved result has confirmed this request yet. Heart may still be processing it. You can check again or explicitly retry the original submission with the same request ID.');}}
    catch(failure){if(active.current&&token===version.current)setError(expired?'Checking saved results timed out. Your submitted details are kept; try checking again.':message(failure));}
    finally{clearTimeout(timeout);if(active.current&&token===version.current){operation.current=null;setBusy('');}}
  }
  return{receipt,ready,busy,elapsed,checked,error,notice,send,check,stop,stopTracking};
}
