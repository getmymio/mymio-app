'use client';

import {useEffect,useRef,useState,type FormEvent} from 'react';
import {Activity,Copy,ExternalLink,Pause,Play,RotateCcw,Timer} from 'lucide-react';
import {API,api} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {useStreamWidget,type StreamCountdown} from '@/lib/stream-widget';
import {CountdownGraphic,useCountdownRemaining,widgetThemes,type WidgetTheme} from './stream-widget-display';
import './stream-widget-tools.css';

type TimerState=StreamCountdown;
type TimerDesign=Pick<TimerState,'title'|'finish_text'|'duration_seconds'>;
type CountdownReply={countdown:TimerState;message?:string};
type CountdownAction='start'|'pause'|'resume'|'reset';
const endpoint='/api/streamer/countdown';
const auth={'X-Mymio-Launchpad':'1'};
const themes={midnight:'Midnight',ember:'Ember',clear:'Text on transparent'};
const timerDesign=({title,finish_text,duration_seconds}:TimerState):TimerDesign=>({title,finish_text,duration_seconds});
const sameTimerDesign=(left:TimerDesign,right:TimerDesign)=>left.title===right.title&&left.finish_text===right.finish_text&&left.duration_seconds===right.duration_seconds;

function widgetUrl(kind:'countdown'|'activity',theme:WidgetTheme,limit:string,preview=false){
  const local=typeof window!=='undefined'&&(preview||process.env.NODE_ENV==='production');
  const url=new URL(appUrl('live','/stream-widget/'),local?location.origin:API);
  url.searchParams.set('kind',kind);
  url.searchParams.set('theme',theme);
  if(kind==='activity')url.searchParams.set('limit',limit);
  if(preview)url.searchParams.set('preview','1');
  return url.toString();
}

function BrowserSource({kind,theme,limit='5'}:{kind:'countdown'|'activity';theme:WidgetTheme;limit?:string}){
  const url=widgetUrl(kind,theme,limit);
  const input=useRef<HTMLInputElement>(null);
  const [copied,setCopied]=useState('');
  const [manual,setManual]=useState('');
  async function copy(){
    try{await navigator.clipboard.writeText(url);setCopied(url);setManual('');}
    catch{input.current?.focus();input.current?.select();setManual(url);}
  }
  return <div className="stream-widget-publish">
    <label>Browser Source URL<input ref={input} readOnly value={url} onFocus={event=>event.target.select()}/></label>
    <div className="stream-widget-actions">
      <button type="button" className="button" onClick={()=>void copy()}><Copy size={15}/>{copied===url?'URL copied':'Copy URL'}</button>
      <a className="button" href={url} target="_blank" rel="noreferrer"><ExternalLink size={15}/>Open live source</a>
    </div>
    {manual===url&&<p role="status">Copy the selected URL manually.</p>}
    <p>Paste the URL into an OBS Browser Source. Start at {kind==='countdown'?'560 × 220':'520 × 480'}.</p>
  </div>;
}

function Theme({value,onChange}:{value:WidgetTheme;onChange:(theme:WidgetTheme)=>void}){
  return <label>Widget style<select value={value} onChange={event=>onChange(event.target.value as WidgetTheme)}>
    {widgetThemes.map(theme=><option key={theme} value={theme}>{themes[theme]}</option>)}
  </select></label>;
}

export function CountdownTools(){
  const [saved,setSaved]=useState<TimerState|null>(null);
  const [checked,setChecked]=useState<TimerState|null>(null);
  const [draft,setDraft]=useState({title:'',finish_text:'',duration_seconds:300});
  const [theme,setTheme]=useState<WidgetTheme>('midnight');
  const [notice,setNotice]=useState<{text:string;error?:boolean}|null>(null);
  const [pending,setPending]=useState(false);
  const [open,setOpen]=useState(false);
  const [loadError,setLoadError]=useState(''),[loadAttempt,setLoadAttempt]=useState(0);
  const openDesign=useRef<HTMLDetailsElement>(null);
  const edited=useRef(false),revision=useRef(-1);
  const live=useStreamWidget({kind:'countdown'},open);
  const fromFeed=live&&'countdown' in live?live.countdown:null;
  const fromRead=checked&&(!saved||checked.revision>saved.revision)?checked:saved;
  const current=fromFeed&&(!fromRead||fromFeed.revision>fromRead.revision)?fromFeed:fromRead;
  const draftStale=Boolean(saved&&current&&current.revision>saved.revision&&!sameTimerDesign(saved,current));
  const left=useCountdownRemaining(current);
  const running=Boolean(current?.ends_at_ms&&left>0);
  const paused=current?.paused_ms!=null;
  const state=running?'Running':paused?'Paused':current?.ends_at_ms?'Finished':'Ready';

  function resetDraft(timer:TimerState){
    revision.current=Math.max(revision.current,timer.revision);
    edited.current=false;setSaved(timer);setDraft(timerDesign(timer));
  }

  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    setLoadError('');
    api<CountdownReply>(endpoint,{headers:auth,signal:controller.signal,cache:'no-store'}).then(result=>{
      if(controller.signal.aborted||result.countdown.revision<revision.current)return;
      if(edited.current){revision.current=result.countdown.revision;setChecked(result.countdown);}
      else resetDraft(result.countdown);
    }).catch(error=>{if(!controller.signal.aborted)setLoadError(error instanceof Error?error.message:'Could not load the countdown.');});
    return()=>controller.abort();
  },[open,loadAttempt]);

  async function submit(path:string,design?:object){
    if(pending)return;
    setPending(true);setNotice(null);
    try{
      const value=await api<CountdownReply>(endpoint+path,{method:design?'PUT':'POST',headers:auth,body:design?JSON.stringify(design):undefined});
      if(!design&&edited.current){revision.current=value.countdown.revision;setChecked(value.countdown);}
      else resetDraft(value.countdown);
      setNotice({text:value.message??'Countdown updated.'});
      if(design&&openDesign.current)openDesign.current.open=false;
    }catch(error){setNotice({text:error instanceof Error?error.message:'Could not update the countdown.',error:true});}
    finally{setPending(false);}
  }

  function save(event:FormEvent){
    event.preventDefault();
    if(saved&&current&&!draftStale&&!running&&!paused)void submit('',{...draft,revision:current.revision});
  }

  function change(patch:Partial<TimerDesign>){
    edited.current=true;setDraft(values=>({...values,...patch}));
  }

  const control=(action:CountdownAction)=>void submit('/'+action);
  return <details className="panel stream-widget-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Timer size={19}/> Countdown</summary>
    {open&&<div className="stream-widget-body">
      <p>Start a timer for your opening scene or a break. OBS follows the countdown on the same computer.</p>
      {current?<div className="stream-widget-preview"><CountdownGraphic timer={current} theme={theme}/></div>:!loadError&&<p role="status">Loading countdown…</p>}
      {loadError&&<p className="notice error-text" role="alert">{loadError} <button type="button" className="button small" onClick={()=>setLoadAttempt(attempt=>attempt+1)}>Retry countdown</button></p>}
      <div className="stream-widget-actions">
        <button className="button primary" type="button" disabled={!saved||pending} onClick={()=>control(running?'pause':paused?'resume':'start')}>
          {running?<Pause size={16}/>:<Play size={16}/>} {running?'Pause':paused?'Resume':'Start countdown'}
        </button>
        <button className="button" type="button" disabled={!saved||pending||state==='Ready'} onClick={()=>control('reset')}><RotateCcw size={15}/>Reset</button>
        <span className="tag">{state}</span>
      </div>
      {notice&&<p role={notice.error?'alert':'status'} className={notice.error?'notice error-text':undefined}>{notice.text}</p>}
      <details ref={openDesign}><summary>Timer settings</summary>
        <form className="stream-widget-fields" onSubmit={save}>
          <label>Title<input value={draft.title} required maxLength={80} disabled={!saved||pending} onChange={event=>change({title:event.target.value})}/></label>
          <label>Duration in seconds<input type="number" min={5} max={14400} required value={draft.duration_seconds||''} disabled={!saved||pending} onChange={event=>change({duration_seconds:Number(event.target.value)})}/></label>
          <label>Text when finished<input value={draft.finish_text} required maxLength={80} disabled={!saved||pending} onChange={event=>change({finish_text:event.target.value})}/></label>
          <button className="button" type="submit" disabled={!saved||pending||running||paused||draftStale}>Save timer settings</button>
          {draftStale&&current&&<><p role="status">The saved timer design changed. Load it before editing again.</p><button className="button" type="button" onClick={()=>resetDraft(current)}>Load current settings</button></>}
          {(running||paused)&&<p>Reset the countdown before saving its settings.</p>}
        </form>
      </details>
      <details><summary>Add countdown to OBS</summary><div className="stream-widget-fields"><Theme value={theme} onChange={setTheme}/><BrowserSource kind="countdown" theme={theme}/></div></details>
    </div>}
  </details>;
}

export function ActivityWidgetTools(){
  const [open,setOpen]=useState(false);
  const [theme,setTheme]=useState<WidgetTheme>('midnight');
  const [limit,setLimit]=useState('5');
  return <details className="panel stream-widget-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Activity size={19}/> Event list</summary>
    {open&&<div className="stream-widget-body">
      <p>Show recent follows, subscriptions and delivered donations on your stream. New activity appears as your connected services receive it.</p>
      <div className="stream-widget-fields">
        <label>Events to show<select value={limit} onChange={event=>setLimit(event.target.value)}>{['3','5','8'].map(count=><option key={count}>{count}</option>)}</select></label>
        <Theme value={theme} onChange={setTheme}/>
      </div>
      <iframe className="stream-widget-sample" title="Sample event list" src={widgetUrl('activity',theme,limit,true)} tabIndex={-1} referrerPolicy="no-referrer"/>
      <BrowserSource kind="activity" theme={theme} limit={limit}/>
    </div>}
  </details>;
}
