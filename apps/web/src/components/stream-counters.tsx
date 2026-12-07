'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {Copy,Hash,Minus,Plus,RefreshCw,SquareArrowOutUpRight} from 'lucide-react';
import {api} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {useHeartOrigin} from '@/lib/use-heart-origin';
import {pollWhileVisible} from '@/lib/visible-polling';
import {ChatDialog} from './chat-dialog';
import {CounterGraphic} from './stream-counter-overlay';
import './stream-counter.css';

const endpoint='/api/streamer/counters';
const maximum=999_999_999;
const headers={'X-Mymio-Launchpad':'1'};
const numbers=new Intl.NumberFormat('en-GB');
type Counter={id:string;slug:string;name:string;value:number};
type Feedback={message:string;error?:boolean};
type Adjustment={operation:'add'|'set'|'reset';amount?:number;expected_value?:number};
type Change={counter?:Counter;message:string};

function CounterSource({counter}:{counter:Counter}){
  const input=useRef<HTMLInputElement>(null);
  const [feedback,setFeedback]=useState('');
  const origin=useHeartOrigin();
  const url=`${origin.replace(/\/$/,'')}${appUrl('live','/counter-overlay/')}?id=${encodeURIComponent(counter.id)}`;
  async function copy(){
    try{await navigator.clipboard.writeText(url);setFeedback('Counter URL copied.');}
    catch{input.current?.focus();input.current?.select();setFeedback('Copy the selected URL manually.');}
  }
  return <details className="stream-counter-source">
    <summary>OBS Browser Source and chat command</summary>
    <CounterGraphic counter={counter}/>
    <label>Counter Browser Source URL<input readOnly aria-label={`${counter.name} Browser Source URL`} ref={input} value={url} onFocus={event=>event.currentTarget.select()}/></label>
    <div className="stream-counter-actions">
      <button className="button small" type="button" aria-label={`Copy ${counter.name} OBS URL`} onClick={()=>void copy()}><Copy size={14}/>Copy URL</button>
      <a className="button small" href={url} target="_blank" rel="noreferrer"><SquareArrowOutUpRight size={14}/>Open source</a>
    </div>
    {feedback&&<p role="status">{feedback}</p>}
    <p>Use a separate OBS Browser Source. Start with a width of 420 and a height of 180.</p>
    <p>With chat tools enabled, viewers can type <code>!counter {counter.slug}</code>. Use <code>{`{counter.${counter.slug}}`}</code> in custom commands and reminders.</p>
  </details>;
}

export function StreamCounters(){
  const [rows,setRows]=useState<Counter[]|null>(null);
  const [feedback,setFeedback]=useState<Feedback|null>(null);
  const [busy,setBusy]=useState(false);
  const [editor,setEditor]=useState<string|null>(null);
  const writing=useRef(false);
  const revision=useRef(0);
  const editing=rows?.find(row=>row.id===editor);
  const editorVisible=editor==='new'||Boolean(editing);

  const refresh=useCallback(async(signal?:AbortSignal,quiet=false)=>{
    if(writing.current)return;
    const before=revision.current;
    try{
      const state=await api<{counters:Counter[]}>(endpoint,{signal,cache:'no-store'});
      if(signal?.aborted||before!==revision.current||writing.current)return;
      setRows(state.counters);
      if(!quiet)setFeedback(null);
    }catch(error){
      if(!quiet&&!signal?.aborted)setFeedback({message:error instanceof Error?error.message:'Could not load stream counters.',error:true});
    }
  },[]);

  useEffect(()=>{
    const controller=new AbortController();
    void refresh(controller.signal);
    return()=>controller.abort();
  },[refresh]);
  const hasCounters=Boolean(rows?.length);
  useEffect(()=>{
    if(!hasCounters)return;
    const controller=new AbortController();
    const stop=pollWhileVisible(()=>void refresh(controller.signal,true),4000,{immediate:false});
    return()=>{controller.abort();stop();};
  },[hasCounters,refresh]);

  async function change(path:string,method:'POST'|'PATCH'|'DELETE',body?:object){
    if(writing.current)return false;
    writing.current=true;revision.current+=1;setBusy(true);setFeedback(null);
    try{
      const result=await api<Change>(endpoint+path,{method,headers,...(body?{body:JSON.stringify(body)}:{})});
      setRows(current=>{
        const saved=current??[];
        if(method==='DELETE')return saved.filter(row=>'/'+row.id!==path);
        if(!result.counter)return current;
        const counter=result.counter;
        return saved.some(row=>row.id===counter.id)?saved.map(row=>row.id===counter.id?counter:row):[...saved,counter];
      });
      setFeedback({message:result.message});
      return true;
    }catch(error){
      setFeedback({message:error instanceof Error?error.message:'Could not save the counter.',error:true});
      return false;
    }finally{writing.current=false;setBusy(false);}
  }

  function adjust(counter:Counter,payload:Adjustment){
    return change(`/${counter.id}/adjust`,'POST',payload);
  }

  const notice=feedback&&<p className={feedback.error?'error-text':'success-text'} role={feedback.error?'alert':'status'}>{feedback.message}</p>;
  return <section className="panel stream-counter-tools" aria-label="Stream counters">
    <div className="panel-header stream-counter-header">
      <h2><Hash size={18}/> Stream counters</h2>
      <div className="stream-counter-actions">
        <button type="button" className="button small" aria-label="Refresh stream counters" disabled={busy} onClick={()=>void refresh()}><RefreshCw size={14}/></button>
        <button type="button" className="button small primary" disabled={!rows||busy} onClick={()=>{setFeedback(null);setEditor('new');}}><Plus size={15}/>Add counter</button>
      </div>
    </div>
    <div className="panel-content stream-counter-content">
      {!rows&&!feedback&&<p role="status">Loading stream counters…</p>}
      {rows?.length===0&&<p>Track wins, attempts, deaths or anything you count on stream.</p>}
      {!editorVisible&&notice}
      {rows?.map(counter=><article key={counter.id} className="stream-counter-row" aria-label={counter.name}>
        <div className="stream-counter-header">
          <div className="stream-counter-identity"><h3>{counter.name}</h3><output aria-label={`${counter.name} count`}>{numbers.format(counter.value)}</output></div>
          <div className="stream-counter-actions">
            <button type="button" className="button small" disabled={busy} aria-label={`Decrease ${counter.name}`} onClick={()=>void adjust(counter,{operation:'add',amount:-1})}><Minus size={16}/></button>
            <button type="button" className="button small" disabled={busy} aria-label={`Increase ${counter.name}`} onClick={()=>void adjust(counter,{operation:'add',amount:1})}><Plus size={16}/></button>
            <button type="button" className="button small" disabled={busy} aria-label={`Edit ${counter.name}`} onClick={()=>{setFeedback(null);setEditor(counter.id);}}>Edit</button>
          </div>
        </div>
        <CounterSource counter={counter}/>
      </article>)}
    </div>
    {editorVisible&&<ChatDialog id="stream-counter-editor" title={editing?`Edit ${editing.name}`:'Add stream counter'} onClose={()=>{if(!busy)setEditor(null);}}>
      {notice}
      <CounterForm key={editor} counter={editing} busy={busy}
        onSave={(name,value)=>editing?change(`/${editing.id}`,'PATCH',{name}).then(saved=>{if(saved)setEditor(null);}):change('','POST',{name,value}).then(saved=>{if(saved)setEditor(null);})}
        onAdjust={editing?payload=>adjust(editing,payload):undefined}
        onRemove={editing?()=>change(`/${editing.id}`,'DELETE').then(saved=>{if(saved)setEditor(null);}):undefined}/>
    </ChatDialog>}
  </section>;
}

function CounterForm({counter,busy,onSave,onAdjust,onRemove}:{counter?:Counter;busy:boolean;
  onSave:(name:string,value?:number)=>Promise<void>;onAdjust?:(payload:Adjustment)=>Promise<boolean>;onRemove?:()=>Promise<void>}){
  const [confirm,setConfirm]=useState(false);
  const [replacement,setReplacement]=useState<{value:string;expected:number}|null>(null);
  function save(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const name=String(form.get('name')??'').trim();
    if(name)void onSave(name,counter?undefined:Number(form.get('value')));
  }
  return <div className="stream-counter-editor">
    <form onSubmit={save}>
      <label>Counter name<input name="name" required maxLength={60} defaultValue={counter?.name} placeholder="Wins"/></label>
      {!counter&&<label>Starting value<input name="value" type="number" min={-maximum} max={maximum} defaultValue={0} step={1} required/></label>}
      <button type="submit" className="button primary" disabled={busy}>{counter?'Save name':'Create counter'}</button>
    </form>
    {counter&&onAdjust&&<form aria-label="Replace counter value" onSubmit={event=>{
      event.preventDefault();
      if(replacement)void onAdjust({operation:'set',amount:Number(replacement.value),expected_value:replacement.expected}).then(saved=>{if(saved)setReplacement(null);});
    }}>
      <label>Exact value<input name="value" type="number" min={-maximum} max={maximum} step={1} value={replacement?.value??String(counter.value)} required onChange={event=>{
        const value=event.currentTarget.value;
        setReplacement(current=>({value,expected:current?.expected??counter.value}));
      }}/></label>
      {replacement&&replacement.expected!==counter.value&&<p role="status">The live counter is now {numbers.format(counter.value)}. Use the current value to edit it again.</p>}
      <div className="stream-counter-actions">
        <button type="submit" className="button" disabled={busy||!replacement||replacement.expected!==counter.value}>Set value</button>
        {replacement&&<button type="button" className="button" disabled={busy} onClick={()=>setReplacement(null)}>Use current value</button>}
        <button type="button" className="button" disabled={busy||counter.value===0} onClick={()=>void onAdjust({operation:'reset',expected_value:counter.value}).then(saved=>{if(saved)setReplacement(null);})}>Reset to zero</button>
      </div>
    </form>}
    {onRemove&&<div className="stream-counter-actions">
      {confirm?<><p>Remove this counter? Any OBS source using it will go blank.</p><button type="button" className="button" disabled={busy} onClick={()=>setConfirm(false)}>Keep counter</button>
        <button type="button" className="button danger" disabled={busy} onClick={()=>void onRemove()}>Remove counter</button></>:
        <button type="button" className="button" disabled={busy} onClick={()=>setConfirm(true)}>Delete counter…</button>}
    </div>}
  </div>;
}
